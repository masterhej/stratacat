# Stratacat Agent State Machines

This document defines the lifecycle state transitions enforced by `BrandAgentManager`.

## 1. Session Lifecycle

```mermaid
stateDiagram-v2
    [*] --> active: session.start
    active --> active: heartbeat / renew / RPC call
    active --> orphaned: owning socket disconnects
    orphaned --> active: session.attach within orphan_grace_s
    orphaned --> stopped: orphan_grace_s expires
    active --> handoff: handoff.request or UI Take Over
    handoff --> active: Return to Bot / handoff.complete / timeout
    active --> paused: UI Pause
    paused --> active: UI Resume
    active --> taken_over: if_busy=takeover or UI Hard Stop
    active --> stopped: session.stop or idle/hard TTL expires
    handoff --> stopped: session.stop or TTL expires
    taken_over --> [*]
    stopped --> [*]
```

Notes:
- Sliding idle TTL resets on every valid RPC call up to `hard_ttl_s` (max 8 hours).
- After a crash or restart, `session.attach` recovers live sessions from `agent-sessions.json` using SHA-256 token hashes and preserves narrowed `allowed_origins`. With `recovered: true`, it reopens permitted tabs with their original `tab_id`, URL, viewport, and `block_media` setting. Only tabs that could not be restored appear in `lost_tabs`, each with its ID, URL, and reason.
- During recovery, registry writes and shutdown snapshots include tabs still waiting to reopen. Concurrent attaches and queued mutations wait for restoration to finish. Stop, expiry, and shutdown cancel any wait for a browser window.

## 2. Tab Lease Lifecycle

```mermaid
stateDiagram-v2
    [*] --> active: tab.open / tab.claim
    active --> suspended_dialog: JS alert/confirm/prompt/beforeunload
    suspended_dialog --> active: dialog.handle (or auto dialog_policy)
    active --> handoff: handoff.request (agentJobOwnerId=0)
    handoff --> active: Return to Bot (epoch++, snapshotGen++)
    active --> pool: tab.release(to=brand) (overrides cleared)
    pool --> active: tab.claim by another session in same brand
    active --> user_owned: tab.release(to=human)
    active --> [*]: tab.close or session.stop(keep_tabs=none)
    pool --> [*]: tab close or shutdown
    user_owned --> [*]
```

Notes:
- Every transition out of `handoff` bumps `session.leaseEpoch` and `record.snapshotGen`, invalidating all pre-handoff element refs (`stale_ref`).
- `tab.release(to=brand)` clears per-session overrides (`timezone`, `accept_language`, `user_agent`, `geo`, `downloadFolderOverride`) before returning the tab to the brand pool.

## 3. Two-Phase Secret Injection (`fill_secret`)

```mermaid
sequenceDiagram
    participant Model as AI Model
    participant Broker as stratacat-agent (Go Broker)
    participant Gecko as BrandAgentManager + Child

    Model->>Broker: fill_secret(tab_id, ref, secret_ref, field)
    Broker->>Gecko: input.inspect_secret_target(tab_id, ref)
    Gecko-->>Broker: { origin, input_type, is_sensitive, target_nonce (128-bit, 5s TTL) }
    Broker->>Broker: Check origin against alias.allowed_origins (fail-closed)
    Broker->>Broker: Resolve secret from env / confined file / KeePassXC / TOTP
    Broker->>Gecko: input.fill_secret(tab_id, ref, target_nonce, expected_origin, secret_value)
    Gecko->>Gecko: Atomically consume target_nonce + verify origin + innerWindowId
    Gecko-->>Broker: { outcome: "filled", length, field_type }
    Broker-->>Model: Scrubbed { outcome: "filled", length, field_type }
```
