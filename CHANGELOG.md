# Changelog

All notable changes to Stratacat and `stratacat-agent` are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and releases adhere to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## Protocol Version Bump Policy

- **Patch releases (`1.2.x`):** Bug fixes, security hardening, and backward-compatible internal improvements. Protocol version remains unchanged.
- **Minor releases (`1.x.0`):** Backward-compatible additive RPC methods, optional parameters, and new response fields. Protocol version bumps minor (`1.1` to `1.2`). Clients negotiate capabilities via `agent.info`.
- **Major releases (`x.0.0`):** Breaking RPC schema, authentication, or CLI contract changes. Protocol version bumps major.

## [Unreleased]

## [1.5.0] - 2026-12-15

### Added
- **Brand-partitioned Firefox Password Manager & agent credential service (v1.5, Protocol `1.4`):** Partitioned Firefox 153's native Password Manager (`logins.json` / NSS SDR `key4.db`) by immutable `stratacatBrandUuid` (`0034-login-brand-partition.patch` + `BrandLoginScope.sys.mjs`), disabled and locked `signon.rustMirror.enabled` and `services.sync.engine.passwords`, dropped legacy pre-v1.5 unstamped login entries without migration UI, purged brand logins on `brand.delete`, and suppressed native autofill/doorhangers on agent-leased tabs. Added `BrandCredentialService.sys.mjs` (`credential.status`, `credential.list`, `credential.fill`, `credential.generate_password`, and inline `batch_actions` `fill_credential` / `generate_password` steps) gated by per-brand `allow_profile_passwords` (default `false`), compatible with Firefox's optional Primary Password (`nsIPKCS11Token`, non-interactive locked-vault responses with zero modal hangs and `vault_unlocked` event push), save-before-fill idempotent password generation, opaque per-session handles (`c1`..`cN`), and a protected `auth` phase that hard-blocks screenshots, `page.evaluate`, and network bodies until navigation or explicit phase exit.
- **Brand-scoped profile activity APIs (`bookmarks.list`, `bookmarks.add`, `bookmarks.remove`, `history.search`, `downloads.history`):** Added `BrandAgentActivityService.sys.mjs` and matching MCP/CLI commands strictly confined to each session's brand folder and history/download scope.
- **Token-saving protocol, event-driven waits, and fast multi-frame observation (v1.4):** Added `--toolset browse` (12 tools, 11.7 KiB wire schema, enforced at both `tools/list` and `tools/call`), `--brand` auto-session bootstrap with durable `session.detach` on clean MCP disconnect, incremental `page.observe(since_rev)` (`unchanged: true` in 87 bytes, keyed deltas, document-reset detection) and `format: "compact"`, inline `after: "changes" | "observe"` on open/navigate/input/batch calls, parallel 4-way subframe observation with disjoint ref ranges, resumable `input.batch` + `input.batch_continue` for external `fill_secret` steps plus `until` postconditions, and event-driven `page.wait_for` / `_withActionEffects` via child `MutationObserver` watches.
- **Dormant actors, soft-yield handoff, and optional natural input cadence (v1.4):** Removed global `DOMWindowCreated`/`DOMContentLoaded` actor instantiation so unleased human tabs instantiate zero `BrandAgentChild` actors, added ref-counted soft-yield (`soft_yield: "hold" | "auto" | "off"`, default `"hold"`) with instant abort on trusted human input, added `BrandAgentLeaseController.sys.mjs` (atomic synchronous lease revoke prefix + centralized read/mutation state matrix + fail-closed handoff timeout/cancel), marked only agent-ephemeral tabs in SessionStore (`0012-agent-chrome-containment.patch`), added `brokerFilled` Show-Password redaction, and added optional per-brand/session `input_profile: "natural"` alongside default `"instant"`.
- **Generated password vault (`fill_secret` `source: "generate"` & CLI `stratacat-agent secret list|show`):** Bots can now generate and inject strong 24-character passwords during sign-up without any pre-configured operator secret environment variables. Generated credentials persist in a mode `0600` local vault (`$XDG_STATE_HOME/stratacat/agent/generated-secrets.json` or `STRATACAT_GENERATED_SECRETS_FILE`) scoped by `(brand, origin, name)`, reuse the exact password across matching fields (such as Password and Confirm password) unless `rotate: true` is passed, support filling multiple targets in one call via `refs: [...]`, remain hidden from model outputs and logs, and are retrievable by the owner via `stratacat-agent secret list` and `stratacat-agent secret show`.
- **MCP `--toolset core|all` option:** Added `--toolset core` on `stratacat-agent mcp` to advertise the 20 core browsing tools (~17.3k chars, ~4.3k tokens) alongside the default 51-tool set.
- **MCP management scope for `handoff_complete`:** MCP servers started with `STRATACAT_MANAGEMENT_TOKEN_FILE` (mode `0600` regular file, symlink-rejected) now authenticate management-scoped tools such as `handoff_complete` over a dedicated management connection while continuing to fail closed with `unauthorized_scope` when unset.

### Fixed
- **Monotonic non-recycled refs & handoff stability:** Switched per-tab ref counters (`refCountersByTopBC`) to strictly monotonic allocation across navigations and process swaps, stopped recycling indices on element GC, preserved same-session element ref numbers across human handoff `leaseEpoch` bumps while still rejecting stale cross-page or removed-element refs safely with `stale_ref` (never clicking a different element), and returned `done` when a legitimate click navigates mid-reply.
- **Server-rendered validation errors & fast-navigation titles in `effects`:** Added child `collectNavigationEffects` after post-action navigations so server-rendered `aria-invalid`, `aria-describedby`, and `.err` messages report `verdict: "validation_error"` instead of `navigated`, and hydrated `effects.title` / `delta.title_after` from the child document when parent `contentTitle` IPC lags.
- **Multi-year date picker navigation & clean popup dismissal:** Extended calendar widget walking up to 360 months (30 years) with year `<select>` / prev-next year button support, stuck-calendar early exit, and reliable popup dismissal (`Escape` / outside click / close button) on failure.
- **Compact forms extraction (`format: "compact"`):** Omitted duplicate `forms` and `compact_forms` fields when `extract(mode="forms", format="compact")` is requested, cutting payload size by 60-68% vs default JSON.
- **Actionable option errors (`option_not_found` / `ambiguous_option`):** Native `<select>` and searchable combobox errors now include up to 25 valid enabled options captured before search filtering, and searchable comboboxes restore the filter input and close their popup on failure.
- **Blocked cross-origin `about:blank` iframe detection:** Detected cross-origin iframes blocked by `AgentContentPolicy` (left at `about:blank` with the parent principal) via host element `src` and `isSubframeUrlAllowed`, excluding them from `frames.ok` and reporting them in `frames.blocked` with `reason: "frame_not_allowed"`.
- **Duplicate action row disambiguation in `observe`:** Added scrubbed row `context` exclusively on actions sharing an identical `(role, name)` pair (zero extra bytes on unique actions).
- **Favicon 404 noise in `effects.errors`:** Excluded automatic `favicon.ico` / `apple-touch-icon` / `type: "icon"` 404s when synthesizing `effects.errors` while preserving them in `effects.net`.
- **Compact MCP `tools/list` schema & zero payload duplication:** Reduced default 51-tool `tools/list` schema from 76.7k chars to 33.0k chars (-57%) without dropping tools or truncating descriptions, and eliminated `content[].text` / `structuredContent` JSON duplication (concise summaries or readable markdown in `content[].text` alongside full `structuredContent` on MCP `2025-06-18`/`2025-11-25`, full JSON in `content[].text` without `structuredContent` on `2024-11-05`).
- **Hardened Linux GTK `SIGTERM` shutdown:** Updated `widget/gtk/nsAppShell.cpp` (`0031-sigterm-graceful-shutdown.patch`) to invoke `nsIAppStartup::Quit(nsIAppStartup::eForceQuit)` on `SIGTERM`, guard the non-blocking signal pipe with an async-signal-safe `sTermQuitPending` flag, and restore `SIG_DFL` once shutdown starts so a single `SIGTERM` closes GUI windows and exits reliably.

## [1.3.0] - 2026-12-15

### Added
- **Screenshot-free page observation (`page.observe` / MCP `observe`, Protocol `1.3`):** Added a fast read-only observer tool (51st MCP tool) returning multi-label page classification (`cookie_banner` with direct `accept_ref`/`reject_ref`/`dismiss_ref`, `login_wall`, `signup_form`, `form`, `captcha`, `bot_challenge`, `2fa`, `passkey`, `check_email`, `success`, `error`, `rate_limit`, `neterror`, `modal_blocking`, `content`), `needs_human`/`human_reason`, occlusion blockers, form progress summaries, allowed/blocked frame inventory, top actions with control state flags, visible messages, and non-decorative `<img>` preview metadata within a strict UTF-8 byte budget.
- **Post-action effects window (`effects`):** `click`, `press_key`, `select_option`, `file.upload`, and `input.batch` now run an adaptive post-action quiet settle window (configurable via `settle: "auto" | "none"` and `settle_ms`) returning deterministic verdicts (`challenge_appeared`, `dialog_opened`, `navigated`, `new_tab`, `validation_error`, `error_message`, `success_message`, `download`, `dom_changed`, `pending`, `nothing_changed`), scrubbed error/notice messages, newly opened controls/popups, and path-only completed network summaries (never leaking query parameters or sensitive inputs).
- **Semantic form filling & widget adapters (`input.batch` `set`, `upload_file`, `if_ok`):** Expanded `input.batch` up to 64 steps with a unified semantic `set` action (handling native inputs, idempotent checkboxes/radios, native `<select>`, portaled ARIA/React-Select/MUI/Radix/Headless UI searchable comboboxes, custom date pickers, and ProseMirror/Quill/Slate/Lexical/CKEditor/TinyMCE rich text editors), inline `upload_file` steps, hidden `<input type="file">` trigger resolution with chooser fallback, `if_ok` conditional submission guards, compact `extract(mode="forms", format="compact")`, and structured `occluded` (`covered_by` + `try` dismiss hint), `option_not_found`, `ambiguous_option`, and `widget_unsupported` outcomes.
- **Cross-frame & `about:srcdoc` support with blocked-frame reporting:** Extended `observe`, `extract` (`frames: "allowed"`), `snapshot`, and `detectChallenge` across authorized child frames and inherited-principal non-sandboxed `about:srcdoc` iframes while reporting unauthorized frames via origin-only `blocked_frames` metadata without touching blocked DOMs.
- **Hardened challenge detection & seamless human handoff:** Expanded passive detection across Arkose/FunCaptcha, GeeTest, AWS WAF, Altcha, DataDome, PerimeterX, FriendlyCaptcha, and parent HTTP challenge headers (`cf-mitigated`, `x-amzn-waf-action`) while distinguishing active challenges from passive reCAPTCHA v3 invisible badges; enforced hard `human_required` (exit code 7) guards preventing agent input inside challenge widgets; extended session idle TTL during active handoffs (clamped to `hard_ttl_s`); supported non-destructive `handoff.wait` polling (`status: "pending"`) with fresh post-return `observation`; and added padded element-crop `screenshot(ref, padding)`.

### Fixed
- **HTTP 401 tab URL & auth retry:** `tab.list`, `session.status`, and persisted session snapshots now share the same effective URL resolver so 401-challenged tabs report the challenged URL instead of `about:blank` across `tab.open` and `tab.navigate`; fixed Fission `RemoteWebProgressRequest` location updates wiping `pendingAuthChallenge`; cleared `pendingAuthChallenge` on same-channel `ContinueDoAuthRetry` 200 responses; and guarded `onStateChange` against stale prior-document `STATE_STOP` events while a retry document channel is still in flight.
- **Network log bytes & MIME:** Stopped zero `decodedBodySize` on uncompressed, cached, or 304 responses from overwriting real byte counts, added `encodedBodySize` / `contentLength` / response-tee fallback sizing, registered `http-on-examine-merged-response` for HTTP 304 cached/merged headers and sizes, ignored Gecko's `application/x-unknown-content-type` placeholder until sniffing settles, re-evaluated response MIME and byte counts at `http-on-stop-request`, and backfilled wire transfer and header byte counts for redirected middle hops after `asyncOnChannelRedirect` without keeping them in flight.
- **Reliable `network_idle` waits:** Tracked channel-to-tab ownership independently of `BrowsingContext` so discarded iframes, process swaps, and redirects cannot leak in-flight entries; registered `http-on-failed-opening-request`; pruned non-pending or GC'd channels via `WeakRef` liveness probes; and clamped `page.wait_for` (`network_idle_ms`) sleep timers to the remaining deadline.
- **Clean startup & shutdown logs:** Fixed `ext-tabs-base.js` (`0033-quiet-startup-and-extension-errorpages.patch`) so authorized extensions calling `Execute` on restored `about:neterror`/transitioning HTTP(S) tabs return `[]` instead of logging 5x `Error: Missing host permission for the tab [or frames]` while preserving all restricted-URI and missing-permission checks; disabled and locked `extensions.systemAddon.update.*`; guarded `WallpaperFeed`/`FrecencyBoostProvider`/`MLEngineParent` CDN lookups in Airgap/blocked collections, `SearchSERPTelemetry` null provider lists, `SharedDataMap` and `RemoteSettingsClient` shutdown races, and `BrowserWindowTracker`/`BrandRouter` null-window shutdown paths.

## [1.2.3] - 2026-12-14

### Fixed
- Crash recovery via `session.attach` (`recovered: true`) now reopens persisted session tabs with their original `tab_id`, URL, viewport, and `block_media` settings instead of placing them in `lost_tabs`, and awaits `agent-sessions.json` persistence across session and tab mutations so immediate `SIGKILL` crashes do not lose live tab state.
- Added `--agent` and peer shorthand patch flags (`--name`, `--slug`, `--color`, `--icon`, `--archived`, `--network`, `--locale`, `--privacy`, `--provenance-ack`) to `stratacat-agent brand update` alongside `--patch` and `--from-file`.

## [1.2.2] - 2026-12-13

### Fixed
- `tab.open` and `tab.navigate` now follow single and chained HTTP redirects and report the final URL and HTTP status for empty-body 404 and 500 pages.
- Expired sessions now report `session_expired` during authentication, attachment, and session calls.
- HTTP 401 responses now report the challenged URL with `prompt_blocked` when opening or navigating a tab.
- `handoff complete` now accepts a management token file.
- Fixed secret scrubbing for one-character secrets.
- Fixed a `BackupService` startup failure.
- Fixed a first-launch race while `gURLBar` initializes.

## [1.2.1] - 2026-12-13

### Fixed
- **Console capture (`console_log`):** Switched `AgentConsoleObserver` to Firefox 153's `nsIConsoleAPIStorage` listener with buffered-event backfill, deduplication, and getter-safe argument serialization so console entries are reliably returned.
- **HTTP Basic Auth (`fill_http_auth`):** Seeded `nsHttpAuthCache` using the channel's partitioned principal, default port `-1`, unbracketed IPv6 host, and directory path; bypassed cache on retry; reported `401`/`407` retries as `auth_failed`; and correlated document channels to their owning navigation tracker so delayed stops from the initial 401 channel cannot abort immediate retries.
- **CLI `session attach`:** Exposed `--session-id` and `--session-token` (plus positional and global fallback binding), authenticated `session.attach` at bootstrap tier, cached attached sessions, and scrubbed tokens from output.
- **Linux packaging:** Bundled `stratacat-agentd.service` and `docs/agent/*.md` in the Linux tarball and installed them to `/usr/lib/systemd/user/stratacat-agentd.service` and `/usr/share/doc/stratacat/agent/` across `.deb`, Arch, and Alpine packages.
- **Dialog normalization:** Normalized Firefox prompt variants (`confirmCheck`, `confirmEx`, `alertCheck`, `promptCheck`) before policy lookup and reporting, and preserved event `type` alongside `dialog_type`/`prompt_type` in `SessionEventRing`.
- **Allowlist validation & brand lookup:** Returned explicit `invalid_params` errors (including Public Suffix List guidance for domains like `*.httpbin.org`) instead of silently dropping rejected patterns across admin APIs, catalog writes, policy edits, and the Brand Editor; added `BrandCatalog.getCachedBrandByName` so `brand.policy.add_origin` resolves brands by name or slug.
- **Graceful `SIGTERM` shutdown:** Patched `widget/gtk/nsAppShell.cpp` (`0031-sigterm-graceful-shutdown.patch`) to defer `SIGTERM` handler installation until `nsAppShell::Init()`, and updated `BrandAgentServer` to unlink discovery JSON, socket, and management token files immediately before session teardown with synchronous shutdown fallbacks.
- **MCP `structuredContent`:** Included scrubbed JSON-object `structuredContent` alongside `content` on all successful MCP `tools/call` responses (including inline-image and path-mode `screenshot`).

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
- **Local two-phase secret broker and KeePassXC integration:** `fill_secret` and `fill_http_auth --secret-ref` with atomic single-use 128-bit `target_nonce`, origin verification before secret reads, `env`, confined `file`, `keepassxc-cli`, RFC 6238 `totp` sources, and operator-allowlisted inline secret descriptors.
- **Declarative YAML fleet reconciliation:** zero-dependency `brands.yaml` parser with nested mappings, lists, comments, typed scalars, JSON fallback, desired-versus-current diffing, accurate created/updated/unchanged reporting, `--dry-run`, and safe `--prune` handling.
- **Native ZIP action traces:** `stratacat-agent trace view` and `trace replay` read `<session>.zip` archives through Go `archive/zip`, including `trace.jsonl`, frame metadata, and safely embedded local failure screenshots while retaining `.jsonl` and directory support.
- **systemd watchdog integration:** `stratacat-agent watchdog` probes `agent.health` and emits `READY=1`, `STATUS`, and `WATCHDOG=1` sd_notify datagrams, with `WatchdogSec=30` wired in the bundled service unit.
- **Packaging and operator tooling:** Version-locked `stratacat-agent` bundling, `packaging/apt/publish-apt-repo.sh`, `packaging/install.sh`, `packaging/systemd/stratacat-agentd.service`, and complete `docs/agent/` documentation suite.
- **Automatic session restore by default:** Enabled `browser.startup.page = 3` (unlocked and configurable in Settings -> Startup -> "Open previous windows and tabs") so restarting Stratacat automatically restores open brand windows and tabs.

### Changed
- Optimized browser startup, brand profile switching, idle observers, and Stealth Dark Mode responsiveness.
- Improved `./stratacat.sh` to prefer fresher local builds over stale packaged tarballs and recognize Alpine `linux-musl` tarballs.

### Fixed
- Fixed session restore startup race conditions, crash recovery, manual session restore, and `Ctrl+Shift+T` tab restoration across brand workspaces.
- Fixed tab and file drag-and-drop interactions and detached download save-dialog prompts (such as web app blob/file downloads).
- Eliminated eager `/tmp` upload staging directory creation at startup (lazy creation on first `file.stage`).
- Fixed `page.extract` and `page.snapshot` on non-HTML `application/json` and `text/plain` documents.
- Dropped obsolete `libdbus-glib-1-2` / `dbus-glib` dependency from Linux packaging manifests.
- Added structured CLI exit codes (`0` through `7`) and machine-readable `--json` error envelopes with hints.
- Hardened `stage-file` failures with top-level structured JSON stderr envelopes mapping `path_outside_root`, `symlink_rejected`, `not_found`, `too_large`, `upload_root_missing`, and `stage_failed` while preserving non-zero exit status.
- Fixed CLI session cache-key precedence to `--cache-key`, `STRATACAT_AGENT_PROFILE`, `XDG_RUNTIME_DIR`, `DISPLAY`, then the parent shell PID.
- `version --json` now reports `version` and live `browser_version` with a safe fallback, and `session start` propagates `STRATACAT_CLIENT_NAME`, `STRATACAT_CLIENT_ID`, and `STRATACAT_CLIENT_PURPOSE` defaults.
- `doctor` now reports cache-file parse errors, live versus stale discovery sockets, agent enablement hints, and actionable remediation instead of silently swallowing diagnostics.

## [1.1.0] - 2026-12-11

### Added
- Multi-profile Stratacat browser with per-profile fail-closed OpenVPN/WireGuard routing, geolocation spoofing, privacy presets, stealth dark mode, single-profile mode, and initial local AI agent IPC runtime.
