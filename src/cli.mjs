import readline from "node:readline/promises";
import { loadDotEnv } from "./env.mjs";
import { convertOpenAiToInteractions, MODELS, streamInteractions } from "./interactions.mjs";
import {
	CLIENT_PRESETS,
	getDefaultAuthPath,
	getPresetById,
	getValidAccessToken,
	loadCredential,
	loginWithGoogle,
} from "./oauth.mjs";

loadDotEnv();

const args = process.argv.slice(2);
const command = args[0] || "help";

function printHelp() {
	console.log(`用法:
  npm run login                 交互选择 OpenClaw / OpenCode / Pi 通道并登录 Google
  node src/cli.mjs login [通道] 直接指定通道登录（openclaw | opencode | pi | custom）
  npm run status                查看当前登录凭据状态与绑定通道
  npm run test:live             测试默认模型（gemini-4-hydrogen）
  npm run test:all              依次测试全部 4 个模型
  node src/cli.mjs test [model] [--all] [--prompt "..."]
  npm start                     启动本地 OpenAI 兼容反代（http://127.0.0.1:8789/v1）`);
}

function getCustomEnvClient() {
	const envId = process.env.GOOGLE_AI_PLAN_CLIENT_ID;
	const envSecret = process.env.GOOGLE_AI_PLAN_CLIENT_SECRET;
	if (!envId || !envSecret) return null;
	if (CLIENT_PRESETS.some((p) => p.clientId === envId)) return null;
	return { clientId: envId, clientSecret: envSecret, preset: "custom" };
}

async function resolveLoginSelection() {
	const loginArgs = args.slice(1);
	const flagIdx = loginArgs.indexOf("--client");
	const rawArg = flagIdx !== -1 ? loginArgs[flagIdx + 1] : loginArgs.find((a) => !a.startsWith("-"));

	if (rawArg) {
		if (rawArg.toLowerCase() === "custom") {
			const custom = getCustomEnvClient();
			if (!custom) throw new Error("当前 .env 未配置自定义 GOOGLE_AI_PLAN_CLIENT_ID / SECRET。");
			return { client: custom, label: "自定义 (.env)" };
		}
		const preset = getPresetById(rawArg);
		if (!preset) {
			throw new Error(`未知客户端通道 "${rawArg}"，可选：${CLIENT_PRESETS.map((p) => p.id).join(" / ")}`);
		}
		return { preset: preset.id, label: preset.name };
	}

	const custom = getCustomEnvClient();
	console.log("\n请选择要使用的 Google OAuth 客户端通道：");
	CLIENT_PRESETS.forEach((p, idx) => {
		console.log(`  [${idx + 1}] ${p.name.padEnd(18, " ")} - ${p.description}`);
	});
	if (custom) {
		console.log(`  [${CLIENT_PRESETS.length + 1}] 自定义 (.env)      - 使用 .env 中配置的 Client`);
	}
	const maxChoice = custom ? CLIENT_PRESETS.length + 1 : CLIENT_PRESETS.length;

	const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
	let answer = "";
	try {
		answer = (await rl.question(`\n请输入编号 [1-${maxChoice}]（直接回车默认 1）: `)).trim();
	} finally {
		rl.close();
	}

	if (!answer) {
		return { preset: CLIENT_PRESETS[0].id, label: CLIENT_PRESETS[0].name };
	}
	if (custom && answer === String(maxChoice)) {
		return { client: custom, label: "自定义 (.env)" };
	}
	const chosen = getPresetById(answer);
	if (!chosen) {
		throw new Error(`无效选项 "${answer}"，请输入 1-${maxChoice} 或通道名称（openclaw/opencode/pi）。`);
	}
	return { preset: chosen.id, label: chosen.name };
}

async function cmdLogin() {
	const selection = await resolveLoginSelection();
	console.log(`\n正在使用通道 [${selection.label}] 发起 Google 登录...`);
	const cred = await loginWithGoogle({ preset: selection.preset, client: selection.client });
	console.log("\n登录成功！");
	console.log(`账号: ${cred.email || "(unknown)"}`);
	console.log(`绑定通道: ${cred.clientPreset || selection.preset || "custom"}`);
	console.log(`凭据保存位置: ${getDefaultAuthPath()}`);
	console.log(`Access Token 有效期至: ${new Date(cred.expires).toLocaleString()}`);
	console.log("接下来可运行 `npm run test:all` 实测 Google 服务端响应，或 `npm start` 启动反代。");
}

async function cmdStatus() {
	const authPath = getDefaultAuthPath();
	const cred = await loadCredential(authPath);
	if (!cred) {
		console.log(`未找到凭据文件 (${authPath})，请先运行 npm run login。`);
		return;
	}
	const presetInfo = getPresetById(cred.clientPreset);
	const remainingMin = Math.round((cred.expires - Date.now()) / 60000);
	console.log(`凭据文件: ${authPath}`);
	console.log(`账号: ${cred.email || "(unknown)"}`);
	console.log(`绑定通道: ${presetInfo ? `${presetInfo.id} (${presetInfo.name})` : cred.clientPreset || "未记录"}`);
	console.log(`Refresh Token: ${cred.refresh ? "已保存" : "缺失"}`);
	console.log(`DPoP P-256 密钥: ${cred.dpopKey?.d ? "已绑定" : "缺失"}`);
	console.log(
		`Access Token 状态: ${remainingMin > 0 ? `有效（约剩 ${remainingMin} 分钟，过期将自动 DPoP 刷新）` : "已过期（下次请求将自动 DPoP 刷新）"}`,
	);
}

async function testSingleModel(accessToken, modelId, prompt) {
	console.log(`\n=== 测试模型: ${modelId} ===`);
	const payload = convertOpenAiToInteractions({
		model: modelId,
		messages: [{ role: "user", content: prompt }],
	});
	const res = await streamInteractions({ accessToken, payload });
	if (!res.ok) {
		console.log(`HTTP 状态: ${res.status}`);
		console.log(`分类结果: [${res.error.kind}] ${res.error.message}`);
		if (res.error.retryAfter) console.log(`Retry-After: ${res.error.retryAfter}s`);
		console.log(`Google 原始返回:\n${res.error.rawBody}`);
		return;
	}

	let thinking = "";
	let text = "";
	let usage = null;
	let status = null;
	for await (const event of res.events) {
		if (event.event_type === "step.delta") {
			if (event.delta?.type === "thought_summary" && event.delta.content?.text) {
				thinking += event.delta.content.text;
			} else if (event.delta?.type === "text" && event.delta.text) {
				text += event.delta.text;
			}
		} else if (event.event_type === "interaction.completed") {
			status = event.interaction?.status;
			usage = event.interaction?.usage;
		} else if (event.event_type === "error") {
			console.log(`SSE Error: ${JSON.stringify(event)}`);
		}
	}
	console.log(`HTTP 状态: 200 OK (status=${status})`);
	if (thinking) console.log(`[思考摘要]: ${thinking.trim()}`);
	console.log(`[模型输出]: ${text.trim()}`);
	if (usage) console.log(`[Usage]: ${JSON.stringify(usage)}`);
}

async function cmdTest() {
	const testArgs = args.slice(1);
	const all = testArgs.includes("--all");
	let prompt = "Reply with just OK.";
	const promptIdx = testArgs.indexOf("--prompt");
	if (promptIdx !== -1 && testArgs[promptIdx + 1]) {
		prompt = testArgs[promptIdx + 1];
	}
	const explicitModel = testArgs.find((a, idx) => !a.startsWith("-") && idx !== promptIdx + 1);
	const targets = all ? Object.keys(MODELS) : [explicitModel || "gemini-4-hydrogen"];

	const { access } = await getValidAccessToken();
	for (const modelId of targets) {
		await testSingleModel(access, modelId, prompt);
	}
}

try {
	if (command === "login") await cmdLogin();
	else if (command === "status") await cmdStatus();
	else if (command === "test") await cmdTest();
	else printHelp();
} catch (err) {
	console.error(`\n错误: ${err?.message || err}`);
	process.exitCode = 1;
}
