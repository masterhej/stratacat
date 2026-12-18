# Migrating Chrome Profiles to Stratacat Brands

This guide covers moving one or many Linux Chrome/Chromium `--user-data-dir` profiles into isolated Stratacat brands without touching the source Chrome folders, running a shared background Stratacat daemon without systemd, enforcing per-bot brand isolation, auditing session login state across dozens of brands, and batching human re-logins.

## 1. Run Stratacat as a Non-Systemd Shared Daemon

For containers (`tini`), VMs, or servers without systemd, launch Stratacat under `stratacat-agent daemon`. It automatically runs headful when `DISPLAY` or `WAYLAND_DISPLAY` is set (or headless when unset, or when `--headless` is passed), applies low-RAM Gecko defaults under `--memory-profile compact`, monitors `agent.health`, restarts on crashes or hung probes with exponential backoff, and forwards `SIGTERM` cleanly to its child process group:

```bash
stratacat-agent daemon \
  --instance fleet \
  --profile-dir ~/.local/state/stratacat/profiles/fleet \
  --management \
  --require-client-tokens \
  --memory-profile compact
```

Key behaviors in `--memory-profile compact`:
- Writes a delimited managed block to `<profile-dir>/user.js` (preserving all user preferences outside the block) setting `dom.ipc.processCount = 4`, `browser.sessionhistory.max_total_viewers = 1`, `browser.cache.memory.capacity = 65536`, `stratacat.unloader.interval_ms = 30000`, `stratacat.unloader.idle_minutes = 5`, and `stratacat.memory.profile = "compact"`.
- Periodically unloads idle background tabs and reclaims idle detached agent pool tabs, flushing persisted session cookies before discarding or closing tabs.
- With `--require-client-tokens`, Stratacat omits the wildcard bootstrap `auth_token` from its discovery sidecar and requires each bot to present a scoped client token (`STRATACAT_CLIENT_TOKEN_FILE` or `--client-token`). Pre-auth `agent.health` probes continue working for liveness checks.

## 2. Non-Destructive One-Step Chrome Import

`stratacat-agent brand import-chrome` copies only the files it needs into an ephemeral mode-`0700` staging directory, opens SQLite databases read-only, removes the staging directory when done, and never writes to or locks the source Chrome profile directories.

Supported Chrome state:
- **Cookies (`Network/Cookies` or `Cookies`)**: Decrypts Linux `v10` (`--password-store=basic`) AES-128-CBC cookies including Chromium DB v24 32-byte SHA-256 host-key prefixes, skips expired cookies, and converts session cookies into persistent cookies by default (`persist_session_cookies: true`).
- **Storage**: Parses `Local Storage/leveldb` (UTF-8 and UTF-16LE) and `IndexedDB/*.indexeddb.leveldb` (Snappy and Blink/V8 SerializedScriptValue) directly.
- **Bookmarks, History, and Logins**: Imports Chrome `Bookmarks` into the brand bookmark folder, recent `History` visits, and decrypted `Login Data` when the vault is unlocked.

### Batch Import an Entire Fleet

Preview first with `--dry-run`, then import all `*-chrome` folders, skip known tracker domains, mint a per-bot `0600` client token per brand, and emit uniform MCP configs:

```bash
export STRATACAT_MANAGEMENT_TOKEN_FILE=~/.local/state/stratacat/profiles/fleet/agent-management.token

# Dry-run preview
stratacat-agent --instance fleet brand import-chrome \
  --batch-dir /srv/browser-profiles \
  --strip-suffix -chrome \
  --skip-trackers \
  --dry-run

# Live import + per-bot token and MCP config generation
stratacat-agent --instance fleet brand import-chrome \
  --batch-dir /srv/browser-profiles \
  --strip-suffix -chrome \
  --skip-trackers \
  --emit-tokens-dir ~/.config/stratacat/bot-tokens \
  --emit-bot-config ~/.config/stratacat/bot-configs
```

### Single Profile Import

```bash
stratacat-agent --instance fleet brand import-chrome \
  --source /srv/browser-profiles/acme-chrome \
  --brand acme \
  --skip-trackers
```

## 3. Per-Bot Isolation and Uniform MCP Onboarding

Each bot receives:
1. A mode-`0600` client ACL token scoped strictly to its single brand (`client-token create`).
2. A hard-locked MCP invocation (`stratacat-agent mcp --toolset browse --brand <slug>`).

Generate or rotate a per-bot token and MCP config at any time:

```bash
stratacat-agent --instance fleet brand onboard \
  --brand acme \
  --toolset browse \
  --instance fleet \
  --create-token \
  --tokens-dir ~/.config/stratacat/bot-tokens \
  --out ~/.config/stratacat/bot-configs/acme.mcp.json
```

Manage tokens directly:

```bash
stratacat-agent --instance fleet client-token list
stratacat-agent --instance fleet client-token create acme --brands acme --scopes session --token-out ~/.config/stratacat/bot-tokens/acme.token
stratacat-agent --instance fleet client-token revoke acme
```

Revoking or rotating a client token immediately invalidates active connections using the old token.

## 4. Fast Session Audit Across All Brands

Audit whether imported brands are logged in across social or custom target sites with bounded concurrency, zero screenshots, and immediate tab teardown:

```bash
stratacat-agent --instance fleet brand check-sessions \
  --all \
  --preset social \
  --concurrency 4 \
  --out-report /tmp/session-audit.json
```

Custom site targets can be passed via repeatable `--site name=url` flags or a JSON `--targets` manifest (`[{"site":"portal","url":"https://portal.example.com"}]` or `{"default":[...],"brands":{"acme":[...]}}`). Each check classifies as `PASS`, `NEEDS_LOGIN`, `CAPTCHA`, or `ERROR`.

## 5. Batched Human Re-Login Sprint

Instead of manually hunting across dozens of profiles, feed the audit report directly into `brand login-sprint`. It skips every `PASS` entry and opens only `NEEDS_LOGIN` and `CAPTCHA` items one-by-one in the visible Stratacat GUI window with a `[i/N] Brand: <slug> | Site: <site>` handoff banner:

```bash
stratacat-agent --instance fleet brand login-sprint \
  --report /tmp/session-audit.json \
  --timeout 10m
```

Sign in inside the Stratacat tab and click **Return to Bot**; Stratacat re-verifies login status, persists the updated session cookies, closes the session cleanly, and advances to the next failing account.
