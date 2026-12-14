# Deployment

[Home](../README.md) · [简体中文](deployment.zh-CN.md)

Use this fork's **`local/main`** branch, not `main`. Follow the [quick start](../README.md#quick-start) for a new checkout or [upgrade an existing install](#upgrades-and-recreates). Run commands from the repository root. The [WebUI](webui.md) is at `http://127.0.0.1:8787/dashboard` by default.

## Configuration and data

For a new Compose deployment, copy [`.env.example`](../.env.example) to `.env` and set `CODEBUDDY2API_KEY` to a long random secret before starting. This is the external admin inference key and the initial `admin` password. Change the password after signing in; the key remains valid for inference. **Never overwrite an existing `.env` during upgrades.**

| Setting | Purpose |
|---------|---------|
| `CODEBUDDY2API_IMAGE` | Compose image; defaults to `ghcr.io/lx2000wasd/codebuddy2api:local` |
| `CODEBUDDY2API_BIND` / `CODEBUDDY2API_PORT` | Native listener and Compose host mapping; default `127.0.0.1:8787` |
| `CODEBUDDY2API_AUTH_PATH` | Compose host data directory; defaults to `./auth`, mounted at `/data/auth` |
| `TZ` | Container time zone; daily guards follow it, and an unset value keeps UTC |
| `CODEBUDDY2API_ENV_FILE` | Optional Compose override for the env file path; defaults to `.env` |
| `CODEBUDDY2API_ALLOW_OPEN_NOAUTH` | Image/Compose compatibility opt-in, fixed `true` there. Only with no external or database keys does it anonymously expose inference **and account-pool billing**, with or without a placeholder token; any key row disables it |
| `CODEBUDDY2API_TRUSTED_PROXIES` | Trusted proxy IPs/CIDRs (comma separated); when the direct peer matches, the audit log records the client from `X-Forwarded-For`/`X-Real-IP` instead of the proxy address |
| `CODEBUDDY_AUTH_DIR` | Local Python data directory; defaults to the repository's `auth/`. Compose sets it to `/data/auth` inside the container |
| `CODEBUDDY_IMPORT_DIR` | Optional import directory; defaults to `imports/` under the data directory. Use container paths with Compose |

Compose passes the env file's values into the container. Omit runtime settings you want to edit in the WebUI; see [configuration migration](#configuration-migration) for existing overrides. Shell variables take precedence for Compose interpolation (image, host port, bind address and data path). `CODEBUDDY2API_ENV_FILE` selects the container's env file; use Compose's `--env-file` for interpolation from a different file.

The container listens on `0.0.0.0:8787`; change the host mapping, not the container command. Keep it on loopback until [HTTPS and access controls](#reverse-proxy-and-https) are ready. Mount the whole data directory on writable local storage. Never share it between instances.

## Docker Compose

### Use published images

Use Docker Compose 2.24+ for the optional `env_file` in [docker-compose.yml](../docker-compose.yml). Choose an image before starting:

- **Follow the fork:** leave `CODEBUDDY2API_IMAGE` unset. `:local` tracks the latest published [fork build](../.github/workflows/build-local-image.yml), not necessarily the branch tip.
- **Pin a build:** set `CODEBUDDY2API_IMAGE=ghcr.io/lx2000wasd/codebuddy2api:local-<sha>` in `.env`. Replace `<sha>` with the full 40-character commit from a published [GHCR tag](https://github.com/LX2000WASD/codebuddy2api/pkgs/container/codebuddy2api). For an immutable reference use the image digest (`@sha256:…`) instead of a tag.
- **Upstream images** (`ghcr.io/maiphucgiang/codebuddy2api`) do not include the local port layer. An old image override in your shell or `.env` still wins over this fork's default.

Check the resolved image with `docker compose config --images`. If it is correct, run:

```bash
docker compose pull
docker compose up -d --no-build
```

If the published image does not support your platform, build from source.

### Build current source

Set `CODEBUDDY2API_IMAGE=codebuddy2api:dev` in `.env` to keep the local build separate from published tags. The [Dockerfile](../Dockerfile) builds the WebUI and installs Python dependencies; it needs network access but neither Node.js nor Python on the host.

```bash
docker compose build
docker compose up -d --no-build --pull never
```

### Upgrades and recreates

1. Record the current image digest or source commit. Stop the old instance (`docker compose stop` for Compose). Securely back up `.env` and the **entire host data directory**, including credentials, media and SQLite WAL/SHM files. A [WebUI configuration backup](webui.md#data-and-backups) covers only the control database.
2. If updating source or Compose files, use a clean checkout with `origin` pointing to `LX2000WASD/codebuddy2api`. This also switches an older `main` checkout to the fork branch:

   ```bash
   git fetch origin && git switch local/main && git merge --ff-only origin/local/main
   ```

3. Keep the same data path. For a [published image](#use-published-images), change the pin if needed, then pull and recreate. For a [source build](#build-current-source), rebuild and recreate instead. For [local Python](#local-python-setup), sync dependencies, rebuild the WebUI and restart.
4. [Verify the service](#verification) and check account and model availability. Before downgrading, read [upgrade and state migration](#upgrade-and-state-migration).

`git` does not update a running image. After editing `.env`, run the matching `docker compose up` command again; `docker compose restart` does not apply changed environment values.

The [WebUI Updates page](webui.md#updates) lists GitHub Releases for this fork, not branch commits or GHCR tags. It can install only a release with a compatible archive and checksums. In-place updates do not advance Git HEAD and are lost when a container is recreated. Use the deployment method above to track `local/main`.

## Reverse proxy and HTTPS

The default loopback mapping is the only safe exposure without extra work. When you put the gateway behind a reverse proxy on a domain:

- Terminate TLS at the proxy and forward the original Host and scheme (`proxy_set_header Host $host` and `X-Forwarded-Proto $scheme` in nginx).
- The WebUI compares the browser's `Origin` with the address the gateway actually sees. If the proxy rewrites the forwarded Host/scheme — for example HTTPS on the domain while the container sees HTTP — sign-in fails the Origin check. Trust your public address in **Settings → Extra trusted management origins（管理页额外信任来源）** or with `CODEBUDDY2API_ADMIN_ORIGINS` / `--admin-allowed-origins` instead of disabling CSRF protection; see [Management Origin checks](advanced.md#management-origin--csrf-switch).
- Configure an external key or create a database key before non-loopback exposure. Anonymous mode also exposes account-pool billing; never use it for public deployments.

## Local Python setup

Requires Python 3.12+ and uv. Build the interface only when the distribution does not include it, using Node.js 24 and the vp CLI pinned by `vite-plus` in `web/package.json`.

```bash
uv sync --locked --no-build --python 3.12
(cd web && vp install --frozen-lockfile && vp build)
uv run --locked --no-build converter.py --host 127.0.0.1 --port 8787
```

`--locked` stops instead of re-resolving when `uv.lock` is stale, so a source launch never upgrades packages. `.env` in the working directory is read automatically, so `uv run` needs no `--env-file`. Distribution archives already contain the WebUI; skip the frontend build there.

Local startup does not require `.env`. With `CODEBUDDY2API_KEY` from CLI, environment or `.env`, sign in as `admin` with that value; it remains the external admin inference key until removed. Without an external key, startup prints `admin` and a random initial password to the controlling terminal, or to stdout when no TTY is available. In Docker, use `docker compose logs codebuddy2api`. No inference key is created automatically: sign in and create one in **Keys**.

A legacy saved default key is migrated once to the initial admin password and a database admin key; database keys never become `CODEBUDDY2API_KEY`. Changing the account password decouples later logins from external-key changes and revokes existing sessions. Passwords are stored only as scrypt hashes.

Password output precedes the account commit. An output failure stops startup without writing the account; a commit failure retries initialization on the next start. Terminal or container-log retention remains outside the gateway's control, so change the initial password after first login.

Without uv, keep the same hash-locked set in a virtual environment:

```bash
python3 -m venv .venv
. .venv/bin/activate          # Windows: .venv\Scripts\activate
python3 -m pip install --require-hashes --only-binary=:all: -r requirements.txt
python3 converter.py --host 127.0.0.1 --port 8787
```

Both startup paths read `.env` in the current working directory when present, never parent directories. Precedence: explicit CLI > process environment > `.env` > saved SQLite values > defaults. Database keys are never promoted to the external key; blank external values are treated as unset. Listener changes require restart; `CODEBUDDY2API_IMAGE/AUTH_PATH` only affect Compose.

### Admin password recovery

Use the interactive recovery command with the same data directory as the gateway:

```bash
uv run --locked --no-build converter.py admin reset-password
uv run --locked --no-build converter.py admin reset-password --username admin
```

It prompts twice on a TTY and accepts no password argument. It also works while the service is running; the next management request uses the new account epoch and revokes every existing session. In Docker, run `docker compose exec codebuddy2api python3 converter.py admin reset-password`.

### Configuration migration

`.env` values stay authoritative, so any runtime key listed there occupies its WebUI field. To move them into the configuration store, stop the service and run the offline command; it never edits `.env` itself:

```bash
python3 converter.py config migrate            # cwd/.env -> ./auth/control.sqlite3
python3 converter.py config migrate --env-file /srv/app/.env --data-dir /srv/app/auth
python3 converter.py config status --db /srv/app/auth/control.sqlite3   # read-only
```

Both commands resolve the env file first, then the data directory it declares (`CODEBUDDY_AUTH_DIR`); `--data-dir`/`--db` override the target. `migrate` verifies the control store and refuses an active lease or write lock; `--force` bypasses only the lease warning. Deployment keys (key, listener, data paths) are never migrated. A v2 control database must first be upgraded to v3 by starting the new service once, then stopping it.

Compose passes the settings as environment variables rather than mounting `.env`:

```bash
docker compose stop
docker compose run --rm --no-deps -e CODEBUDDY_AUTH_DIR=/data/auth \
  codebuddy2api python3 converter.py config migrate --no-env --data-dir /data/auth
```

A successful run writes the values and disables the Dashboard notice in one revision; delete the printed `.env` lines when you want the WebUI to supply them. Instances started before this release write no lease, so confirm the service is stopped once after upgrading. `config status` never writes. `--lang zh|en|auto` selects the CLI output language and, for `serve`, `login` and `config migrate`, also saves the interface language; see [configuration and CLI](advanced.md#configuration-and-cli).

> One running gateway per data directory. Before opening the stores or starting maintenance, `serve` takes an exclusive OS lock on `.service.lock`. A second process exits even on another port. The OS releases the lock on exit or crash; a leftover file is normal. Do not remove it. Stop the previous version before upgrading. Offline migration also respects this lock; `--force` bypasses only a heartbeat warning.

### Upgrade and state migration

After following the [upgrade steps](#upgrades-and-recreates), startup imports legacy JSON sessions, cooldowns, credit/trial history, catalogs and usage into `control.sqlite3` once. Old files remain as backups and are no longer read or updated. Invalid critical state or a failed migration stops startup; repair it or restore a backup rather than deleting ledgers to bypass validation.

SQLite state read/validation failures stop startup without deleting sessions or replacing state with empty defaults. Repair the control database before retrying; only rebuildable cache write failures may retain the current in-memory data with a warning.

All runtime logs use `logs.sqlite3`; legacy `--log` / `CODEBUDDY2API_LOG` settings warn and no longer write text files. Initial passwords go only to the terminal/startup output, and audit stores key IDs rather than key secrets. Restrict access to the data directory; use a private user directory on Windows.

Startup upgrades control schema v2 to v3 and migrates the legacy default key. For a [downgrade](advanced.md#downgrades-and-rollback), select the previous build and check database compatibility before starting it. If the older version cannot read the current schema, restore a matching pre-upgrade backup while stopped. Never overwrite new claims, dispatches or session revocations with stale data.

## Dependency locks

`pyproject.toml` owns direct dependencies; `uv.lock` pins all resolved versions. The hash-locked `requirements.txt` is the generated pip input for Docker and CI:

```bash
uv lock
uv export --locked --no-dev --no-emit-project --format requirements-txt --output-file requirements.txt
python scripts/check_version.py
```

Run these commands only when maintaining dependencies or release metadata, not on normal startup. Review both generated files. Keep `pyproject.toml` in sync with [VERSION](../VERSION) and check the metadata with `scripts/check_version.py`; release tags must be `v<VERSION>`. Retain hash checks and the binary-wheel requirement for pip and Docker.

Docker's build frontend, Node and Python images are pinned by multi-platform digest. When refreshing them, retain `linux/amd64` and `linux/arm64` support and verify the build. Locks prevent drift, not future vulnerabilities; security updates still require reviewed refreshes.

## CLI login

When the WebUI is unavailable, browser login also works without starting the server:

```bash
uv run --locked --no-build converter.py login
uv run --locked --no-build converter.py login --site intl --no-browser
uv run --locked --no-build converter.py login --site intl-codebuddy --no-browser
```

The first command uses the domestic site. `--site intl` selects international WorkBuddy (`www.workbuddy.ai`); `--site intl-codebuddy` selects international CodeBuddy (`www.codebuddy.ai`). `--no-browser` prints a link you can open on another device. Even after the browser reports success, wait for the terminal to confirm that credentials were saved. Links expire after 10 minutes; press `Ctrl+C` to cancel.

In Docker, use `docker compose exec codebuddy2api python3 converter.py login --no-browser`; append `--site intl` or `--site intl-codebuddy` for the selected international product. The image must include the corresponding login option.

Login and the server must use the same `CODEBUDDY_AUTH_DIR`. Default directory scanning loads new accounts automatically; logging in again updates the same identity. A server started with `--auth-file` only uses the specified files.

With the default local mode and no `CODEBUDDY_AUTH_DIR`, startup imports missing credentials from an already logged-in desktop client. You can also add `.info` files to the managed directory. Independent desktop and gateway token refreshes may invalidate each other; prefer separate browser login.

## Without Compose

After preparing `.env`, build and run a local source image:

```bash
docker build -t codebuddy2api:local .
docker run -d --name codebuddy2api -p 127.0.0.1:8787:8787 \
  --env-file .env -v "$PWD/auth:/data/auth" \
  -e CODEBUDDY_AUTH_DIR=/data/auth codebuddy2api:local
```

This command explicitly uses the default port and directory, not Compose-specific port mappings. Add accounts in the WebUI or run `docker exec -it codebuddy2api python3 converter.py login --no-browser`.

## Verification

- `curl http://127.0.0.1:8787/health` should return `{"status":"ok"}`. It checks only that the process is responding.
- `curl -i http://127.0.0.1:8787/healthz` checks the account pool without authentication. Expect `X-Service: codebuddy2api` by default and HTTP 200 if at least one account is ready. HTTP 503 is normal before the first account is added.
- Check `GET /v1/models` with a [client key](clients.md#common-settings) for actual model availability. See [troubleshooting](advanced.md#troubleshooting-and-retries) for errors and retry boundaries.
