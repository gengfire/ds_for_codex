# ds_for_codex

一个轻量级的 Node.js API 代理，将 OpenAI Responses API (`/v1/responses`) 请求透明翻译为 DeepSeek Chat Completions API 格式，同时支持 Chat Completions 直通。

## 功能

- **Responses API 翻译** - 将 `/v1/responses` 请求转换为 DeepSeek `/v1/chat/completions` 调用，并还原 Responses 格式的 SSE 流式响应
- **Chat Completions 直通** - `/v1/chat/completions` 直接转发到 DeepSeek
- **模型名映射** - 自动将主流模型名（GPT-5.5、GPT-5.4、Claude、Gemini 等）映射为 DeepSeek 模型
- **SSE 流式输出** - 完整支持 `stream: true` 的实时事件流，含 `response.created` / `output_text.delta` / `response.completed` 等标准事件
- **工具调用** - 支持 function calling 的请求转换与响应还原
- **CORS 与健康检查** - 内置跨域支持和 `/health` 端点

## 功能限制

> **注意**：本代理目前仅支持**简单会话**和**简单工具调用**（function calling），**不支持 Codex 的完整功能**，包括但不限于：
>
> - 多轮复杂 Agent 编排
> - 文件读写、代码执行等沙箱能力
> - 子 Agent 派生与并行调度
> - 自动化任务、技能（Skills）、插件（Plugins）等高级特性
>
> 当前版本定位为一个轻量的 API 格式转换层，适合用于基础对话和简易工具调用场景。

## 环境要求

- [Node.js](https://nodejs.org/) >= 18

## 快速开始

```bash
# 克隆仓库
git clone https://github.com/gengfire/ds_for_codex.git
cd ds_for_codex

# 启动服务
DEEPSEEK_PORT=3000 node index.js
```

服务启动后监听 `http://localhost:3000`（端口可通过 `DEEPSEEK_PORT` 环境变量修改）。

## Codex 客户端配置

仓库提供了示例配置文件，用于将 Codex 客户端连接到本代理。

### 1. 修改 API Key

编辑 `auth.json`，将 `sk-xxxxxxxx-your-deepseek-api-key` 替换为你自己的 DeepSeek API Key：

```json
{
  "OPENAI_API_KEY": "sk-your-real-deepseek-api-key"
}
```

### 2. 放置配置文件

将 `config.toml` 和修改后的 `auth.json` 复制到 Codex 的配置目录：

| 操作系统 | 目标路径 |
|---|---|
| Windows | `C:\Users\<用户名>\.codex\` |
| macOS / Linux | `~/.codex/` |

示例（Windows PowerShell）：

```powershell
Copy-Item config.toml "$env:USERPROFILE\.codex\"
Copy-Item auth.json "$env:USERPROFILE\.codex\"
```

示例（macOS / Linux）：

```bash
cp config.toml ~/.codex/
cp auth.json ~/.codex/
```

### 3. 启动代理后使用

1. 先启动本代理服务：`node index.js`
2. 再启动 Codex 客户端，它将通过 `http://127.0.0.1:3000` 访问 DeepSeek API

## 环境变量

| 变量 | 默认值 | 说明 |
|---|---|---|
| `DEEPSEEK_PORT` | `3000` | 服务监听端口 |

> **注意**：本代理**不内置** DeepSeek API Key，客户端需在请求头 `Authorization` 中传入，代理透传到上游。

## API 端点

| 端点 | 方法 | 说明 |
|---|---|---|
| `/health` | GET | 健康检查 |
| `/v1/chat/completions` | POST | Chat Completions 直通 DeepSeek |
| `/v1/responses` | POST | Responses API 格式，自动翻译为 Chat Completions |

## 模型映射

以下模型名会自动映射到对应的 DeepSeek 模型：

| 请求模型 | 映射到 |
|---|---|
| `gpt-5.4-nano` | `deepseek-v4-flash` |
| `gpt-5.4-mini` / `gpt-5.4` / `gpt-5.5` | `deepseek-v4-pro` |
| `claude-opus-4.6` / `claude-opus-4.7` | `deepseek-v4-pro` |
| `gemini-3.1-pro` | `deepseek-v4-pro` |

未匹配的模型名将原样传递给 DeepSeek。

## 使用示例

### Chat Completions（直通）

```bash
curl http://localhost:3000/v1/chat/completions -H "Content-Type: application/json" -H "Authorization: Bearer sk-your-deepseek-key" -d '{"model": "deepseek-chat", "messages": [{"role": "user", "content": "Hello!"}], "stream": false}'
```

### Responses API（翻译模式）

```bash
curl http://localhost:3000/v1/responses -H "Content-Type: application/json" -H "Authorization: Bearer sk-your-deepseek-key" -d '{"model": "gpt-5.5", "input": "用一句话介绍人工智能", "stream": false}'
```

## License

MIT
