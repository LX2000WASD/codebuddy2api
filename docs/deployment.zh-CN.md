# 部署指南

[首页](../README.zh-CN.md) · [English](deployment.md)

请使用本仓库的 **`local/main`** 分支，不是 `main`。首次获取代码见[快速开始](../README.zh-CN.md#快速开始)，已有部署见[升级与重建](#升级与重建)。以下命令均在仓库根目录执行。[WebUI](webui.zh-CN.md) 默认地址为 `http://127.0.0.1:8787/dashboard`。

## 配置与数据

首次使用 Compose 时，复制 [`.env.example`](../.env.example) 为 `.env`，启动前将 `CODEBUDDY2API_KEY` 设为足够长的随机密钥。它是外部管理推理密钥，也是 `admin` 的初始密码。首次登录后请修改密码，密钥仍可用于推理。**升级时不要覆盖已有 `.env`。**

| 配置 | 作用 |
|------|------|
| `CODEBUDDY2API_IMAGE` | Compose 镜像；默认为 `ghcr.io/lx2000wasd/codebuddy2api:local` |
| `CODEBUDDY2API_BIND` / `CODEBUDDY2API_PORT` | 本地监听与 Compose 宿主机映射；默认 `127.0.0.1:8787` |
| `CODEBUDDY2API_AUTH_PATH` | Compose 宿主机数据目录；默认 `./auth`，挂载到容器 `/data/auth` |
| `TZ` | 容器时区；每日任务按它跨天，未设置时保持 UTC |
| `CODEBUDDY2API_ENV_FILE` | 可选的 Compose 覆盖项，指定 env 文件路径；默认 `.env` |
| `CODEBUDDY2API_ALLOW_OPEN_NOAUTH` | 镜像与 Compose 的兼容选项，在其中固定为 `true`。仅当没有任何外部或数据库密钥时，无论是否携带占位 token，都会匿名开放推理**及账号池 billing**；存在任意密钥记录即失效 |
| `CODEBUDDY2API_TRUSTED_PROXIES` | 可信代理 IP/CIDR（逗号分隔）；直连地址命中时审计改记 `X-Forwarded-For`/`X-Real-IP` 里的真实客户端地址，而不是代理地址 |
| `CODEBUDDY_AUTH_DIR` | 本地 Python 数据目录；默认仓库内 `auth/`。Compose 在容器内固定为 `/data/auth` |
| `CODEBUDDY_IMPORT_DIR` | 可选导入目录；默认数据目录下的 `imports/`。Compose 中请使用容器路径 |

Compose 会把环境文件中的值传入容器。希望在 WebUI 编辑的运行参数请注释掉整行；已有覆盖项见[配置迁移](#配置迁移)。Compose 解析镜像、宿主机端口、绑定地址和数据路径时，shell 变量优先。`CODEBUDDY2API_ENV_FILE` 指定传入容器的环境文件；如需从其他文件读取 Compose 变量，请用 Compose 的 `--env-file`。

容器内监听 `0.0.0.0:8787`，只改宿主机映射，不改容器启动命令。配置好 [HTTPS 与访问限制](#反向代理与-https) 前保持回环绑定。数据目录需整体挂载在可写本地存储，不要在多个实例间共享。

## Docker Compose

### 使用已发布镜像

[docker-compose.yml](../docker-compose.yml) 使用可选的 `env_file`，需要 Docker Compose 2.24+。启动前选择镜像：

- **跟随本分支：**不设置 `CODEBUDDY2API_IMAGE`。`:local` 跟随本分支[最近一次发布的构建](../.github/workflows/build-local-image.yml)，不一定对应分支的最新提交。
- **固定一次构建：**在 `.env` 设置 `CODEBUDDY2API_IMAGE=ghcr.io/lx2000wasd/codebuddy2api:local-<sha>`，将 `<sha>` 换成已发布的 [GHCR 标签](https://github.com/LX2000WASD/codebuddy2api/pkgs/container/codebuddy2api)中的完整 40 位提交号。需要不可变引用时，用镜像摘要（`@sha256:…`）代替标签。
- **上游镜像**（`ghcr.io/maiphucgiang/codebuddy2api`）不含本地移植层。shell 或 `.env` 里的旧镜像设置仍会覆盖本分支的默认值。

先用 `docker compose config --images` 查看实际选中的镜像，确认后运行：

```bash
docker compose pull
docker compose up -d --no-build
```

如果发布的镜像不支持你的平台，请从源码构建。

### 构建当前源码

在 `.env` 设置 `CODEBUDDY2API_IMAGE=codebuddy2api:dev`，避免本地构建覆盖发布镜像的标签。[Dockerfile](../Dockerfile) 会构建 WebUI 并安装 Python 依赖，需要联网，但宿主机无需安装 Node.js 或 Python。

```bash
docker compose build
docker compose up -d --no-build --pull never
```

### 升级与重建

1. 记下当前镜像摘要或源码提交号。先停止旧实例（Compose 用 `docker compose stop`），再妥善备份 `.env` 和**宿主机上的整个数据目录**，包括凭证、媒体和 SQLite 的 WAL/SHM 文件。[WebUI 配置备份](webui.zh-CN.md#数据与备份)仅包含控制库。
2. 如需更新源码或 Compose 文件，请确保工作区干净且 `origin` 指向 `LX2000WASD/codebuddy2api`。以下命令也适用于从旧 `main` 切到本分支：

   ```bash
   git fetch origin && git switch local/main && git merge --ff-only origin/local/main
   ```

3. 保留原数据路径。用[已发布镜像](#使用已发布镜像)时，按需更换固定标签，重新拉取并创建容器；用[源码构建](#构建当前源码)时，重新构建并创建容器；[本地 Python 运行](#本地-python-运行)则同步依赖、重新构建 WebUI 并重启。
4. [验证服务](#验证)并检查账号和模型是否可用。降级前请先阅读[升级与数据迁移](#升级与数据迁移)。

更新 Git 工作区不会更新正在运行的镜像。修改 `.env` 后请重新执行对应的 `docker compose up` 命令；`docker compose restart` 不会应用新的环境变量。

[WebUI「版本更新」](webui.zh-CN.md#版本更新)列出的是本仓库的 GitHub Releases，不是分支提交或 GHCR 标签。只有提供兼容发布包与校验文件的版本才能安装。原地更新不移动 Git HEAD，容器重建后也会丢失。要跟随 `local/main`，请按上述部署方式升级。

## 反向代理与 HTTPS

默认的回环映射是唯一无需额外工作的安全暴露方式。将网关放到域名反代之后时：

- 在反代终止 TLS，并转发原始 Host 与协议（nginx 配置 `proxy_set_header Host $host` 与 `X-Forwarded-Proto $scheme`）。
- WebUI 会比较浏览器 `Origin` 与网关实际看到的地址。反代改写转发的 Host/协议时（例如域名 HTTPS 访问而容器内看到 HTTP），登录会报 Origin 校验失败。此时把对外地址加入「系统设置 → 管理页额外信任来源」，或设置 `CODEBUDDY2API_ADMIN_ORIGINS` / `--admin-allowed-origins`，而不是关闭 CSRF 保护；见[管理 Origin 校验](advanced.zh-CN.md#管理-origin--csrf-开关)。
- 非回环暴露前配置外部密钥或先创建数据库密钥。匿名模式还会开放账号池 billing，公网部署不得使用。

## 本地 Python 运行

需要 Python 3.12+ 与 uv。仅在发行包未自带界面时才需构建：Node.js 24 与 `web/package.json` 中 `vite-plus` 锁定的 vp CLI。

```bash
uv sync --locked --no-build --python 3.12
(cd web && vp install --frozen-lockfile && vp build)
uv run --locked --no-build converter.py --host 127.0.0.1 --port 8787
```

`uv.lock` 过期时 `--locked` 会直接失败而不是重新解析，因此源码启动不会升级依赖。当前工作目录的 `.env` 会被自动读取，`uv run` 无需 `--env-file`。发行包已包含 WebUI，可跳过界面构建。

本地启动无需 `.env`。通过 CLI、环境变量或 `.env` 设置 `CODEBUDDY2API_KEY` 时，使用账号 `admin` 和该值登录；它仍是外部管理推理密钥，直到移除。没有外部密钥时，启动会把 `admin` 和随机初始密码写到控制终端；没有 TTY 时写到 stdout，Docker 中可用 `docker compose logs codebuddy2api` 查看。不会自动创建推理密钥，请登录后在「密钥管理」创建。

旧版保存的默认 key 会在首次启动时迁移为初始管理密码和数据库管理密钥；数据库密钥不会提升为 `CODEBUDDY2API_KEY`。修改管理密码后，后续登录不再跟随外部密钥变化，并撤销已有会话。密码只保存 scrypt 哈希。

密码先输出再提交账户；输出失败会停止启动且不写账户，提交失败则下次启动重试初始化。终端或容器日志的保留不受网关控制，首次登录后请尽快修改初始密码。

没有 uv 时，用虚拟环境安装同一份带哈希的依赖：

```bash
python3 -m venv .venv
. .venv/bin/activate          # Windows：.venv\Scripts\activate
python3 -m pip install --require-hashes --only-binary=:all: -r requirements.txt
python3 converter.py --host 127.0.0.1 --port 8787
```

两种启动方式都会读取当前工作目录的 `.env`（若存在），不搜索父目录。优先级：显式 CLI > 进程环境变量 > `.env` > SQLite 保存值 > 默认值。数据库密钥不会提升为外部密钥；空白外部值按未设置处理。修改监听需重启，`CODEBUDDY2API_IMAGE/AUTH_PATH` 只作用于 Compose。

### 管理密码恢复

使用与网关相同的数据目录执行交互式恢复命令：

```bash
uv run --locked --no-build converter.py admin reset-password
uv run --locked --no-build converter.py admin reset-password --username admin
```

命令在 TTY 中要求输入两次密码，不接受密码参数。服务运行时也可执行；下一次管理请求即使用新的账户 epoch，并撤销所有已有会话。Docker 中执行 `docker compose exec codebuddy2api python3 converter.py admin reset-password`。

### 配置迁移

`.env` 中的值仍然优先，因此任何写在里面的运行参数都会占住 WebUI 的对应项。要统一到配置库，先停止服务，再执行离线命令；命令不会改动 `.env` 本身：

```bash
python3 converter.py config migrate            # 当前目录 .env -> ./auth/control.sqlite3
python3 converter.py config migrate --env-file /srv/app/.env --data-dir /srv/app/auth
python3 converter.py config status --db /srv/app/auth/control.sqlite3   # 只读
```

两条命令都先解析环境文件，再采用其中声明的数据目录（`CODEBUDDY_AUTH_DIR`）；`--data-dir`/`--db` 可覆盖目标。`migrate` 会校验控制库，并在检测到运行中实例的租约或写锁时拒绝写入；`--force` 只跳过租约提示。部署类键（密钥、监听地址、数据路径）不会迁移。v2 控制库需先启动一次新版服务完成 v3 升级，再停机迁移。

Compose 通过环境变量传递配置，不挂载 `.env` 文件：

```bash
docker compose stop
docker compose run --rm --no-deps -e CODEBUDDY_AUTH_DIR=/data/auth \
  codebuddy2api python3 converter.py config migrate --no-env --data-dir /data/auth
```

成功时值写入与“关闭 Dashboard 提醒”在同一次 revision 内提交；按提示删除 `.env` 中对应行后，这些项改由配置库提供、可在 WebUI 修改。旧版本启动的实例不写租约，升级后首次迁移前请自行确认服务已停止。`config status` 不写库。`--lang zh|en|auto` 决定 CLI 输出语言，并在 `serve`、`login`、`config migrate` 时把界面语言一并保存；见[配置与 CLI](advanced.zh-CN.md#配置与-cli)。

> 一个数据目录只能运行一个网关。`serve` 在打开数据库、启动后台任务前独占 `.service.lock`，即使监听其他端口，第二个进程也会退出。进程退出或崩溃后系统自动释放锁；锁文件留在目录内属正常现象，不要删除。升级前先停旧实例。离线迁移也遵守此锁，`--force` 只能跳过心跳提示。

### 升级与数据迁移

按[升级步骤](#升级与重建)操作后，首次启动将旧 JSON 会话、冷却、积分/领取、目录和用量状态一次性导入 `control.sqlite3`；原文件保留作备份，不再参与读写。关键数据损坏或迁移失败会阻止启动，请修复或恢复备份，不要删除账本绕过检查。

SQLite 状态读取或校验失败会阻止启动，不删除会话、不回退为空状态；修复控制库后再启动。仅可重建缓存的写入失败允许保留当前内存数据并告警。

所有运行日志使用 `logs.sqlite3`；旧 `--log` / `CODEBUDDY2API_LOG` 仅提示弃用，不再输出文本文件。初始密码只进入终端或启动输出，审计只保存密钥 ID 而非明文。限制数据目录访问权限；Windows 应使用当前用户的私有目录。

启动会把控制库 schema v2 升级为 v3，并迁移旧默认 key。[降级](advanced.zh-CN.md#降级与回滚)时选择之前的构建，启动前确认数据库兼容性。旧版本不能读取当前结构时，须停机恢复与其匹配的升级前备份。不要用过期数据覆盖新的领取、派遣或会话撤销记录。

## 依赖锁定

`pyproject.toml` 声明直接依赖；`uv.lock` 锁定全部解析版本。带哈希的 `requirements.txt` 是供 pip、Docker 与 CI 使用的生成文件：

```bash
uv lock
uv export --locked --no-dev --no-emit-project --format requirements-txt --output-file requirements.txt
python scripts/check_version.py
```

仅在维护依赖或发行元数据时执行以上命令，日常启动无需执行。核对两个生成文件，保持 `pyproject.toml` 与 [VERSION](../VERSION) 一致，并用 `scripts/check_version.py` 检查元数据；发行标签格式须为 `v<VERSION>`。保留 pip 和 Docker 的哈希校验与二进制 wheel 要求。

Docker 构建所用的前端、Node 与 Python 镜像均按多平台摘要锁定。刷新它们时保留 `linux/amd64` 与 `linux/arm64` 支持并验证构建。锁定只能防止漂移，不能免疫未来漏洞；安全更新仍需评审后刷新。

## 命令行登录

WebUI 不可用时不启动服务也能完成浏览器登录：

```bash
uv run --locked --no-build converter.py login
uv run --locked --no-build converter.py login --site intl --no-browser
uv run --locked --no-build converter.py login --site intl-codebuddy --no-browser
```

第一条使用国内站。`--site intl` 选择国际 WorkBuddy（`www.workbuddy.ai`）；`--site intl-codebuddy` 选择国际 CodeBuddy（`www.codebuddy.ai`）。`--no-browser` 打印授权链接，可在其他设备打开。即使浏览器显示成功，也要等终端确认凭证已保存。链接 10 分钟过期；按 `Ctrl+C` 取消。

Docker 中使用 `docker compose exec codebuddy2api python3 converter.py login --no-browser`；按所选国际产品追加 `--site intl` 或 `--site intl-codebuddy`。镜像版本需包含对应登录选项。

登录与服务必须使用同一个 `CODEBUDDY_AUTH_DIR`。默认目录扫描会自动加载新账号；重复登录会更新同一身份。以 `--auth-file` 启动的服务只使用指定文件。

在默认本地模式且未设置 `CODEBUDDY_AUTH_DIR` 时，启动会从已登录的桌面客户端导入缺失凭证。也可以直接向管理目录放入 `.info` 文件。桌面端与网关各自的独立刷新可能互相挤掉 token；建议使用独立的浏览器登录。

## 不使用 Compose

准备 `.env` 后，构建并运行本地源码镜像：

```bash
docker build -t codebuddy2api:local .
docker run -d --name codebuddy2api -p 127.0.0.1:8787:8787 \
  --env-file .env -v "$PWD/auth:/data/auth" \
  -e CODEBUDDY_AUTH_DIR=/data/auth codebuddy2api:local
```

该命令显式使用默认端口与目录，不依赖 Compose 的端口映射。在 WebUI 添加账号，或运行 `docker exec -it codebuddy2api python3 converter.py login --no-browser`。

## 验证

- `curl http://127.0.0.1:8787/health` 应返回 `{"status":"ok"}`，只说明进程能响应。
- `curl -i http://127.0.0.1:8787/healthz` 无需鉴权即可检查账号池。默认响应头含 `X-Service: codebuddy2api`。至少有一个就绪账号时返回 HTTP 200；尚未添加账号时返回 HTTP 503 属于正常现象。
- 使用[客户端密钥](clients.zh-CN.md#通用设置)请求 `GET /v1/models` 查看实际可用的模型。错误与重试边界见[故障与重试](advanced.zh-CN.md#故障与重试)。
