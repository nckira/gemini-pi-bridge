import crypto from "node:crypto";
import http from "node:http";
import { pathToFileURL } from "node:url";
import {
	convertOpenAiToInteractions,
	DEFAULT_ENDPOINT,
	MODELS,
	streamInteractions,
} from "./interactions.mjs";
import { loadDotEnv } from "./env.mjs";
import { getDefaultAuthPath, getValidAccessToken, loadCredential } from "./oauth.mjs";

loadDotEnv();

const CORS_HEADERS = {
	"Access-Control-Allow-Origin": "*",
	"Access-Control-Allow-Methods": "GET, POST, OPTIONS",
	"Access-Control-Allow-Headers": "*",
};

function sendJson(res, status, data, extraHeaders = {}) {
	res.writeHead(status, {
		"Content-Type": "application/json; charset=utf-8",
		...CORS_HEADERS,
		...extraHeaders,
	});
	res.end(JSON.stringify(data));
}

async function readJsonBody(req) {
	const chunks = [];
	for await (const chunk of req) chunks.push(chunk);
	const raw = Buffer.concat(chunks).toString("utf8");
	if (!raw.trim()) return {};
	return JSON.parse(raw);
}

function mapFinishReason(status) {
	switch (status) {
		case "completed":
			return "stop";
		case "requires_action":
			return "tool_calls";
		case "incomplete":
			return "length";
		default:
			return "stop";
	}
}

function mapUsage(usage) {
	if (!usage) return undefined;
	const cached = usage.total_cached_tokens ?? 0;
	const thought = usage.total_thought_tokens ?? 0;
	const promptTokens = usage.total_input_tokens ?? 0;
	const completionTokens = (usage.total_output_tokens ?? 0) + thought;
	return {
		prompt_tokens: promptTokens,
		completion_tokens: completionTokens,
		total_tokens: usage.total_tokens ?? promptTokens + completionTokens,
		prompt_tokens_details: { cached_tokens: cached },
		completion_tokens_details: { reasoning_tokens: thought },
	};
}

function createOpenAiChunk({ id, created, model, delta, finishReason = null, usage = null }) {
	return {
		id,
		object: "chat.completion.chunk",
		created,
		model,
		choices: [
			{
				index: 0,
				delta,
				finish_reason: finishReason,
			},
		],
		...(usage ? { usage } : {}),
	};
}

export function createProxyServer({
	authPath = getDefaultAuthPath(),
	endpoint = DEFAULT_ENDPOINT,
	apiKey = process.env.PROXY_API_KEY || "",
	thinkingFormat = process.env.THINKING_FORMAT || "reasoning_content",
	passSamplingParams = process.env.PASS_SAMPLING_PARAMS === "1",
	fetchImpl = globalThis.fetch,
	authProvider,
} = {}) {
	const resolveToken = authProvider ?? (() => getValidAccessToken({ authPath, fetchImpl }));

	const server = http.createServer(async (req, res) => {
		if (req.method === "OPTIONS") {
			res.writeHead(204, CORS_HEADERS);
			res.end();
			return;
		}

		const url = new URL(req.url || "/", "http://127.0.0.1");

		if (req.method === "GET" && url.pathname === "/health") {
			const cred = await loadCredential(authPath).catch(() => null);
			sendJson(res, 200, {
				ok: true,
				authenticated: Boolean(cred?.access),
				email: cred?.email ?? null,
				expires: cred?.expires ?? null,
				models: Object.keys(MODELS),
			});
			return;
		}

		if (apiKey) {
			const authHeader = req.headers.authorization || "";
			const xApiKey = req.headers["x-api-key"] || "";
			const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : String(xApiKey).trim();
			if (token !== apiKey) {
				sendJson(res, 401, {
					error: {
						message: "Invalid proxy API key.",
						type: "invalid_request_error",
						code: "invalid_api_key",
					},
				});
				return;
			}
		}

		if (req.method === "GET" && url.pathname === "/v1/models") {
			sendJson(res, 200, {
				object: "list",
				data: Object.values(MODELS).map((m) => ({
					id: m.id,
					object: "model",
					created: 1764201600,
					owned_by: "google-ai-plan",
					context_length: m.contextWindow,
				})),
			});
			return;
		}

		if (req.method === "POST" && url.pathname === "/v1/chat/completions") {
			let body;
			try {
				body = await readJsonBody(req);
			} catch {
				sendJson(res, 400, {
					error: { message: "Invalid JSON request body.", type: "invalid_request_error", code: "invalid_json" },
				});
				return;
			}

			let accessToken;
			try {
				const tokenResult = await resolveToken();
				accessToken = tokenResult.access;
			} catch (err) {
				sendJson(res, 401, {
					error: {
						message: err?.message || "未登录 Google AI Plan，请先运行 npm run login。",
						type: "authentication_error",
						code: "not_authenticated",
					},
				});
				return;
			}

			const payload = convertOpenAiToInteractions(body, { passSamplingParams });
			const abortController = new AbortController();
			req.on("close", () => {
				if (!res.writableEnded) abortController.abort();
			});

			let upstream;
			try {
				upstream = await streamInteractions({
					accessToken,
					payload,
					endpoint,
					signal: abortController.signal,
					fetchImpl,
				});
			} catch (err) {
				if (abortController.signal.aborted) return;
				sendJson(res, 502, {
					error: {
						message: `Upstream request failed: ${err?.message || String(err)}`,
						type: "upstream_error",
						code: "bad_gateway",
					},
				});
				return;
			}

			if (!upstream.ok) {
				const extraHeaders = {};
				if (upstream.error.retryAfter) extraHeaders["Retry-After"] = upstream.error.retryAfter;
				sendJson(
					res,
					upstream.status || 502,
					{
						error: {
							message: upstream.error.message,
							type: upstream.error.kind,
							code: upstream.error.kind,
							hint: upstream.error.hint,
							raw: upstream.error.rawBody,
						},
					},
					extraHeaders,
				);
				return;
			}

			const completionId = `chatcmpl-${crypto.randomUUID()}`;
			const created = Math.floor(Date.now() / 1000);
			const responseModel = body?.model || payload.model;
			const useThinkTags = thinkingFormat === "think_tags";

			if (body?.stream === true) {
				res.writeHead(200, {
					"Content-Type": "text/event-stream; charset=utf-8",
					"Cache-Control": "no-cache, no-transform",
					Connection: "keep-alive",
					...CORS_HEADERS,
				});

				const writeChunk = (chunk) => {
					if (!res.writableEnded) res.write(`data: ${JSON.stringify(chunk)}\n\n`);
				};

				writeChunk(createOpenAiChunk({ id: completionId, created, model: responseModel, delta: { role: "assistant" } }));

				const stepTypes = new Map();
				const toolIndexByStep = new Map();
				let nextToolIndex = 0;
				let thinkingOpen = false;
				let finishReason = "stop";
				let finalUsage = null;

				try {
					for await (const event of upstream.events) {
						if (event.event_type === "step.start") {
							const step = event.step ?? {};
							stepTypes.set(event.index, step.type);
							if (step.type === "thought" && useThinkTags && !thinkingOpen) {
								thinkingOpen = true;
								writeChunk(
									createOpenAiChunk({
										id: completionId,
										created,
										model: responseModel,
										delta: { content: "<think>\n" },
									}),
								);
							} else if (step.type === "function_call") {
								const toolIdx = nextToolIndex++;
								toolIndexByStep.set(event.index, toolIdx);
								writeChunk(
									createOpenAiChunk({
										id: completionId,
										created,
										model: responseModel,
										delta: {
											tool_calls: [
												{
													index: toolIdx,
													id: step.id || `call_${toolIdx}`,
													type: "function",
													function: { name: step.name || "", arguments: "" },
												},
											],
										},
									}),
								);
							}
						} else if (event.event_type === "step.delta") {
							const delta = event.delta ?? {};
							if (delta.type === "thought_summary") {
								const text = delta.content?.type === "text" ? delta.content.text : "";
								if (text) {
									writeChunk(
										createOpenAiChunk({
											id: completionId,
											created,
											model: responseModel,
											delta: useThinkTags ? { content: text } : { reasoning_content: text },
										}),
									);
								}
							} else if (delta.type === "text" && delta.text) {
								if (thinkingOpen && useThinkTags) {
									thinkingOpen = false;
									writeChunk(
										createOpenAiChunk({
											id: completionId,
											created,
											model: responseModel,
											delta: { content: "\n</think>\n" },
										}),
									);
								}
								writeChunk(
									createOpenAiChunk({
										id: completionId,
										created,
										model: responseModel,
										delta: { content: delta.text },
									}),
								);
							} else if (delta.type === "arguments_delta" && delta.arguments) {
								const toolIdx = toolIndexByStep.get(event.index);
								if (toolIdx !== undefined) {
									writeChunk(
										createOpenAiChunk({
											id: completionId,
											created,
											model: responseModel,
											delta: {
												tool_calls: [{ index: toolIdx, function: { arguments: delta.arguments } }],
											},
										}),
									);
								}
							}
						} else if (event.event_type === "step.stop") {
							if (stepTypes.get(event.index) === "thought" && thinkingOpen && useThinkTags) {
								thinkingOpen = false;
								writeChunk(
									createOpenAiChunk({
										id: completionId,
										created,
										model: responseModel,
										delta: { content: "\n</think>\n" },
									}),
								);
							}
						} else if (event.event_type === "interaction.completed") {
							finishReason = mapFinishReason(event.interaction?.status);
							finalUsage = mapUsage(event.interaction?.usage);
						} else if (event.event_type === "error") {
							throw new Error(event.error?.message || "Google stream error");
						}
					}

					if (thinkingOpen && useThinkTags) {
						writeChunk(
							createOpenAiChunk({
								id: completionId,
								created,
								model: responseModel,
								delta: { content: "\n</think>\n" },
							}),
						);
					}
					writeChunk(
						createOpenAiChunk({
							id: completionId,
							created,
							model: responseModel,
							delta: {},
							finishReason,
							usage: finalUsage,
						}),
					);
					if (!res.writableEnded) {
						res.write("data: [DONE]\n\n");
						res.end();
					}
				} catch (err) {
					if (!res.writableEnded) {
						res.write(`data: ${JSON.stringify({ error: { message: err?.message || String(err) } })}\n\n`);
						res.write("data: [DONE]\n\n");
						res.end();
					}
				}
				return;
			}

			// Non-streaming assembly
			let content = "";
			let reasoningContent = "";
			const toolCalls = [];
			const toolByStep = new Map();
			let finishReason = "stop";
			let finalUsage = null;

			try {
				for await (const event of upstream.events) {
					if (event.event_type === "step.start" && event.step?.type === "function_call") {
						const tc = {
							id: event.step.id || `call_${toolCalls.length}`,
							type: "function",
							function: { name: event.step.name || "", arguments: "" },
						};
						toolCalls.push(tc);
						toolByStep.set(event.index, tc);
					} else if (event.event_type === "step.delta") {
						const delta = event.delta ?? {};
						if (delta.type === "text" && delta.text) {
							content += delta.text;
						} else if (delta.type === "thought_summary" && delta.content?.type === "text" && delta.content.text) {
							reasoningContent += delta.content.text;
						} else if (delta.type === "arguments_delta" && delta.arguments) {
							const tc = toolByStep.get(event.index);
							if (tc) tc.function.arguments += delta.arguments;
						}
					} else if (event.event_type === "interaction.completed") {
						finishReason = mapFinishReason(event.interaction?.status);
						finalUsage = mapUsage(event.interaction?.usage);
					} else if (event.event_type === "error") {
						throw new Error(event.error?.message || "Google stream error");
					}
				}
			} catch (err) {
				sendJson(res, 502, {
					error: {
						message: err?.message || "Google stream error",
						type: "upstream_error",
						code: "stream_error",
					},
				});
				return;
			}

			if (useThinkTags && reasoningContent) {
				content = `<think>\n${reasoningContent}\n</think>\n${content}`;
			}

			const message = {
				role: "assistant",
				content: content || (toolCalls.length > 0 ? null : ""),
				...(!useThinkTags && reasoningContent ? { reasoning_content: reasoningContent } : {}),
				...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
			};

			sendJson(res, 200, {
				id: completionId,
				object: "chat.completion",
				created,
				model: responseModel,
				choices: [{ index: 0, message, finish_reason: finishReason }],
				...(finalUsage ? { usage: finalUsage } : {}),
			});
			return;
		}

		sendJson(res, 404, { error: { message: `Not found: ${req.method} ${url.pathname}`, type: "not_found" } });
	});

	return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	const port = Number(process.env.PORT) || 8789;
	const host = process.env.HOST || "127.0.0.1";
	const server = createProxyServer();
	server.listen(port, host, () => {
		console.log(`Google AI Plan OpenAI 兼容反代已启动: http://${host}:${port}/v1`);
		console.log(`健康检查: http://${host}:${port}/health`);
		console.log("支持模型:", Object.keys(MODELS).join(", "));
		console.log("提示: 模型名后可拼思考等级后缀，例如 gemini-4-hydrogen:high");
	});
}
