# codebuddy2api

[简体中文](README.zh-CN.md)

Use your **WorkBuddy / CodeBuddy (Tencent)** subscription with OpenAI Chat Completions, Responses and Anthropic Messages clients. The gateway supports streaming and tool calls, refreshes credentials and routes across domestic and international accounts. Manage it in the browser without a desktop client.

This is the **`local/main`** branch of [LX2000WASD/codebuddy2api](https://github.com/LX2000WASD/codebuddy2api/tree/local/main), not `main`. This personal fork takes selected upstream releases and adds a [local port layer](#local-port-layer). [VERSION](VERSION) identifies the base version; use the commit to identify an exact fork build.

## Quick start

For a **new install**, use Git and Docker Compose 2.24+:

```bash
git clone --branch local/main https://github.com/LX2000WASD/codebuddy2api.git &&
cd codebuddy2api &&
cp .env.example .env
```

Set `CODEBUDDY2API_KEY` in `.env` to a long random secret. It is both the initial `admin` password and an unrestricted inference key. **With no external key and no database keys, Compose allows anonymous inference and access to account-pool billing.** Keep the default loopback binding; [configure HTTPS and access controls](docs/deployment.md#reverse-proxy-and-https) before allowing remote access.

Leave `CODEBUDDY2API_IMAGE` unset to use `ghcr.io/lx2000wasd/codebuddy2api:local`, which includes the WebUI.

```bash
docker compose pull
docker compose up -d --no-build
```

1. Open [http://127.0.0.1:8787/dashboard](http://127.0.0.1:8787/dashboard), sign in as `admin` and change the password. This does **not** rotate the external key.
2. In **Upstream accounts**, sign in through the browser or import an `.info` file. Check [account automation defaults](docs/webui.md#automation).
3. Create a standard key for each client in **API keys** (`/dashboard/keys`). Choose a public model ID in **Model routing** or via `GET /v1/models`.

**Upgrading?** Keep `.env`, stop the gateway and back up the entire `auth/` directory. Both contain secrets. [Upgrade or pin a build](docs/deployment.md#upgrades-and-recreates) · [Run without Docker](docs/deployment.md#local-python-setup)

## Client setup

| Client | Base URL or endpoint |
|---|---|
| OpenAI Chat / Responses | `http://127.0.0.1:8787/v1` |
| Anthropic Messages | `http://127.0.0.1:8787` (the SDK adds `/v1/messages`) |
| MCP (`web_search`, `web_fetch`) | `http://127.0.0.1:8787/v1/mcp` |
| [REST search and fetch](docs/clients.md#web-search-and-fetch) | `POST /v1/search`, `POST /v1/fetch` |
| [Embeddings](docs/clients.md#embeddings) / [reranking](docs/clients.md#reranking) | `POST /v1/embeddings`, `POST /v1/rerank` |
| [Media generation](docs/clients.md#media-generation) (billed in credits) | `POST /v1/images/generations`, `POST /v1/images/edits`, `POST /v1/videos` |

Use the client key, not the WebUI cookie. All regions share these URLs. See [client configuration](docs/clients.md) for Codex CLI, Claude Code / CC Switch and [Responses projection](docs/clients.md#responses-projection), or start with the [Codex configuration example](docs/examples/codex-codebuddy.example.toml).

## Local port layer

- **Routing:** soft 429 cooldowns per account × model, account pauses (`paused`), a credit floor, preference for expiring credits and temporary demotion after repeated transport failures.
- **Account restrictions:** an inference 403 / `11140` persistently disables that account without replaying on another. Automatic probes send real chat requests by default. See [recovery and retry rules](docs/advanced.md#troubleshooting-and-retries) before changing `CODEBUDDY2API_RESTRICTED_PROBE`.
- **Operations:** `/healthz`, `/admin/status`, `/admin/diagnostic`, usage trends, credit expiry and optional webhook, Bark or email alerts. See the [Fusion management API](docs/fusion-api.md) (Chinese).

## Documentation

- [Deployment](docs/deployment.md) — images, source builds, upgrades, reverse proxy and CLI login.
- [WebUI guide](docs/webui.md) — credentials, model routing, logs, settings and [backups](docs/webui.md#data-and-backups).
- [Advanced reference](docs/advanced.md) — configuration, authentication, scheduling, limits and troubleshooting.
- [Development preview](docs/development.md) — try the real gateway and WebUI with simulated accounts and upstream services.

## Credits and license

Based on [maiphucgiang/codebuddy2api](https://github.com/maiphucgiang/codebuddy2api). [linguo2625469/workbuddy2api-panel](https://github.com/linguo2625469/workbuddy2api-panel) (MIT) inspired the account operations and observability features; no Go code was copied. Both projects descend from [Sliverkiss/workbuddy2api](https://github.com/Sliverkiss/workbuddy2api). Thanks to the [LINUX DO](https://linux.do) community for technical discussions.

[MIT License](LICENSE) · Copyright (c) 2026 墨菊

**Disclaimer:** For personal learning only, not for commercial use. Not affiliated with Tencent, WorkBuddy, CodeBuddy, OpenAI or Anthropic. Use only official APIs with accounts you have signed in to and subscriptions you legally own. You are responsible for your accounts, credentials and associated risks.
