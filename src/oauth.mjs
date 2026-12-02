import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { loadDotEnv } from "./env.mjs";

loadDotEnv();

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export const AUTHORIZE_URL = "https://accounts.google.com/o/oauth2/v2/auth";
export const TOKEN_URL = "https://oauth2.googleapis.com/token";
export const QUOTA_SCOPE = "https://www.googleapis.com/auth/generative-language.peruserquota";
export const SCOPES = `openid email profile ${QUOTA_SCOPE}`;
export const CALLBACK_PATH = "/oauth2callback";
const CALLBACK_TIMEOUT_MS = 10 * 60 * 1000;
const REFRESH_MARGIN_MS = 5 * 60 * 1000;
const SIGN_IN_AGAIN = "Google AI Plan 登录凭据已失效或过期，请重新运行 npm run login。";

const encoder = new TextEncoder();

export const CLIENT_PRESETS = [
	{
		id: "openclaw",
		name: "OpenClaw (龙虾)",
		description: "2026-12 最新合并，推荐首选",
		clientId: "627614795142-8cahe9iqbo1i08bqtjap2dap8gtd1p2f.apps.googleusercontent.com",
		clientSecret: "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",
	},
	{
		id: "opencode",
		name: "OpenCode",
		description: "2026-12 最新合并",
		clientId: "680186431664-n77kagmc2shlutibutg718vdv027dpl1.apps.googleusercontent.com",
		clientSecret: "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",
	},
	{
		id: "pi",
		name: "Pi",
		description: "早期测试通道（未过公开验证，新号可能受限）",
		clientId: "1023131902207-qip7ip8p3hl0hi4cptjkv2dkigkt03om.apps.googleusercontent.com",
		clientSecret: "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",
	},
];

export function getPresetById(idOrIndex) {
	if (!idOrIndex) return undefined;
	const key = String(idOrIndex).trim().toLowerCase();
	if (/^[1-9]\d*$/.test(key)) {
		return CLIENT_PRESETS[Number(key) - 1];
	}
	return CLIENT_PRESETS.find((p) => p.id === key);
}

export function getDefaultAuthPath() {
	return process.env.AUTH_FILE ? path.resolve(process.env.AUTH_FILE) : path.join(PROJECT_ROOT, "auth.json");
}

export function getClientConfig(override) {
	if (typeof override === "string") {
		const preset = getPresetById(override);
		if (!preset) {
			throw new Error(`Unknown Google OAuth client preset "${override}". Supported: ${CLIENT_PRESETS.map((p) => p.id).join(", ")}`);
		}
		return { clientId: preset.clientId, clientSecret: preset.clientSecret, preset: preset.id };
	}
	if (override?.clientId && override?.clientSecret) {
		const matched = CLIENT_PRESETS.find((p) => p.clientId === override.clientId);
		return { clientId: override.clientId, clientSecret: override.clientSecret, preset: override.preset ?? matched?.id ?? "custom" };
	}
	if (override?.preset) {
		const preset = getPresetById(override.preset);
		if (!preset) {
			throw new Error(`Unknown Google OAuth client preset "${override.preset}". Supported: ${CLIENT_PRESETS.map((p) => p.id).join(", ")}`);
		}
		return { clientId: preset.clientId, clientSecret: preset.clientSecret, preset: preset.id };
	}
	const envPreset = process.env.CLIENT_PRESET;
	if (envPreset) {
		const preset = getPresetById(envPreset);
		if (!preset) {
			throw new Error(`Unknown CLIENT_PRESET "${envPreset}". Supported: ${CLIENT_PRESETS.map((p) => p.id).join(", ")}`);
		}
		return { clientId: preset.clientId, clientSecret: preset.clientSecret, preset: preset.id };
	}
	const envId = process.env.GOOGLE_AI_PLAN_CLIENT_ID;
	const envSecret = process.env.GOOGLE_AI_PLAN_CLIENT_SECRET;
	if (envId && envSecret) {
		const matched = CLIENT_PRESETS.find((p) => p.clientId === envId);
		return { clientId: envId, clientSecret: envSecret, preset: matched?.id ?? "custom" };
	}
	const fallback = CLIENT_PRESETS[0];
	return { clientId: fallback.clientId, clientSecret: fallback.clientSecret, preset: fallback.id };
}

function base64url(bytes) {
	return Buffer.from(bytes instanceof ArrayBuffer ? new Uint8Array(bytes) : bytes).toString("base64url");
}

function randomToken(byteLength) {
	return base64url(crypto.getRandomValues(new Uint8Array(byteLength)));
}

export async function generatePkce() {
	const verifier = randomToken(32);
	const digest = await crypto.subtle.digest("SHA-256", encoder.encode(verifier));
	return { verifier, challenge: base64url(digest) };
}

/**
 * Generate an ECDSA P-256 key pair for DPoP (RFC 9449).
 * Only keep kty/crv/x/y/d; Google rejects extra WebCrypto fields like ext/key_ops.
 */
export async function createDpopKey() {
	const { privateKey } = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign"]);
	const { kty, crv, x, y, d } = await crypto.subtle.exportKey("jwk", privateKey);
	if (!kty || !crv || !x || !y || !d) throw new Error("Failed to export DPoP P-256 key");
	return { kty, crv, x, y, d };
}

/**
 * Sign a DPoP proof JWT for Google's token endpoint.
 * WebCrypto ECDSA returns raw 64-byte IEEE P1363 R||S signature, which Google expects.
 */
export async function createDpopProof(key, claims = {}) {
	const { kty, crv, x, y } = key;
	const header = { typ: "dpop+jwt", alg: "ES256", jwk: { kty, crv, x, y } };
	const { iat = Math.floor(Date.now() / 1000), ...rest } = claims;
	const payload = { ...rest, htm: "POST", htu: TOKEN_URL, iat };
	const input = `${base64url(encoder.encode(JSON.stringify(header)))}.${base64url(encoder.encode(JSON.stringify(payload)))}`;
	const signingKey = await crypto.subtle.importKey(
		"jwk",
		{ kty: key.kty, crv: key.crv, x: key.x, y: key.y, d: key.d },
		{ name: "ECDSA", namedCurve: "P-256" },
		false,
		["sign"],
	);
	const signature = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, signingKey, encoder.encode(input));
	return `${input}.${base64url(signature)}`;
}

export function checkIdToken(idToken, expectedNonce, clientId) {
	if (!idToken) throw new Error("Google sign-in returned no id_token");
	const parts = idToken.split(".");
	if (parts.length < 2) throw new Error("Malformed id_token");
	const claims = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
	const issuerOk = claims.iss === "https://accounts.google.com" || claims.iss === "accounts.google.com";
	const notExpired = Number(claims.exp ?? 0) * 1000 > Date.now() - 60_000;
	if (!issuerOk || claims.aud !== clientId || claims.nonce !== expectedNonce || !notExpired) {
		throw new Error("Google id_token failed validation (iss/aud/nonce/exp mismatch)");
	}
	return claims;
}

function readDpopKey(credential) {
	const key = credential?.dpopKey;
	if (!key || typeof key !== "object") throw new Error(SIGN_IN_AGAIN);
	const fields = [key.kty, key.crv, key.x, key.y, key.d];
	if (!fields.every((field) => typeof field === "string" && field.length > 0)) {
		throw new Error(SIGN_IN_AGAIN);
	}
	return { kty: key.kty, crv: key.crv, x: key.x, y: key.y, d: key.d };
}

export async function loadCredential(authPath = getDefaultAuthPath()) {
	try {
		const raw = await fs.readFile(authPath, "utf8");
		return JSON.parse(raw);
	} catch (err) {
		if (err?.code === "ENOENT") return null;
		throw err;
	}
}

export async function saveCredential(credential, authPath = getDefaultAuthPath()) {
	await fs.mkdir(path.dirname(authPath), { recursive: true });
	await fs.writeFile(authPath, `${JSON.stringify(credential, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
}

async function postToken(client, params, dpop, signal, fetchImpl = globalThis.fetch) {
	const response = await fetchImpl(TOKEN_URL, {
		method: "POST",
		headers: {
			"Content-Type": "application/x-www-form-urlencoded",
			Accept: "application/json",
			DPoP: dpop,
		},
		body: new URLSearchParams({
			...params,
			client_id: client.clientId,
			client_secret: client.clientSecret,
		}),
		signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000),
	});
	const text = await response.text();
	let body;
	try {
		body = JSON.parse(text);
	} catch {
		body = { error: `HTTP ${response.status}`, error_description: text };
	}
	const parsedDate = Date.parse(response.headers.get("date") ?? "");
	return {
		status: response.status,
		body,
		nonce: response.headers.get("dpop-nonce") ?? undefined,
		serverTime: Number.isNaN(parsedDate) ? undefined : Math.floor(parsedDate / 1000),
	};
}

function describeTokenError(prefix, status, body) {
	return new Error(`${prefix}: ${status} ${body?.error ?? ""} ${body?.error_description ?? ""}`.trim());
}

function accessExpiry(body) {
	return Date.now() + Number(body.expires_in ?? 3599) * 1000;
}

function trySpawn(cmd, args, opts) {
	try {
		const child = spawn(cmd, args, opts);
		child.on("error", () => {});
		child.unref();
	} catch {
		// User can always copy the printed URL manually.
	}
}

function openBrowserUrl(url) {
	if (process.platform === "win32") {
		trySpawn("powershell.exe", ["-NoProfile", "-Command", "Start-Process $env:OPEN_URL"], {
			stdio: "ignore",
			detached: true,
			windowsHide: true,
			env: { ...process.env, OPEN_URL: url },
		});
	} else if (process.platform === "darwin") {
		trySpawn("open", [url], { stdio: "ignore", detached: true });
	} else if (process.platform === "android" || process.env.TERMUX_VERSION) {
		trySpawn("termux-open-url", [url], { stdio: "ignore", detached: true });
	} else {
		trySpawn("xdg-open", [url], { stdio: "ignore", detached: true });
	}
}

function escapeHtml(text) {
	return String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export async function loginWithGoogle({ authPath = getDefaultAuthPath(), client: clientOverride, preset, openBrowser = true, fetchImpl = globalThis.fetch } = {}) {
	const client = getClientConfig(clientOverride ?? (preset ? { preset } : undefined));
	const { verifier, challenge } = await generatePkce();
	const state = randomToken(32);
	const nonce = randomToken(32);
	const dpopKey = await createDpopKey();

	let settled = false;
	let resolveAuth;
	let rejectAuth;
	const authPromise = new Promise((resolve, reject) => {
		resolveAuth = resolve;
		rejectAuth = reject;
	});

	let callbackRedirectUri = "";
	async function exchangeCode(code) {
		// Code exchange proof MUST use SHA-256(code) as jti.
		const jti = base64url(await crypto.subtle.digest("SHA-256", encoder.encode(code)));
		const { status, body } = await postToken(
			client,
			{
				grant_type: "authorization_code",
				code,
				code_verifier: verifier,
				redirect_uri: callbackRedirectUri,
			},
			await createDpopProof(dpopKey, { jti }),
			undefined,
			fetchImpl,
		);
		if (status !== 200 || !body.access_token || !body.refresh_token) {
			throw describeTokenError("Google token exchange failed", status, body);
		}
		if (!(body.scope ?? "").split(/\s+/).includes(QUOTA_SCOPE)) {
			throw new Error(`Google 未授予 ${QUOTA_SCOPE} 权限，请重试登录并勾选相关权限。`);
		}
		const claims = checkIdToken(body.id_token, nonce, client.clientId);
		const credential = {
			type: "oauth",
			clientPreset: client.preset,
			access: body.access_token,
			refresh: body.refresh_token,
			expires: accessExpiry(body),
			dpopKey,
			email: claims.email,
		};
		await saveCredential(credential, authPath);
		return credential;
	}

	const server = http.createServer(async (req, res) => {
		try {
			const reqUrl = new URL(req.url || "/", callbackRedirectUri || "http://127.0.0.1");
			if (reqUrl.pathname !== CALLBACK_PATH) {
				res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
				res.end("Not found");
				return;
			}
			const errParam = reqUrl.searchParams.get("error");
			const reqState = reqUrl.searchParams.get("state");
			const code = reqUrl.searchParams.get("code");
			if (reqState !== state) {
				res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
				res.end("<h3>State mismatch. Please retry login.</h3>");
				return;
			}
			if (errParam) {
				const err = new Error(`Google sign-in canceled/failed: ${errParam}`);
				res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
				res.end(`<h3>Sign-in failed</h3><pre>${escapeHtml(err.message)}</pre>`);
				if (!settled) {
					settled = true;
					rejectAuth(err);
				}
				return;
			}
			if (!code) {
				res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
				res.end("<h3>Missing authorization code.</h3>");
				return;
			}
			const cred = await exchangeCode(code);
			res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
			res.end("<h2>Google AI Plan 登录成功</h2><p>可以关闭此页面并返回终端。</p>");
			if (!settled) {
				settled = true;
				resolveAuth(cred);
			}
		} catch (err) {
			res.writeHead(500, { "Content-Type": "text/html; charset=utf-8" });
			res.end(`<h3>Token exchange failed</h3><pre>${escapeHtml(err?.message || String(err))}</pre>`);
			if (!settled) {
				settled = true;
				rejectAuth(err);
			}
		}
	});

	await new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => resolve());
	});

	const addr = server.address();
	callbackRedirectUri = `http://127.0.0.1:${addr.port}${CALLBACK_PATH}`;
	const authParams = new URLSearchParams({
		client_id: client.clientId,
		redirect_uri: callbackRedirectUri,
		response_type: "code",
		scope: SCOPES,
		code_challenge: challenge,
		code_challenge_method: "S256",
		state,
		nonce,
	});
	const authUrl = `${AUTHORIZE_URL}?${authParams.toString()}`;

	console.log("\n请在浏览器中打开以下链接完成 Google 登录：");
	console.log(authUrl);
	console.log("\n如果浏览器在另一台机器上，完成授权后可直接把地址栏里的最终回调 URL 粘贴到这里按回车：\n");
	if (openBrowser) openBrowserUrl(authUrl);

	const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
	rl.on("line", async (line) => {
		const trimmed = line.trim();
		if (!trimmed || settled) return;
		try {
			const parsed = new URL(trimmed);
			if (parsed.searchParams.get("state") !== state) {
				console.error("回调 URL 的 state 不匹配，请确认粘贴了完整的最终跳转地址。");
				return;
			}
			const errParam = parsed.searchParams.get("error");
			if (errParam) {
				throw new Error(`Google sign-in failed: ${errParam}`);
			}
			const code = parsed.searchParams.get("code");
			if (!code) throw new Error("回调 URL 缺少 code 参数。");
			const cred = await exchangeCode(code);
			if (!settled) {
				settled = true;
				resolveAuth(cred);
			}
		} catch (err) {
			if (!settled) {
				settled = true;
				rejectAuth(err);
			}
		}
	});

	const timer = setTimeout(() => {
		if (!settled) {
			settled = true;
			rejectAuth(new Error("登录超时（10 分钟内未收到回调）"));
		}
	}, CALLBACK_TIMEOUT_MS);

	try {
		return await authPromise;
	} finally {
		clearTimeout(timer);
		rl.close();
		server.close();
	}
}

export async function refreshCredential(credential, { authPath = getDefaultAuthPath(), client: clientOverride, signal, fetchImpl = globalThis.fetch } = {}) {
	const presetFallback = credential?.clientPreset && credential.clientPreset !== "custom" ? { preset: credential.clientPreset } : undefined;
	const client = getClientConfig(clientOverride ?? presetFallback);
	if (!credential?.refresh) throw new Error(SIGN_IN_AGAIN);
	const dpopKey = readDpopKey(credential);
	const proof = {
		...(typeof credential.dpopNonce === "string" && credential.dpopNonce ? { nonce: credential.dpopNonce } : {}),
	};

	const sendRefresh = async () => {
		const dpop = await createDpopProof(dpopKey, { jti: randomToken(24), ...proof });
		return postToken(
			client,
			{ grant_type: "refresh_token", refresh_token: credential.refresh },
			dpop,
			signal,
			fetchImpl,
		);
	};

	let result = await sendRefresh();
	for (let retry = 0; retry < 2; retry++) {
		if (result.body?.error === "use_dpop_nonce" && result.nonce && proof.nonce !== result.nonce) {
			proof.nonce = result.nonce;
		} else if (result.body?.error === "invalid_dpop_proof" && proof.iat === undefined && result.serverTime) {
			proof.iat = result.serverTime;
		} else {
			break;
		}
		result = await sendRefresh();
	}

	const { status, body, nonce } = result;
	if (status !== 200 || !body?.access_token) {
		if (body?.error === "invalid_grant" || body?.error === "unauthorized_client") {
			throw new Error(SIGN_IN_AGAIN);
		}
		throw describeTokenError("Google token refresh failed", status, body);
	}

	const dpopNonce = nonce ?? proof.nonce;
	const updated = {
		...credential,
		access: body.access_token,
		expires: accessExpiry(body),
		...(dpopNonce ? { dpopNonce } : {}),
	};
	if (authPath) {
		await saveCredential(updated, authPath);
	}
	return updated;
}

const inflightRefreshes = new Map();

export async function getValidAccessToken({ authPath = getDefaultAuthPath(), client, signal, fetchImpl = globalThis.fetch } = {}) {
	const credential = await loadCredential(authPath);
	if (!credential?.access) {
		throw new Error("未找到登录凭据，请先运行 npm run login。");
	}
	if (typeof credential.expires === "number" && credential.expires - Date.now() > REFRESH_MARGIN_MS) {
		return { access: credential.access, credential };
	}

	const lockKey = authPath || "__default__";
	let pending = inflightRefreshes.get(lockKey);
	if (!pending) {
		pending = refreshCredential(credential, { authPath, client, signal, fetchImpl }).finally(() => {
			inflightRefreshes.delete(lockKey);
		});
		inflightRefreshes.set(lockKey, pending);
	}
	const updated = await pending;
	return { access: updated.access, credential: updated };
}
