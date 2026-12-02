import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadDotEnv } from "../src/env.mjs";
import {
	classifyInteractionsError,
	convertOpenAiToInteractions,
} from "../src/interactions.mjs";
import { CLIENT_PRESETS, createDpopKey, createDpopProof, getClientConfig, getPresetById, TOKEN_URL } from "../src/oauth.mjs";
import { createProxyServer } from "../src/server.mjs";

test("DPoP key and proof follow RFC 9449 and Google P-256 requirements", async () => {
	const key = await createDpopKey();
	assert.deepEqual(Object.keys(key).sort(), ["crv", "d", "kty", "x", "y"]);

	const proof = await createDpopProof(key, { jti: "test-jti-123", nonce: "server-nonce" });
	const parts = proof.split(".");
	assert.equal(parts.length, 3);

	const header = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8"));
	const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
	const sig = Buffer.from(parts[2], "base64url");

	assert.equal(header.typ, "dpop+jwt");
	assert.equal(header.alg, "ES256");
	assert.deepEqual(Object.keys(header.jwk).sort(), ["crv", "kty", "x", "y"]);
	assert.equal(header.jwk.d, undefined);
	assert.equal(payload.htm, "POST");
	assert.equal(payload.htu, TOKEN_URL);
	assert.equal(payload.jti, "test-jti-123");
	assert.equal(payload.nonce, "server-nonce");
	assert.equal(sig.length, 64);

	const verifyKey = await crypto.subtle.importKey(
		"jwk",
		header.jwk,
		{ name: "ECDSA", namedCurve: "P-256" },
		false,
		["verify"],
	);
	const ok = await crypto.subtle.verify(
		{ name: "ECDSA", hash: "SHA-256" },
		verifyKey,
		sig,
		new TextEncoder().encode(`${parts[0]}.${parts[1]}`),
	);
	assert.equal(ok, true);
});

test("convertOpenAiToInteractions handles multimodal, tools, thinking suffix, and clamping", () => {
	const req = convertOpenAiToInteractions({
		model: "gemini-4-hydrogen:high",
		temperature: 0.7,
		max_tokens: 4096,
		tools: [
			{
				type: "function",
				function: {
					name: "get_weather",
					description: "Fetch weather",
					parameters: { type: "object", properties: { city: { type: "string" } } },
				},
			},
		],
		tool_choice: "required",
		messages: [
			{ role: "system", content: "You are helpful." },
			{
				role: "user",
				content: [
					{ type: "text", text: "Check Tokyo" },
					{ type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
				],
			},
			{
				role: "assistant",
				content: "Checking now.",
				tool_calls: [{ id: "call_1", type: "function", function: { name: "get_weather", arguments: '{"city":"Tokyo"}' } }],
			},
			{ role: "tool", tool_call_id: "call_1", name: "get_weather", content: "Sunny 22C" },
		],
	});

	assert.equal(req.model, "gemini-4-hydrogen");
	assert.equal(req.store, false);
	assert.equal(req.stream, true);
	assert.equal(req.system_instruction, "You are helpful.");
	assert.deepEqual(req.generation_config, {
		thinking_level: "high",
		thinking_summaries: "auto",
		max_output_tokens: 4096,
		tool_choice: "any",
	});
	assert.equal("temperature" in req.generation_config, false);
	assert.deepEqual(req.input, [
		{
			type: "user_input",
			content: [
				{ type: "text", text: "Check Tokyo" },
				{ type: "image", mime_type: "image/png", data: "AAAA" },
			],
		},
		{ type: "model_output", content: [{ type: "text", text: "Checking now." }] },
		{ type: "thought", signature: "skip_thought_signature_validator" },
		{ type: "function_call", id: "call_1", name: "get_weather", arguments: { city: "Tokyo" } },
		{ type: "function_result", call_id: "call_1", name: "get_weather", result: "Sunny 22C" },
	]);

	// Gemini 4 cannot turn thinking off; minimal/off clamps to low.
	const clamped = convertOpenAiToInteractions({
		model: "gemini-4-neon",
		reasoning_effort: "minimal",
		messages: [{ role: "user", content: "hi" }],
	});
	assert.equal(clamped.generation_config.thinking_level, "low");
});

test("classifyInteractionsError handles 429 variants, 403 non-Ultra, kill switch, and 401 array", () => {
	const daily = classifyInteractionsError(
		429,
		new Headers({ "retry-after": "19104" }),
		JSON.stringify({
			error: {
				message:
					"You've reached today's AI Ultra limit for gemini-4-hydrogen in third-party apps. Your daily limit refreshes in 5 hours, 18 minutes.",
			},
		}),
		"gemini-4-hydrogen",
	);
	assert.equal(daily.kind, "daily");
	assert.equal(daily.retryAfter, "19104");

	const zero = classifyInteractionsError(
		429,
		new Headers(),
		JSON.stringify({ error: { message: "Rate limit exceeded for model gemini-4-argon (limit: 0 tokens per day)" } }),
		"gemini-4-argon",
	);
	assert.equal(zero.kind, "not-on-plan");

	const perMinute = classifyInteractionsError(
		429,
		new Headers(),
		JSON.stringify({ error: { message: "Too many requests." } }),
		"gemini-4-hydrogen",
	);
	assert.equal(perMinute.kind, "per-minute");

	const nonUltra = classifyInteractionsError(
		403,
		new Headers(),
		JSON.stringify({ error: { message: "Permission denied." } }),
		"gemini-4-hydrogen",
	);
	assert.equal(nonUltra.kind, "ineligible_plan");

	const disabled = classifyInteractionsError(
		403,
		new Headers(),
		JSON.stringify([
			{
				error: {
					code: 403,
					message: "Permission denied.",
					details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "SERVICE_DISABLED" }],
				},
			},
		]),
		"gemini-4-hydrogen",
	);
	assert.equal(disabled.kind, "service_disabled");

	const unauth = classifyInteractionsError(
		401,
		new Headers(),
		JSON.stringify([{ error: { code: 401, message: "Request had invalid authentication credentials." } }]),
		"gemini-4-hydrogen",
	);
	assert.equal(unauth.kind, "auth");
});

function buildMockSseResponse(frames) {
	const text = frames.map((f) => `event: ${f.event_type}\ndata: ${JSON.stringify(f)}\n\n`).join("") + "event: done\ndata: [DONE]\n\n";
	return new Response(text, { status: 200, headers: { "content-type": "text/event-stream" } });
}

test("proxy server end-to-end: /v1/models, streaming, non-streaming, and 403 passthrough", async () => {
	let mode = "ok";
	let lastCapturedAuth = "";
	let lastCapturedBody = null;

	const mockFetch = async (_url, init) => {
		lastCapturedAuth = init.headers.Authorization;
		lastCapturedBody = JSON.parse(init.body);
		if (mode === "403") {
			return new Response(
				JSON.stringify({ error: { code: 403, message: "Caller does not have an active Google AI Ultra subscription." } }),
				{ status: 403, headers: { "content-type": "application/json" } },
			);
		}
		return buildMockSseResponse([
			{ event_type: "step.start", index: 0, step: { type: "thought" } },
			{ event_type: "step.delta", index: 0, delta: { type: "thought_summary", content: { type: "text", text: "Thinking..." } } },
			{ event_type: "step.stop", index: 0 },
			{ event_type: "step.start", index: 1, step: { type: "model_output" } },
			{ event_type: "step.delta", index: 1, delta: { type: "text", text: "Hello " } },
			{ event_type: "step.delta", index: 1, delta: { type: "text", text: "world!" } },
			{ event_type: "step.stop", index: 1 },
			{
				event_type: "interaction.completed",
				interaction: {
					id: "int_1",
					status: "completed",
					usage: {
						total_tokens: 30,
						total_input_tokens: 10,
						total_cached_tokens: 2,
						total_output_tokens: 12,
						total_thought_tokens: 8,
					},
				},
			},
		]);
	};

	const server = createProxyServer({
		endpoint: "https://mock.google.test/v1beta/interactions:createPerUserQuota",
		fetchImpl: mockFetch,
		authProvider: async () => ({ access: "mock-access-token" }),
	});

	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address();
	const baseUrl = `http://127.0.0.1:${port}`;

	try {
		// 1. /v1/models
		const modelsRes = await fetch(`${baseUrl}/v1/models`);
		assert.equal(modelsRes.status, 200);
		const modelsJson = await modelsRes.json();
		assert.deepEqual(
			modelsJson.data.map((m) => m.id),
			["gemini-4-hydrogen", "gemini-4-neon", "gemini-4-carbon", "gemini-3.5-flash-lite"],
		);

		// 2. Streaming /v1/chat/completions
		const streamRes = await fetch(`${baseUrl}/v1/chat/completions`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				model: "gemini-4-hydrogen:medium",
				stream: true,
				messages: [{ role: "user", content: "hi" }],
			}),
		});
		assert.equal(streamRes.status, 200);
		assert.equal(lastCapturedAuth, "Bearer mock-access-token");
		assert.equal(lastCapturedBody.generation_config.thinking_level, "medium");

		const rawSse = await streamRes.text();
		const chunks = rawSse
			.split(/\r?\n\r?\n/)
			.filter((b) => b.startsWith("data:") && !b.includes("[DONE]"))
			.map((b) => JSON.parse(b.slice(5).trim()));

		const reasoning = chunks.map((c) => c.choices?.[0]?.delta?.reasoning_content || "").join("");
		const content = chunks.map((c) => c.choices?.[0]?.delta?.content || "").join("");
		const finalChunk = chunks.at(-1);

		assert.equal(reasoning, "Thinking...");
		assert.equal(content, "Hello world!");
		assert.equal(finalChunk.choices[0].finish_reason, "stop");
		assert.equal(finalChunk.usage.prompt_tokens, 10);
		assert.equal(finalChunk.usage.completion_tokens, 20);
		assert.equal(finalChunk.usage.completion_tokens_details.reasoning_tokens, 8);

		// 3. Non-streaming /v1/chat/completions
		const nonStreamRes = await fetch(`${baseUrl}/v1/chat/completions`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				model: "gemini-4-neon",
				stream: false,
				messages: [{ role: "user", content: "hi" }],
			}),
		});
		assert.equal(nonStreamRes.status, 200);
		const nonStreamJson = await nonStreamRes.json();
		assert.equal(nonStreamJson.choices[0].message.reasoning_content, "Thinking...");
		assert.equal(nonStreamJson.choices[0].message.content, "Hello world!");
		assert.equal(nonStreamJson.usage.total_tokens, 30);

		// 4. Upstream 403 non-Ultra error propagation
		mode = "403";
		const errRes = await fetch(`${baseUrl}/v1/chat/completions`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				model: "gemini-4-hydrogen",
				stream: false,
				messages: [{ role: "user", content: "hi" }],
			}),
		});
		assert.equal(errRes.status, 403);
		const errJson = await errRes.json();
		assert.equal(errJson.error.code, "ineligible_plan");
		assert.match(errJson.error.message, /Google AI Ultra/);
	} finally {
		await new Promise((resolve) => server.close(resolve));
	}
});

test("getClientConfig resolves presets, custom overrides, and loadDotEnv respects existing env", () => {
	const prevId = process.env.GOOGLE_AI_PLAN_CLIENT_ID;
	const prevSecret = process.env.GOOGLE_AI_PLAN_CLIENT_SECRET;
	const prevPreset = process.env.CLIENT_PRESET;
	const prevCustom = process.env.GEMINI_PI_BRIDGE_TEST_VAR;
	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-pi-bridge-"));
	const envFile = path.join(tmpDir, ".env");

	try {
		delete process.env.GOOGLE_AI_PLAN_CLIENT_ID;
		delete process.env.GOOGLE_AI_PLAN_CLIENT_SECRET;
		delete process.env.CLIENT_PRESET;

		assert.equal(getClientConfig().preset, "openclaw");
		assert.equal(getClientConfig("opencode").preset, "opencode");
		assert.equal(getClientConfig({ preset: "pi" }).preset, "pi");
		assert.equal(getPresetById("1")?.id, "openclaw");
		assert.equal(getPresetById("2")?.id, "opencode");
		assert.equal(getPresetById("3")?.id, "pi");
		assert.equal(CLIENT_PRESETS.length, 3);
		assert.throws(() => getClientConfig("unknown-client"), /Unknown Google OAuth client preset/);

		assert.deepEqual(getClientConfig({ clientId: "cid", clientSecret: "csec" }), {
			clientId: "cid",
			clientSecret: "csec",
			preset: "custom",
		});

		fs.writeFileSync(
			envFile,
			'# comment\nGEMINI_PI_BRIDGE_TEST_VAR="hello world"\nGOOGLE_AI_PLAN_CLIENT_ID=from_dotenv\n',
			"utf8",
		);
		process.env.GOOGLE_AI_PLAN_CLIENT_ID = "already_set";
		loadDotEnv(envFile);
		assert.equal(process.env.GEMINI_PI_BRIDGE_TEST_VAR, "hello world");
		assert.equal(process.env.GOOGLE_AI_PLAN_CLIENT_ID, "already_set");
	} finally {
		if (prevId === undefined) delete process.env.GOOGLE_AI_PLAN_CLIENT_ID;
		else process.env.GOOGLE_AI_PLAN_CLIENT_ID = prevId;
		if (prevSecret === undefined) delete process.env.GOOGLE_AI_PLAN_CLIENT_SECRET;
		else process.env.GOOGLE_AI_PLAN_CLIENT_SECRET = prevSecret;
		if (prevPreset === undefined) delete process.env.CLIENT_PRESET;
		else process.env.CLIENT_PRESET = prevPreset;
		if (prevCustom === undefined) delete process.env.GEMINI_PI_BRIDGE_TEST_VAR;
		else process.env.GEMINI_PI_BRIDGE_TEST_VAR = prevCustom;
		fs.rmSync(tmpDir, { recursive: true, force: true });
	}
});
