# 开发预览

[首页](../README.zh-CN.md) · [English](development.md)

预览服务用真实网关对接模拟的 CodeBuddy / WorkBuddy 上游，无需真实账号和凭证，适合开发界面、调试客户端和做演示。

## 启动

在 [`local/main` 工作区](../README.zh-CN.md#快速开始)根目录使用 Python 3.12+ 和 uv 启动，无需 `.env` 或生产数据。

```bash
uv run --locked --no-build python -B -m preview
```

| 参数 | 默认值 | 作用 |
|------|--------|------|
| `--host` / `--port` | `127.0.0.1` / `8790` | 监听地址 |
| `--api-key` | `preview` | 外部管理推理密钥及初始 WebUI 密码 |
| `--data-dir` | 每次新建临时目录 | 跨重启保留预览数据；目录必须为空或由预览服务创建 |
| `--public` | 关闭 | 拒绝不适合共享演示的操作，见[公开部署](#公开部署) |
| `--reset-hours` | `0`（不重置） | 运行指定小时后退出，由进程管理器用全新数据重启 |
| 其他参数 | — | 原样传给网关，例如 `--admin-allowed-origins` |

如果已[构建](deployment.zh-CN.md#本地-python-运行) `web/dist`，直接打开 `http://127.0.0.1:8790/dashboard`。首次获取源码或需要热更新时，保持预览服务运行，另开终端使用 Node.js 24 和 [web/package.json](../web/package.json) 中 `vite-plus` 锁定的 `vp` CLI：

```bash
cd web
vp install --frozen-lockfile
CODEBUDDY_WEBUI_PROXY=http://127.0.0.1:8790 vp dev   # http://127.0.0.1:5174
```

使用账号 `admin` 和密码 `preview`（或 `--api-key` 的设置值）登录。开发服务器只代理 `/admin`。API 客户端应直连 `8790` 端口，使用相同的值作为外部管理推理密钥。预览还预置了展示过期、IP 和模型限制的普通密钥。

离线测量路由性能时，在仓库根目录运行 `uv run --locked --no-build python -B scripts/bench_routing.py --accounts 10 --repeat 1`，无需启动预览服务。修改依赖见[依赖锁定](deployment.zh-CN.md#依赖锁定)。

## 模拟范围

网关之下全部是模拟的，网关本身全部是真实代码：请求、故障转移、冷却、计费、审计记录和后台自动化都与正式运行一致。

| 方面 | 表现 |
|------|------|
| 账号 | 8 个合成账号：国内与国际、CodeBuddy 与 WorkBuddy、不限额与按额度计的企业租户，以及一个刷新令牌已失效的掉线账号 |
| 历史 | 一个月的请求记录，概览、日志和统计打开即有数据 |
| 余额 | 不同到期时间的积分包；请求会消耗，签到、旅行、任务和体验积分会增加 |
| 模型 | 按区域区分的模型目录，包含倍率、能力和上限 |
| 媒体 | 预置图片和视频，支持模拟生成；公开 WebUI 的媒体与模型修改仅保留在浏览器，刷新复位 |
| 推理 | Chat Completions、Responses 和 Anthropic Messages 都会流式返回引用你消息的模拟回复，支持推理的模型带推理内容 |
| 自动化 | 签到、Buddy 旅行（一趟 3 分钟）、成长任务、体验积分和国际站活跃打卡 |
| 登录 | 添加账号会在 4 秒后自动登录一个新的合成账号；界面上显示的官方登录链接无需打开 |
| 搜索、抓取与 MCP | `/v1/search`、`/v1/fetch` 及 MCP 的 `web_search`／`web_fetch` 工具返回 `example.com` 上的模拟结果 |
| 更新 | 发布列表只有当前版本，镜像测速下载的是模拟发布包，安装已停用 |

上游状态保存在内存里，每次启动都会重置；网关自己的数据保存在数据目录中。

### 消息指令

在最后一条用户消息里任意位置写入指令，可以控制模拟模型的行为：

| 指令 | 效果 |
|------|------|
| `[preview:tool]` / `[preview:tool=Name]` | 用占位参数调用第一个或指定名称的工具。没有这条指令时绝不调用工具，因为客户端可能会执行收到的任何工具调用 |
| `[preview:429]` | 返回带额度恢复时间的 429，触发冷却和故障转移 |
| `[preview:500]` | 返回上游服务错误 |
| `[preview:slow]` | 慢速流式输出，便于观察实时流 |
| `[preview:long]` | 追加一段很长的编号列表 |

## 公开部署

`--public` 让预览服务可以公开分享。直接删除媒体、刷新视频任务、修改模型规则或设置的写请求会被拒绝，凭证导入导出、日志清理、归档和更新也仍受限制。WebUI 中的媒体删除、视频任务刷新、媒体设置、模型规则和模型开关则在当前标签页的内存中完成：浏览器能看到完整操作结果，服务器保持初始状态，刷新页面即恢复。`--reset-hours` 会在指定时间后退出，由进程管理器用全新数据重新启动。预览服务不认识的参数会原样传给网关，例如反向代理需要的受信任管理来源。

使用本分支自带网关与 WebUI 的镜像，只读挂载对应工作区的 `preview/` 目录。将以下示例另存为仓库根目录下的 `compose.preview.yml`，与生产 Compose 文件分开。要复现同一套演示，请将[镜像固定](deployment.zh-CN.md#使用已发布镜像)到与工作区相同的提交。

```yaml
services:
  preview:
    image: ghcr.io/lx2000wasd/codebuddy2api:local
    restart: unless-stopped
    command: ["python3", "-B", "-m", "preview", "--public", "--reset-hours", "6", "--host", "0.0.0.0",
              "--port", "8790", "--admin-allowed-origins", "https://preview.example.com"]
    working_dir: /app
    volumes:
      - ./preview:/app/preview:ro
    ports:
      - "127.0.0.1:8790:8790"
    user: "65534:65534"
    read_only: true
    tmpfs:
      - /tmp:size=256m
```

将 `https://preview.example.com` 换成 TLS 反向代理的公网来源，以通过 WebUI 登录的 Origin 校验。使用 `docker compose -p codebuddy2api-preview -f compose.preview.yml up -d` 启动独立的 Compose 项目，反代指向 `127.0.0.1:8790`。演示账号 `admin`、密码 `preview` 和推理密钥 `preview` 均公开，请勿提交真实凭证或私密内容。

## 隔离

- 预览服务从不读取仓库的 `.env` 或 `auth/`：它会清除环境中所有 `CODEBUDDY*` 变量，只在自己的数据目录中运行，并拒绝使用 `auth/`。
- 所有 httpx 请求都由模拟上游应答；其他对外连接和域名解析一律拒绝，绕过 httpx 的活跃打卡通道也被替换。未模拟的接口返回 501，并在日志中记录一次 `[preview] 未模拟的上游接口`。
- 一键更新已停用，工作区文件不会被替换。
