# Stratacat Agent Security and Threat Model

Stratacat's local agent runtime is designed so autonomous bots can operate in background tabs across multiple brand profiles without weakening per-brand isolation, fail-closed VPN guarantees, or credential hygiene.

## 1. Local Transport and 3-Tier Authentication

All IPC runs over a mode `0600` Unix domain socket (or `127.0.0.1` loopback with per-instance secret token on Windows) inside a mode `0700` user-owned directory.

Every RPC method belongs to one of three authorization tiers:

1. **Tier 1 (Bootstrap):** Uses the discovery sidecar token (`agent.health`, `agent.info`, `brands.list`, `session.start`, `session.attach`, `sessions.list`). Bootstrap connections cannot invoke mutating session calls without proving knowledge of the target `session_token`, preventing cross-bot session hijacking.
2. **Tier 2 (Session):** Uses a per-session `session_token` (minimum 256-bit entropy). Locked to a single `session_id`, a single brand `userContextId`, and that session's allowed origin set.
3. **Tier 3 (Management):** Disabled by default. Requires launching Stratacat with `--agent-management`, which generates a separate mode `0600` management token at `<profile-dir>/agent-management.token` (supplied to clients via `STRATACAT_MANAGEMENT_TOKEN_FILE` or `--token`, mode `0600`, non-symlink). Never written to the discovery sidecar JSON.

Optional per-client ACLs (`--agent-clients-file`) further restrict individual bot tokens to specific brand names/UUIDs and scopes (`read`, `session`, `management`).

## 2. Per-Brand Isolation and Origin Allowlists

- **Opt-in by default:** Every brand profile starts with agent access disabled and an empty `navigate_allow` list.
- **Structured origin patterns:** Wildcard patterns (`https://*.example.com`) enforce scheme and port matching, path prefixes, and reject public-suffix wildcards (`https://*.com`, `https://*.co.uk`).
- **Known third-party embeds:** Common payment, captcha, and auth iframes (`KNOWN_EMBEDS` and `frame_allow`) can load visually for page compatibility, while Gecko strictly withholds agent DOM actor authorization (`isWindowAuthorized`) so agents cannot inspect refs or run `page.evaluate` inside third-party payment or identity frames.
- **No DevTools privilege escalation:** `resource://devtools` windows are never authorized for agent control.

## 3. Fail-Closed VPN and Provenance Protection

- Mandatory VPN routes fail closed at the Gecko networking layer before any agent navigation or fetch can leave the host.
- Cookie and localStorage export/import (`brand.cookies.*`, `brand.storage.*`, `brand.clone`, `brand.import`) fail unconditionally with `vpn_blocked` if a brand's VPN kill switch is active.
- Moving cookies or storage across a VPN/direct provenance boundary (including direct brands with prior `vpnBoundSince` history) fails with `vpn_provenance_mismatch` unless the operator supplies an explicit `provenance_ack` matching the target brand name/UUID and `policy_revision`.
- Exported cookie/storage files and encrypted session-cookie backups are created atomically with `0600` permissions (via `createUniqueFile(..., 0o600)` so files are never briefly world-readable under umask) and symlink checks on both leaf and parent directories. Cookie values are never echoed in RPC responses.

## 4. Two-Phase Secret Broker (Zero-Leak Credentials)

Agents never receive raw passwords, API secrets, or TOTP seeds:

1. The model calls `fill_secret(tab_id, ref, secret_ref, field)` using an operator-defined alias from `~/.config/stratacat/secrets.json` (strictly `0600`, non-symlink).
2. Phase 1 (`input.inspect_secret_target`) inspects the live element in Gecko (rejecting opaque `"null"` principals and enforcing sensitive/password inputs for `field: "password"`) and mints a single-use 128-bit `target_nonce` (5s TTL) bound to `(session_id, tab_id, ref, innerWindowId, origin, leaseEpoch)`.
3. The local Go broker validates the inspected origin against the alias's `allowed_origins` **before** reading any environment variable, confined file (`STRATACAT_SECRET_DIRS`), or invoking `keepassxc-cli`. Arbitrary LLM-supplied shell commands are never executed.
4. Phase 2 (`input.fill_secret`) atomically consumes `target_nonce`, re-verifies `expected_origin` and `innerWindowId` inside Gecko, and injects the value without returning it.
5. Audit logs record only `secret: "ref:<alias>"` and `text_len`. Snapshots and `page.evaluate` redact sensitive inputs (`password`, `cc-*`, `one-time-code`, CVV, tokens) before and after execution.

## 5. Passive-Only Challenge Detection and Human Handoff

Stratacat does not solve, bypass, or automate CAPTCHAs or anti-bot challenges. Challenge detection is strictly passive (DOM/header classification) and transitions the tab into a bidirectional human handoff (`handoff.request`), releasing `agentJobOwnerId`, revealing the tab to the operator, and waiting until the operator clicks **Return to Bot** (which invalidates all pre-handoff refs via a bumped `leaseEpoch` and `snapshotGen`).
