# Changelog

All notable changes to Stratacat and `stratacat-agent` are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and releases adhere to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## Protocol Version Bump Policy

- **Patch releases (`1.2.x`):** Bug fixes, security hardening, and backward-compatible internal improvements. Protocol version remains unchanged.
- **Minor releases (`1.x.0`):** Backward-compatible additive RPC methods, optional parameters, and new response fields. Protocol version bumps minor (`1.1` to `1.2`). Clients negotiate capabilities via `agent.info`.
- **Major releases (`x.0.0`):** Breaking RPC schema, authentication, or CLI contract changes. Protocol version bumps major.

## [1.2.0] - 2026-12-12

### Added
- **Single-source contract generator (`schemas/v1/`):** Generates Go tool definitions, Gecko protocol metadata, `docs/agent/TOOLS.md`, and `docs/agent/ERRORS.md` with CI drift verification (`--check`).
- **Multi-session agent runtime:** Up to 4 concurrent sessions per brand (configurable up to 16), `if_busy` (`error`, `wait`, `takeover`), sliding idle TTL + `hard_ttl_s`, orphan grace window, per-tab action queues with concurrent observer lane, `tab.claim` / `tab.release` (`human` or `brand` pool), cooperative advisory locks (`brand.lock` with `acquire` / `release` / `renew`), and real-time event streaming (`events.poll` / MCP notifications).
- **Dialog, navigation, network, and console engine:** Non-blocking click dialog racing (`<200ms` return), `dialog.handle` and `dialog_policy`, `beforeunload` opt-out, structured navigation outcomes (HTTP status, redirect chains, net errors, block attribution), `wait_for` with `any_of` and load states, `network.log` / `network.capture` / `network.body`, `console.log`, and HTTP Basic/Digest auth handling (`fill_http_auth`).
- **3-tier security, client ACLs, and audit log:** Isolated bootstrap/session/management tokens, per-client ACLs (`--agent-clients-file`), structured JSONL audit log (`audit.query`) with secret redaction, Unix socket path length enforcement (`<=103` bytes), and `--agent-instance` / `--agent-socket-dir` flags.
- **Structured origin allowlists and human handoff:** Structured wildcard and path-prefix allowlists with public-suffix guard, `KNOWN_EMBEDS` DOM isolation, live `brand.policy.add_origin` / `remove_origin`, passive challenge classification (`captcha`, `interstitial`, `otp`, `passkey`, `sms`), bidirectional human handoff (`handoff.request` / `status` / `wait` / `complete`) with desktop and webhook notifications, and `about:stratacat-agents` live overview page.
- **Snapshot, extraction, input, and capture upgrades:** Stable `WeakMap`-backed short `@e1` refs across snapshot generations, keyed snapshot diffs (`<200B` when unchanged), viewport/role/field filters, sensitive-field redaction markers (`password`, `cc-*`, OTP, CVV, tokens), `page.find`, `page.extract` with exact `max_chars` pagination and `structured` extraction, direct input setters (`date`, `time`, `color`, `range`, `contenteditable`), real per-keystroke typing (`mode: "type"`, `delay_ms`), drag-and-drop uploads (`drop: true`), full-page JPEG/WebP/annotated screenshots confined to `download_root`, and `page.save_pdf`.
- **Headless management, state portability, downloads, scoped eval, durability, overrides, and tracing:**
  - Tier-3 `brand.create` / `update` / `clone` / `delete` / `export` / `import`, brand templates, and declarative `stratacat-agent brand apply`.
  - Mode `0600` cookie (`json`, `netscape`, `chrome-json`) and `localStorage` export/import with fail-closed VPN and strict `provenance_ack` enforcement.
  - Silent agent downloads (`downloads.list`, `downloads.read`) confined to `<download_root>/<session_id>/` without OS dialogs or Downloads toolbar chrome.
  - Opt-in `page.evaluate` inside isolated/page sandboxes with in-sandbox JSON serialization and pre/post-eval secret scrubbing.
  - Crash durability: WAL checkpoints, 7-day rolling `brands-YYYY-MM-DD.sqlite` backups (`catalog.backup` / `catalog.restore`), AES-GCM encrypted session-cookie persistence, and crash session recovery via `session.attach`.
  - Per-session emulation overrides (`geo`, `timezone`, `accept_language`, `viewport`, `device`, `user_agent`).
  - Action tracing (`trace.jsonl`), `on_error_screenshot`, and CSP-hardened standalone HTML viewer (`stratacat-agent trace view`).
- **Local two-phase secret broker and KeePassXC integration:** `fill_secret` and `fill_http_auth --secret-ref` with atomic single-use 128-bit `target_nonce`, origin verification before secret reads, `env`, confined `file`, `keepassxc-cli`, and RFC 6238 `totp` sources.
- **Packaging and operator tooling:** Version-locked `stratacat-agent` bundling, `packaging/apt/publish-apt-repo.sh`, `packaging/install.sh`, `packaging/systemd/stratacat-agentd.service`, and complete `docs/agent/` documentation suite.

### Fixed
- Eliminated eager `/tmp` upload staging directory creation at startup (lazy creation on first `file.stage`).
- Fixed `page.extract` and `page.snapshot` on non-HTML `application/json` and `text/plain` documents.
- Dropped obsolete `libdbus-glib-1-2` / `dbus-glib` dependency from Linux packaging manifests.
- Added structured CLI exit codes (`0` through `7`) and machine-readable `--json` error envelopes with hints.

## [1.1.0] - 2026-12-11

### Added
- Multi-profile Stratacat browser with per-profile fail-closed OpenVPN/WireGuard routing, geolocation spoofing, privacy presets, stealth dark mode, single-profile mode, and initial local AI agent IPC runtime.
