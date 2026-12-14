# codebuddy2api

[English](README.md)

用自己的 **WorkBuddy / CodeBuddy（腾讯代码助手）** 订阅接入 OpenAI Chat Completions、Responses 和 Anthropic Messages 客户端。网关支持流式输出与工具调用，在国内站、国际站多账号间自动选路并刷新凭证。用浏览器即可管理，无需桌面端。

这里是 [LX2000WASD/codebuddy2api](https://github.com/LX2000WASD/codebuddy2api/tree/local/main) 的 **`local/main`** 分支，不是 `main`。这个个人分支按发行版选择性合入上游功能，并保留[本地移植层](#本地移植层)。基座版本见 [VERSION](VERSION)，精确区分本分支的构建请看提交号。

## 快速开始

**首次部署**需要 Git 和 Docker Compose 2.24+：

```bash
git clone --branch local/main https://github.com/LX2000WASD/codebuddy2api.git &&
cd codebuddy2api &&
cp .env.example .env
```

把 `.env` 中的 `CODEBUDDY2API_KEY` 设为足够长的随机密钥。它既是 `admin` 的初始密码，也是权限不受限的管理推理密钥。**外部密钥和数据库密钥都不存在时，Compose 会匿名开放推理及账号池额度与用量（billing）。** 保持默认的本机回环绑定，远程访问前先[配置 HTTPS 与访问限制](docs/deployment.zh-CN.md#反向代理与-https)。

不设置 `CODEBUDDY2API_IMAGE` 即使用自带 WebUI 的本分支镜像 `ghcr.io/lx2000wasd/codebuddy2api:local`。

```bash
docker compose pull
docker compose up -d --no-build
```

1. 打开 [http://127.0.0.1:8787/dashboard](http://127.0.0.1:8787/dashboard)，以 `admin` 登录并修改密码。修改密码**不会**轮换外部密钥。
2. 在「上游账号」通过浏览器登录，或导入 `.info` 文件。请留意[账号自动化默认设置](docs/webui.zh-CN.md#自动化)。
3. 在「密钥管理」（`/dashboard/keys`）为每个客户端创建普通密钥。从「模型路由」或 `GET /v1/models` 选择对外模型 ID。

**已有部署？** 保留 `.env`，停机后备份整个 `auth/` 目录。两者都含敏感数据。[升级或固定构建版本](docs/deployment.zh-CN.md#升级与重建) · [不用 Docker 直接运行](docs/deployment.zh-CN.md#本地-python-运行)

## 客户端接入

| 客户端 | Base URL 或端点 |
|---|---|
| OpenAI Chat / Responses | `http://127.0.0.1:8787/v1` |
| Anthropic Messages | `http://127.0.0.1:8787`（SDK 自行追加 `/v1/messages`） |
| MCP（`web_search`、`web_fetch`） | `http://127.0.0.1:8787/v1/mcp` |
| [REST 联网搜索与抓取](docs/clients.zh-CN.md#联网搜索与抓取) | `POST /v1/search`、`POST /v1/fetch` |
| [向量嵌入](docs/clients.zh-CN.md#向量嵌入) / [重排序](docs/clients.zh-CN.md#重排序) | `POST /v1/embeddings`、`POST /v1/rerank` |
| [媒体生成](docs/clients.zh-CN.md#媒体生成)（按积分计费） | `POST /v1/images/generations`、`POST /v1/images/edits`、`POST /v1/videos` |

使用客户端密钥，不要用 WebUI 管理 Cookie。国内站、国际站共用以上地址。Codex CLI、Claude Code / CC Switch 和 [Responses 投影](docs/clients.zh-CN.md#responses-投影)见[客户端配置](docs/clients.zh-CN.md)，也可直接参考 [Codex 配置示例](docs/examples/codex-codebuddy.example.toml)。

## 本地移植层

- **选路：**按账号 × 模型隔离 429 软冷却，支持暂停选号（`paused`）、积分保底、临期积分加权与传输层连败降权。
- **账号停权：**推理遇到 403 / `11140` 时对该账号持久停权，不换号重放。默认开启的受限号探活会发送真实对话请求。调整 `CODEBUDDY2API_RESTRICTED_PROBE` 前请阅读[恢复与重试规则](docs/advanced.zh-CN.md#故障与重试)。
- **运行监控：**提供 `/healthz`、`/admin/status`、`/admin/diagnostic`、用量趋势、积分到期提醒，可选 webhook、Bark 或邮件告警。详见[融合层管理 API](docs/fusion-api.md)。

## 文档

- [部署指南](docs/deployment.zh-CN.md)：镜像、源码构建、升级、反向代理与命令行登录。
- [WebUI 使用指南](docs/webui.zh-CN.md)：凭证、模型路由、日志、设置与[数据备份](docs/webui.zh-CN.md#数据与备份)。
- [进阶参考](docs/advanced.zh-CN.md)：参数、鉴权、调度、请求限制与故障排查。
- [开发预览](docs/development.zh-CN.md)：用模拟账号和模拟上游体验真实网关与 WebUI。

## 致谢与许可

本分支基于 [maiphucgiang/codebuddy2api](https://github.com/maiphucgiang/codebuddy2api)。账号运营与可观测性设计借鉴了 [linguo2625469/workbuddy2api-panel](https://github.com/linguo2625469/workbuddy2api-panel)（MIT），未使用其 Go 代码。两个项目均源自 [Sliverkiss/workbuddy2api](https://github.com/Sliverkiss/workbuddy2api)。感谢 [LINUX DO](https://linux.do) 社区提供技术交流平台。

[MIT 许可证](LICENSE) · Copyright (c) 2026 墨菊

**免责声明：**本项目仅供个人学习使用，不得用于商业用途。与腾讯、WorkBuddy、CodeBuddy、OpenAI、Anthropic 无官方关联。本项目仅调用你已登录账号的官方接口，请仅在合法拥有订阅的前提下使用；账号与凭据的一切使用责任及风险由使用者自行承担。
