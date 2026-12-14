# Development preview

[Home](../README.md) · [简体中文](development.zh-CN.md)

The preview runs the real gateway against a simulated CodeBuddy / WorkBuddy upstream. Use it for interface work, client debugging and demos without real accounts or credentials.

## Start

From the root of a [`local/main` checkout](../README.md#quick-start), use Python 3.12+ and uv. No `.env` or production data is needed.

```bash
uv run --locked --no-build python -B -m preview
```

| Option | Default | Purpose |
|--------|---------|---------|
| `--host` / `--port` | `127.0.0.1` / `8790` | Listener |
| `--api-key` | `preview` | External admin inference key and initial WebUI password |
| `--data-dir` | new temporary directory | Keep the preview data across restarts; the directory must be empty or created by the preview |
| `--public` | off | Refuse actions unsafe on a shared demo; see [Public deployment](#public-deployment) |
| `--reset-hours` | `0` (never) | Exit after this many hours so a supervisor restarts with fresh data |
| other options | — | Passed to the gateway unchanged, such as `--admin-allowed-origins` |

If `web/dist` is [built](deployment.md#local-python-setup), open `http://127.0.0.1:8790/dashboard`. For a fresh checkout or hot reload, keep the preview running and use Node.js 24 and the `vp` CLI pinned by `vite-plus` in [web/package.json](../web/package.json) in a second terminal:

```bash
cd web
vp install --frozen-lockfile
CODEBUDDY_WEBUI_PROXY=http://127.0.0.1:8790 vp dev   # http://127.0.0.1:5174
```

Sign in as `admin` with password `preview` (or your `--api-key` value). The dev server proxies `/admin` only. Point API clients directly at port `8790` and use the same value as the external admin inference key. The preview also seeds standard keys demonstrating expiry, IP and model restrictions.

For offline routing measurements, run `uv run --locked --no-build python -B scripts/bench_routing.py --accounts 10 --repeat 1` from the repository root; the preview server is not required. For dependency changes, see [dependency locks](deployment.md#dependency-locks).

## What is simulated

Everything below the gateway is simulated; everything in it is the real code. Requests, failover, cooldowns, billing, audit records and background automation run as they do in production.

| Area | Behaviour |
|------|-----------|
| Accounts | Eight synthetic accounts: domestic and international, CodeBuddy and WorkBuddy, an unlimited and a metered enterprise tenant, and one signed-out account whose refresh token was revoked |
| History | A month of request records, so the overview, logs and statistics open populated |
| Balances | Credit packages with different expiries; requests consume them, check-ins, trips, tasks and trial credits add to them |
| Models | Per-region catalogs with rates, capabilities and limits |
| Inference | Chat Completions, Responses and Anthropic Messages stream a simulated reply that quotes your message, with reasoning where the model supports it |
| Media | Seeded images and videos plus simulated generation; public WebUI media and model mutations are browser-local and reset on reload |
| Automation | Check-in, Buddy travel (a trip takes three minutes), growth tasks, trial credits and the international active check-in |
| Sign-in | Adding an account signs in a new synthetic account by itself after four seconds; the official login link it shows never needs to be opened |
| Search, fetch and MCP | `/v1/search`, `/v1/fetch` and the MCP `web_search` / `web_fetch` tools return simulated results on `example.com` |
| Updates | The release list holds only the current version, the mirror speed test downloads a simulated archive, and installing is disabled |

Upstream state lives in memory and starts over on every launch, while the gateway's own data stays in the data directory.

### Message directives

Put a directive anywhere in the last user message to steer the simulated model:

| Directive | Effect |
|-----------|--------|
| `[preview:tool]` / `[preview:tool=Name]` | Call the first or the named tool with placeholder arguments. Tools are never called without it, because a client may run whatever it is told to |
| `[preview:429]` | Answer 429 with a quota reset time, triggering cooldown and failover |
| `[preview:500]` | Answer an upstream server error |
| `[preview:slow]` | Stream slowly, to watch realtime streaming |
| `[preview:long]` | Append a long numbered list |

## Public deployment

`--public` makes the preview safe to share. Direct management writes for media deletion and task refresh, model rules and settings are refused alongside credential transfers, log clearing, archiving and updates. In the WebUI, media deletion and task refresh, media settings, model rules and model guards run in a per-tab in-memory overlay: the browser shows the completed operation, the server keeps its initial state, and a page reload restores that state. `--reset-hours` exits after the given time so the process manager starts over with fresh data. Options the preview does not know pass through to the gateway, such as the trusted management origin a reverse proxy needs.

Use the fork's gateway and WebUI image with the matching checkout's `preview/` directory mounted read-only. Save the example as `compose.preview.yml` in the repository root, separate from the production Compose file. For a reproducible demo, [pin the image](deployment.md#use-published-images) to the same commit as the checkout.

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

Replace `https://preview.example.com` with the public origin of your TLS reverse proxy so WebUI sign-in passes the Origin check. Start a separate Compose project with `docker compose -p codebuddy2api-preview -f compose.preview.yml up -d` and proxy to `127.0.0.1:8790`. The demo login `admin` / `preview` and inference key `preview` are public. Never submit real credentials or private content.

## Isolation

- The preview never reads the repository's `.env` or `auth/`: it removes every `CODEBUDDY*` variable from its environment, works from its own data directory and refuses to use `auth/`.
- Every httpx request is answered by the simulation. Other outbound sockets and DNS lookups are refused, and the active check-in channel, which bypasses httpx, is replaced. Endpoints that are not simulated answer 501 and are logged once as `[preview] 未模拟的上游接口`.
- One-click updates are disabled, so the working tree is never replaced.
