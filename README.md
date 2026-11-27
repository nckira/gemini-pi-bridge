# gemini-pi-bridge

一个**零第三方依赖**（Node.js 22+ 原生 ESM）的本地 OpenAI 兼容桥接代理，将 Google 官方 **Gemini Interactions API（`:createPerUserQuota`）** 与 **PKCE + DPoP（RFC 9449）** OAuth 登录流程封装为标准 `/v1/chat/completions` 接口，可直接接入 **SillyTavern（酒馆）**、**AgyTavern** 或任意支持 OpenAI 协议的本地客户端。

## 核心特性

- **零依赖原生实现**：仅使用 Node.js 22+ 内置 `node:http`、`fetch` 与 WebCrypto（ECDSA P-256），无需 `npm install`。
- **完整 OAuth + DPoP 认证**：
  - 支持本地 Loopback 回调与远程手动粘贴回调 URL 双模式登录；
  - 自动生成 P-256 DPoP 密钥对并在 Token 过期前单飞刷新（自动处理 `use_dpop_nonce` 与时钟偏移重试）。
- **标准 OpenAI 兼容接口**：
  - `GET /health`、`GET /v1/models`、`POST /v1/chat/completions`（支持流式 SSE 与非流式 JSON）；
  - 支持多模态图片（Base64 Data URL）、工具调用（自动补齐 `skip_thought_signature_validator`）与思考摘要输出。
- **思考深度与格式灵活切换**：
  - 模型名支持 `:level` 后缀（例如 `gemini-4-hydrogen:high`），在不支持自定义额外参数的前端里也能直接选思考深度；
  - 支持 `reasoning_content`（默认）和 `<think>...</think>` 标签包裹两种思考输出模式。
- **默认本地回环绑定**：服务端严格绑定 `127.0.0.1`，不向局域网或公网暴露。

---

## 环境要求

- **Node.js `>= 22.0.0`**
- 一组已获 Google 批准使用 `https://www.googleapis.com/auth/generative-language.peruserquota` 权限的 **Desktop App OAuth Client 凭据**（`GOOGLE_AI_PLAN_CLIENT_ID` 与 `GOOGLE_AI_PLAN_CLIENT_SECRET`）。

> **如何获取 OAuth Client 凭据？（必读）**
> `https://www.googleapis.com/auth/generative-language.peruserquota` 是 Google 按应用单独白名单审批的权限，**自己在 Google Cloud Console 随便新建的普通 Desktop OAuth Client 无法通过授权**（会直接报错拒绝）。
> 为避免仓库触发密钥扫描或硬编码第三方密钥，本仓库不内置任何凭据：
> - 若你有自己获 Google 审批的 Desktop OAuth Client，直接填入 `.env` 即可；
> - 若没有，可直接前往上游开源客户端 PR **[earendil-works/pi#12614](https://github.com/earendil-works/pi/pull/12614)** 中的 **[packages/coding-agent/src/core/client-identity.ts](https://github.com/earendil-works/pi/blob/google-ai-plan/packages/coding-agent/src/core/client-identity.ts)**，找到 `PI_GOOGLE_AI_PLAN_CLIENT` 对象，将里面的 `clientId` 和 `clientSecret` 分别复制到本机 `.env` 的 `GOOGLE_AI_PLAN_CLIENT_ID` 与 `GOOGLE_AI_PLAN_CLIENT_SECRET`。

---

## 快速开始

### 1. 克隆仓库并配置 `.env`

```bash
git clone https://github.com/nckira/gemini-pi-bridge.git
cd gemini-pi-bridge
cp .env.example .env
```

打开 `.env`，填入上述获取到的 `clientId` 和 `clientSecret`：

```env
GOOGLE_AI_PLAN_CLIENT_ID=your-desktop-client-id.apps.googleusercontent.com
GOOGLE_AI_PLAN_CLIENT_SECRET=your-desktop-client-secret
```

### 2. 登录 Google 账号

```bash
npm run login
```

终端会自动拉起默认浏览器完成 Google 授权，并在项目根目录生成本地凭据文件 `auth.json`（`.gitignore` 已忽略，切勿提交或泄露）。

你可以随时查看凭据状态：

```bash
npm run status
```

### 3. 测试模型连通性

测试默认模型（`gemini-4-hydrogen`）：

```bash
npm run test:live
```

依次测试全部 4 个内置模型：

```bash
npm run test:all
```

自定义提示词测试单个模型：

```bash
node src/cli.mjs test gemini-4-neon --prompt "用一句话自我介绍"
```

### 4. 启动本地反代

```bash
npm start
```

默认监听：`http://127.0.0.1:8789/v1`

### 安卓 Termux（免电脑运行）

本工具无任何原生依赖，直接在安卓 Termux 上也能跑通：

```bash
pkg update && pkg install -y nodejs git
git clone https://github.com/nckira/gemini-pi-bridge.git
cd gemini-pi-bridge
cp .env.example .env && nano .env   # 填入上文中的 clientId 与 clientSecret
npm run login                       # 授权后可直接在手机浏览器或粘回回调地址完成登录
npm start
```

> 若 Termux 未自动拉起手机浏览器（例如未安装 `termux-api`），直接长按复制终端里打印出的登录链接到手机浏览器打开即可；授权跳转后如回调 `127.0.0.1` 失败，把浏览器地址栏的最终完整 URL 复制粘回 Termux 回车一样能完成登录。

---

## 接入酒馆（SillyTavern / AgyTavern）

在客户端中添加一个 **Custom (OpenAI-compatible)** 接口：

| 配置项 | 填写内容 |
| :--- | :--- |
| **API 类型** | Chat Completion → Custom (OpenAI-compatible) |
| **Endpoint / Base URL** | `http://127.0.0.1:8789/v1`（若酒馆跑在局域网另一台设备上，设 `HOST=你的局域网IP` 后填 `http://你的局域网IP:8789/v1`） |
| **API Key** | 任意非空字符（若设置了 `PROXY_API_KEY` 则填对应值） |
| **模型名称** | `gemini-4-hydrogen` / `gemini-4-neon` / `gemini-4-carbon` / `gemini-3.5-flash-lite` |

> **酒馆防截断 / 思考预算提醒**：Gemini 4 的思考 token 会计入 `max_output_tokens`，建议将酒馆的「最大回复长度 / Max Response」设在 **4096 或以上（推荐 8192+）**，否则思考过程可能吃光上限导致正文返回为空；高尺度创作场景建议搭配开启酒馆工具抗截断。

### 模型与思考等级说明

你可以在模型名后直接拼接 `:等级` 来控制 `thinking_level`（也可以在请求体中传 `reasoning_effort` 或 `thinking_level`）：

| 模型 ID | 支持的思考等级 | 默认等级 | 备注 |
| :--- | :--- | :--- | :--- |
| `gemini-4-hydrogen` | `low` / `medium` / `high` / `xhigh` | `low` | Gemini 4 无法彻底关闭思考 |
| `gemini-4-neon` | `low` / `medium` / `high` / `xhigh` | `low` | Gemini 4 无法彻底关闭思考 |
| `gemini-4-carbon` | `low` / `medium` / `high` | `low` | Gemini 4 无法彻底关闭思考 |
| `gemini-3.5-flash-lite` | `minimal` / `low` / `medium` / `high` | `minimal` | 可降至 `minimal` |

例如在酒馆模型框填写 `gemini-4-neon:high`，桥接层会自动把模型名还原为 `gemini-4-neon`，并将 `generation_config.thinking_level` 设为 `"high"`。

如果你的酒馆版本不识别 OpenAI 标准的 `delta.reasoning_content` 字段，可以在 `.env` 中设置或启动前指定 `THINKING_FORMAT=think_tags`，代理会自动将思考过程包裹在 `<think>...</think>` 中拼入正文，方便用正则提取或折叠显示：

```powershell
# Windows PowerShell 示例
$env:THINKING_FORMAT="think_tags"; npm start
```

---

## 接口说明

- `GET /health`：返回本地认证状态、Token 过期时间戳及可用模型列表。
- `GET /v1/models`：返回标准 OpenAI 模型列表 JSON。
- `POST /v1/chat/completions`：
  - 将 OpenAI `messages`、`tools`、`tool_choice`、`max_tokens`/`max_completion_tokens` 转换为 Interactions API 的无状态 `input` steps（`store: false`）；
  - 上游返回 `401` / `402` / `403` / `429` 时保留原状态码、结构化错误分类与 `Retry-After` 响应头。

---

## 环境变量配置

支持通过项目根目录 `.env` 文件或系统环境变量配置（系统环境变量优先级更高）：

| 变量名 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `GOOGLE_AI_PLAN_CLIENT_ID` | *(必填)* | Google Desktop App OAuth Client ID |
| `GOOGLE_AI_PLAN_CLIENT_SECRET` | *(必填)* | Google Desktop App OAuth Client Secret |
| `HOST` | `127.0.0.1` | 监听地址；酒馆跑在局域网其他机器时可改为本机局域网 IP |
| `PORT` | `8789` | 监听端口 |
| `PROXY_API_KEY` | *(空)* | 可选；设置后客户端需携带匹配的 `Bearer` Token 或 `x-api-key` |
| `THINKING_FORMAT` | `reasoning_content` | 可选 `reasoning_content` 或 `think_tags` |
| `PASS_SAMPLING_PARAMS` | `0` | 设为 `1` 时透传 `temperature` / `top_p`（默认遵循上游不透传） |
| `AUTH_FILE` | `./auth.json` | 自定义本地 OAuth 凭据文件路径 |

---

## 本地测试

```bash
npm test
```

内置测试覆盖 DPoP P-256 密钥与签名验证、OpenAI → Interactions 请求转换、Google 429/403/401 错误分类以及完整的本地 Mock E2E 流式/非流式链路。

---

## 注意事项与免责声明

1. **Refresh Token 有效期**：Google 侧对该 OAuth 流程签发的 Refresh Token 具有 7 天有效期，到期或失效后重新运行 `npm run login` 即可。
2. **黑盒每日配额**：`:createPerUserQuota` 端点无公开的余量查询接口，仅在触发 `429` 时于错误信息及 `Retry-After` 响应头返回重置时间；配额按模型独立计算，单模型撞限后可切换其余模型继续使用。
3. **仅限个人本地自用**：本项目仅供个人在本地合规学习与测试自用。请勿将其部署为公网服务、多人拼车号池或高频并发滥用，以免触发 Google 服务端风控或 Client 封禁。
