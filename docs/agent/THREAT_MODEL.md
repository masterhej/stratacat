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

## 6. Public-Suffix Parity for Origin Allowlists

v1.2 uses the same public-suffix decision rules across the management API, CLI validation, and Gecko enforcement path. A wildcard such as `https://*.example.com` can match subdomains of `example.com`, while a wildcard whose host portion is itself a public suffix or effective top-level domain (`https://*.com`, `https://*.co.uk`, or an equivalent PSL entry) is rejected everywhere. This PSL parity prevents a configuration accepted by one layer from being interpreted more broadly by another layer. Scheme, port, exact-host, wildcard-host, and path-prefix comparisons remain fail-closed: malformed or ambiguous patterns are denied rather than widened.

## 7. Scoped Evaluation and Sensitive Reads

`page.evaluate` is disabled unless the brand explicitly enables `agent.allow_eval`. When enabled, expressions execute in a narrow isolated or page world with a bounded runtime and bounded JSON result size. Arguments and results are serialized across the boundary rather than shared as live objects. Stratacat calls `Cu.nukeSandbox` after sandbox evaluation so accidental globals, captured chrome references, or attacker-planted prototype state cannot persist into a later evaluation or another session.

Sensitive input values are redacted from snapshots, extraction, traces, audit entries, and evaluation results by default. `agent.allow_sensitive_reads` is a per-brand operator opt-in for exceptional workflows that require limited read access to sensitive page data. It never disables the two-phase write broker, never reveals brokered secret values to the model, never authorizes third-party payment or identity frames, and never permits credentials to be echoed into logs or traces. Password injection continues to require a sensitive target, a matching origin, and a single-use nonce.

## 8. Zero-Subprocess Agent Server

The in-browser agent server does not use `Subprocess` and does not spawn shell commands to satisfy RPC requests. Browser automation, network inspection, downloads, screenshots, trace capture, and sandbox evaluation are implemented inside the browser runtime with constrained privileged APIs. Secret resolution happens in the local Go client broker. KeePassXC access uses a fixed `keepassxc-cli` argv vector after origin validation, and command-style secret sources are ignored unless an operator explicitly allowlists the executable in advance. Model-supplied command lines are never executed.

## 9. Universal MCP Token and Secret Redaction

MCP tool results, structured errors, notifications, discovery output, audit output, and trace rendering pass through recursive token-field redaction plus exact-value scrubbing for bootstrap, client ACL, session, management, and resolved secret material. This protection applies even if a buggy or malicious peer accidentally echoes a token in an unrelated field. MCP never returns session tokens. The CLI likewise redacts tokens by default, with the sole operator-intended exception of an explicit `--show-token` request on `session start`. Management tokens are accepted only from memory, environment, or a non-symlink mode `0600` file and are never written to discovery sidecars or audit logs.

## 10. Trace Archive Containment

`.zip` action traces are local forensic artifacts, not executable content. The CLI extracts them with the standard library using fixed file count and byte limits, rejects absolute paths, drive or path traversal, backslash ambiguity, symlinks, and zip-slip members, and writes temporary files with private permissions. HTML reports use a restrictive Content Security Policy, escape event text, strip remote screenshot references, and embed archive screenshots only as locally inspected image data.
