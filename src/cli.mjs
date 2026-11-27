import { loadDotEnv } from "./env.mjs";
import { convertOpenAiToInteractions, MODELS, streamInteractions } from "./interactions.mjs";
import { getDefaultAuthPath, getValidAccessToken, loadCredential, loginWithGoogle } from "./oauth.mjs";

loadDotEnv();

const args = process.argv.slice(2);
const command = args[0] || "help";

function printHelp() {
	console.log(`用法:
  npm run login                 打开浏览器登录 Google 账号（PKCE + DPoP）并保存 auth.json
  npm run status                查看当前登录凭据状态与过期时间
  npm run test:live             测试默认模型（gemini-4-hydrogen）
  npm run test:all              依次测试全部 4 个模型
  node src/cli.mjs test [model] [--all] [--prompt "..."]
  npm start                     启动本地 OpenAI 兼容反代（http://127.0.0.1:8789/v1）`);
}

async function cmdLogin() {
	const cred = await loginWithGoogle();
	console.log("\n登录成功！");
	console.log(`账号: ${cred.email || "(unknown)"}`);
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
	const remainingMin = Math.round((cred.expires - Date.now()) / 60000);
	console.log(`凭据文件: ${authPath}`);
	console.log(`账号: ${cred.email || "(unknown)"}`);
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
