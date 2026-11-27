export const DEFAULT_ENDPOINT = "https://generativelanguage.googleapis.com/v1beta/interactions:createPerUserQuota";
const SKIP_THOUGHT_SIGNATURE = "skip_thought_signature_validator";
const PLANS_URL = "https://one.google.com/ai";

export const MODELS = {
	"gemini-4-hydrogen": {
		id: "gemini-4-hydrogen",
		name: "Gemini 4 Hydrogen",
		thinkingLevels: ["low", "medium", "high", "xhigh"],
		defaultThinking: "low",
		contextWindow: 1048576,
		maxTokens: 65536,
	},
	"gemini-4-neon": {
		id: "gemini-4-neon",
		name: "Gemini 4 Neon",
		thinkingLevels: ["low", "medium", "high", "xhigh"],
		defaultThinking: "low",
		contextWindow: 1048576,
		maxTokens: 65536,
	},
	"gemini-4-carbon": {
		id: "gemini-4-carbon",
		name: "Gemini 4 Carbon",
		thinkingLevels: ["low", "medium", "high"],
		defaultThinking: "low",
		contextWindow: 1048576,
		maxTokens: 65536,
	},
	"gemini-3.5-flash-lite": {
		id: "gemini-3.5-flash-lite",
		name: "Gemini 3.5 Flash-Lite",
		thinkingLevels: ["minimal", "low", "medium", "high"],
		defaultThinking: "minimal",
		contextWindow: 1048576,
		maxTokens: 65536,
	},
};

export function resolveModelAndThinking(requestedModel) {
	const raw = String(requestedModel || "gemini-4-hydrogen").trim();
	const colonIdx = raw.lastIndexOf(":");
	let modelId = raw;
	let suffixLevel;
	if (colonIdx > 0) {
		const candidate = raw.slice(0, colonIdx);
		const level = raw.slice(colonIdx + 1).toLowerCase();
		if (MODELS[candidate] || ["off", "minimal", "low", "medium", "high", "xhigh", "max"].includes(level)) {
			modelId = candidate;
			suffixLevel = level;
		}
	}
	const spec = MODELS[modelId];
	return { modelId, suffixLevel, spec };
}

export function clampThinkingLevel(modelId, requestedLevel) {
	const spec = MODELS[modelId];
	const supported = spec?.thinkingLevels ?? ["low", "medium", "high"];
	if (!requestedLevel) return spec?.defaultThinking;

	const normalized = String(requestedLevel).toLowerCase();
	if (normalized === "none" || normalized === "off" || normalized === "minimal") {
		return supported.includes("minimal") ? "minimal" : supported[0];
	}
	if (normalized === "max") {
		return supported[supported.length - 1];
	}
	if (supported.includes(normalized)) {
		return normalized;
	}
	if (normalized === "xhigh") {
		return supported.includes("high") ? "high" : supported[supported.length - 1];
	}
	return spec?.defaultThinking ?? "low";
}

function sanitizeSurrogates(text) {
	return String(text ?? "").replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?:[^\uD800-\uDBFF]|^)[\uDC00-\uDFFF]/g, (m) =>
		m.length === 2 ? `${m[0]}\uFFFD` : "\uFFFD",
	);
}

function extractTextFromContent(content) {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((part) => part && (part.type === "text" || part.type === "input_text") && typeof part.text === "string")
		.map((part) => part.text)
		.join("\n");
}

function parseDataUrl(url) {
	if (typeof url !== "string" || !url.startsWith("data:")) return null;
	const commaIdx = url.indexOf(",");
	if (commaIdx === -1) return null;
	const meta = url.slice(5, commaIdx);
	const data = url.slice(commaIdx + 1);
	if (!meta.includes(";base64")) return null;
	const mimeType = meta.split(";")[0] || "image/png";
	return { mimeType, data };
}

function convertUserContent(content) {
	if (typeof content === "string") {
		const cleaned = sanitizeSurrogates(content);
		return cleaned ? [{ type: "text", text: cleaned }] : [];
	}
	if (!Array.isArray(content)) return [];
	const parts = [];
	for (const item of content) {
		if (!item || typeof item !== "object") continue;
		if ((item.type === "text" || item.type === "input_text") && typeof item.text === "string") {
			parts.push({ type: "text", text: sanitizeSurrogates(item.text) });
		} else if (item.type === "image_url") {
			const url = typeof item.image_url === "string" ? item.image_url : item.image_url?.url;
			const parsed = parseDataUrl(url);
			if (parsed) {
				parts.push({ type: "image", mime_type: parsed.mimeType, data: parsed.data });
			}
		}
	}
	return parts;
}

function safeJsonParse(raw) {
	if (raw && typeof raw === "object") return raw;
	if (typeof raw !== "string" || !raw.trim()) return {};
	try {
		return JSON.parse(raw);
	} catch {
		return { _raw: raw };
	}
}

function mapToolChoice(choice) {
	if (!choice) return undefined;
	if (choice === "auto" || choice === "none") return choice;
	if (choice === "required" || choice === "any") return "any";
	if (typeof choice === "object" && choice.type === "function") return "any";
	return undefined;
}

export function convertOpenAiToInteractions(body, options = {}) {
	const { modelId, suffixLevel } = resolveModelAndThinking(body?.model);
	const messages = Array.isArray(body?.messages) ? body.messages : [];

	const systemChunks = [];
	const steps = [];

	for (const msg of messages) {
		if (!msg || typeof msg !== "object") continue;
		if (msg.role === "system" || msg.role === "developer") {
			const text = extractTextFromContent(msg.content);
			if (text.trim()) systemChunks.push(sanitizeSurrogates(text));
			continue;
		}
		if (msg.role === "user") {
			const content = convertUserContent(msg.content);
			if (content.length > 0) {
				steps.push({ type: "user_input", content });
			}
			continue;
		}
		if (msg.role === "assistant") {
			let signed = false;
			if (typeof msg.reasoning_content === "string" && msg.reasoning_content.trim()) {
				const thoughtStep = {
					type: "thought",
					summary: [{ type: "text", text: sanitizeSurrogates(msg.reasoning_content) }],
					...(typeof msg.thought_signature === "string" && msg.thought_signature
						? { signature: msg.thought_signature }
						: {}),
				};
				if (thoughtStep.signature) signed = true;
				steps.push(thoughtStep);
			}
			const text = extractTextFromContent(msg.content);
			if (text) {
				const textPart = { type: "text", text: sanitizeSurrogates(text) };
				const prev = steps.at(-1);
				if (prev?.type === "model_output") {
					prev.content = [...(prev.content ?? []), textPart];
				} else {
					steps.push({ type: "model_output", content: [textPart] });
				}
			}
			if (Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
				if (!signed) {
					steps.push({ type: "thought", signature: SKIP_THOUGHT_SIGNATURE });
					signed = true;
				}
				for (const tc of msg.tool_calls) {
					if (!tc) continue;
					const fn = tc.function ?? tc;
					steps.push({
						type: "function_call",
						id: tc.id || `call_${Math.random().toString(36).slice(2, 10)}`,
						name: fn.name,
						arguments: safeJsonParse(fn.arguments),
					});
				}
			}
			continue;
		}
		if (msg.role === "tool") {
			steps.push({
				type: "function_result",
				call_id: msg.tool_call_id || "",
				name: msg.name ?? "",
				result: sanitizeSurrogates(extractTextFromContent(msg.content)),
			});
		}
	}

	const tools = Array.isArray(body?.tools)
		? body.tools
				.filter((t) => t && t.type === "function" && t.function?.name)
				.map((t) => ({
					type: "function",
					name: t.function.name,
					description: t.function.description || "",
					parameters: t.function.parameters ?? { type: "object", properties: {} },
				}))
		: [];

	const generationConfig = {};
	const requestedThinking = suffixLevel ?? body?.reasoning_effort ?? body?.thinking_level ?? options.defaultThinkingLevel;
	const thinkingLevel = clampThinkingLevel(modelId, requestedThinking);
	if (thinkingLevel) {
		generationConfig.thinking_level = thinkingLevel;
		generationConfig.thinking_summaries = "auto";
	}

	const maxTokens = body?.max_completion_tokens ?? body?.max_tokens;
	if (typeof maxTokens === "number" && Number.isFinite(maxTokens) && maxTokens > 0) {
		generationConfig.max_output_tokens = maxTokens;
	}

	const mappedToolChoice = tools.length > 0 ? mapToolChoice(body?.tool_choice) : undefined;
	if (mappedToolChoice) {
		generationConfig.tool_choice = mappedToolChoice;
	}

	const passSampling = options.passSamplingParams ?? process.env.PASS_SAMPLING_PARAMS === "1";
	if (passSampling) {
		if (typeof body?.temperature === "number") generationConfig.temperature = body.temperature;
		if (typeof body?.top_p === "number") generationConfig.top_p = body.top_p;
	}

	const systemInstruction = systemChunks.join("\n\n");
	return {
		model: modelId,
		store: false,
		stream: true,
		...(systemInstruction ? { system_instruction: systemInstruction } : {}),
		...(tools.length > 0 ? { tools } : {}),
		...(Object.keys(generationConfig).length > 0 ? { generation_config: generationConfig } : {}),
		input: steps,
	};
}

export async function* parseSseStream(readableStream) {
	const reader = readableStream.getReader();
	const decoder = new TextDecoder();
	let buffer = "";

	const extractFrames = (flush) => {
		const frames = [];
		const parts = buffer.split(/\r?\n\r?\n/);
		if (!flush) {
			buffer = parts.pop() ?? "";
		} else {
			buffer = "";
		}
		for (const part of parts) {
			if (!part.trim()) continue;
			const dataLines = [];
			for (const line of part.split(/\r?\n/)) {
				if (line.startsWith("data:")) {
					dataLines.push(line.slice(5).trimStart());
				}
			}
			const data = dataLines.join("\n").trim();
			if (!data || data === "[DONE]") continue;
			frames.push(JSON.parse(data));
		}
		return frames;
	};

	try {
		while (true) {
			const { done, value } = await reader.read();
			if (value) {
				buffer += decoder.decode(value, { stream: !done });
			} else if (done) {
				buffer += decoder.decode();
			}
			for (const frame of extractFrames(done)) {
				yield frame;
			}
			if (done) break;
		}
	} finally {
		reader.releaseLock();
	}
}

function parseErrorBody(rawBody) {
	const trimmed = String(rawBody ?? "").trim();
	const json = /^[[{]/.test(trimmed)
		? trimmed
		: trimmed
				.split(/\r?\n/)
				.find((line) => line.startsWith("data:"))
				?.slice(5)
				.trim();

	let parsed;
	try {
		parsed = JSON.parse(json ?? "");
	} catch {
		return { message: trimmed };
	}

	const first = Array.isArray(parsed) ? parsed[0] : parsed;
	const err = first?.error;
	if (typeof err?.message !== "string") {
		return { message: trimmed };
	}
	const details = Array.isArray(err.details) ? err.details : [];
	const reason = details.find((d) => String(d?.["@type"]).endsWith("google.rpc.ErrorInfo"))?.reason;
	const violations = details.find((d) => String(d?.["@type"]).endsWith("google.rpc.QuotaFailure"))?.violations;
	const perDay = Array.isArray(violations)
		? violations.find((v) => typeof v?.quotaId === "string" && v.quotaId.includes("PerDay"))
		: undefined;
	const rawVal = perDay?.quotaValue;
	const limit = typeof rawVal === "number" || (typeof rawVal === "string" && rawVal.trim()) ? Number(rawVal) : NaN;
	return {
		message: err.message,
		...(typeof reason === "string" ? { reason } : {}),
		...(perDay ? { perDayQuota: Number.isFinite(limit) ? { limit } : {} } : {}),
	};
}

function formatRetryAfter(headers) {
	const retryAfter = headers?.get ? headers.get("retry-after") : headers?.["retry-after"];
	const seconds = Number(retryAfter);
	if (!Number.isFinite(seconds) || seconds <= 0) return "";
	const totalMinutes = Math.ceil(seconds / 60);
	const hours = Math.floor(totalMinutes / 60);
	const minutes = totalMinutes % 60;
	return ` (resets in ${hours > 0 ? `${hours}h ` : ""}${minutes}m)`;
}

export function classifyInteractionsError(status, headers, rawBody, modelId) {
	const parsed = parseErrorBody(rawBody);
	const retryAfter = headers?.get ? headers.get("retry-after") : headers?.["retry-after"];

	if (status === 429) {
		const dailyMessage = /reached today's .*? limit/i.test(parsed.message);
		const perDayMatch = /rate limit exceeded(?: for model \S+)? \(limit: (\d+) (?:tokens|requests) per day\)/i.exec(
			parsed.message,
		);
		if (!dailyMessage && !perDayMatch && !parsed.perDayQuota) {
			return {
				status,
				kind: "per-minute",
				message: `${status} ${parsed.message}`.trim(),
				hint: "触发每分钟限流，可稍后重试。",
				rawBody,
				retryAfter: retryAfter ?? null,
			};
		}
		if (parsed.perDayQuota?.limit === 0 || perDayMatch?.[1] === "0") {
			const hint = `${modelId} is not available on the Google AI Ultra plan. Choose another model.`;
			return {
				status,
				kind: "not-on-plan",
				message: `${status} ${parsed.message} ${hint}`.trim(),
				hint,
				rawBody,
				retryAfter: retryAfter ?? null,
			};
		}
		const resetStr = dailyMessage ? "" : formatRetryAfter(headers);
		const hint = `Daily limit reached for ${modelId}${resetStr}: switch to another model, or use a Gemini API key.`;
		return {
			status,
			kind: "daily",
			message: `${status} ${parsed.message} ${hint}`.trim(),
			hint,
			rawBody,
			retryAfter: retryAfter ?? null,
		};
	}

	let kind = "upstream_error";
	let hint;
	if (status === 400 && /not supported for per-user quota/i.test(parsed.message)) {
		kind = "not-on-plan";
		hint = `${modelId} is not available on the Google AI Ultra plan. Choose another model.`;
	} else if (status === 401) {
		kind = "auth";
		hint = "Run npm run login to sign in again.";
	} else if (
		status === 403 &&
		(parsed.reason === "ACCESS_TOKEN_SCOPE_INSUFFICIENT" || /insufficient authentication scopes/i.test(parsed.message))
	) {
		kind = "scope";
		hint = "Run npm run login to sign in again.";
	} else if (
		status === 403 &&
		(parsed.reason === "SERVICE_DISABLED" || /oauth client is not authorized/i.test(parsed.message))
	) {
		kind = "service_disabled";
		hint = "The Google AI Ultra plan is currently unavailable for this OAuth client.";
	} else if (status === 402 || status === 403) {
		kind = "ineligible_plan";
		hint = `Your Google account does not have an eligible Google AI Ultra plan. Upgrade at ${PLANS_URL}, or use a Gemini API key.`;
	}

	return {
		status,
		kind,
		message: [String(status), parsed.message, hint].filter(Boolean).join(" "),
		hint: hint ?? null,
		rawBody,
		retryAfter: retryAfter ?? null,
	};
}

export function buildDefaultUserAgent() {
	return `pi/0.0.0 (${process.platform}; node/${process.version}; ${process.arch})`;
}

export async function streamInteractions({
	accessToken,
	payload,
	endpoint = DEFAULT_ENDPOINT,
	userAgent = buildDefaultUserAgent(),
	signal,
	fetchImpl = globalThis.fetch,
}) {
	const response = await fetchImpl(endpoint, {
		method: "POST",
		headers: {
			Authorization: `Bearer ${accessToken}`,
			"Content-Type": "application/json",
			Accept: "text/event-stream",
			"User-Agent": userAgent,
		},
		body: JSON.stringify(payload),
		signal,
	});

	if (!response.ok) {
		const rawBody = await response.text();
		return {
			ok: false,
			status: response.status,
			headers: response.headers,
			error: classifyInteractionsError(response.status, response.headers, rawBody, payload.model),
		};
	}

	if (!response.body) {
		return {
			ok: false,
			status: 502,
			headers: response.headers,
			error: {
				status: 502,
				kind: "empty_body",
				message: "Upstream Google response has no body",
				hint: null,
				rawBody: "",
				retryAfter: null,
			},
		};
	}

	return {
		ok: true,
		status: response.status,
		headers: response.headers,
		events: parseSseStream(response.body),
	};
}
