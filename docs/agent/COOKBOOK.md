# Stratacat Agent Cookbook

Practical recipes for declarative brand fleets, credential injection, file transfer, human handoff, watchdog operation, and trace inspection.

## 1. Declarative Brand Fleet Provisioning with YAML

Create a template in `~/.config/stratacat/brand-templates/directory-smb.json`:

```json
{
  "color": "#2563eb",
  "agent": {
    "enabled": true,
    "navigate_allow": ["https://*.example.com"],
    "max_sessions_per_brand": 2,
    "default_ttl_s": 900
  },
  "locale": {
    "timezone": "America/New_York",
    "accept_language": "en-US,en;q=0.9"
  }
}
```

Describe the desired fleet in `brands.yaml`. The built-in parser supports nested mappings, block and flow lists, quoted strings, booleans, integers, comments, and JSON files:

```yaml
# Fleet desired state. Apply is idempotent.
brands:
  - name: Acme Portal
    template: directory-smb
    color: "#2563eb"
    agent:
      enabled: true
      max_sessions_per_brand: 2
      navigate_allow:
        - https://*.example.com
        - "https://portal.example.com" # quoted values may contain '#'
  - name: Acme Staging
    color: blue
    agent: {enabled: true, max_sessions_per_brand: 1, default_ttl_s: 600}
```

Preview and then apply the desired state. The CLI diffs desired fields against current brand configuration, creates only missing brands, sends `brand.update` only for changed fields, reports unchanged brands accurately, and never prunes Default Profile:

```bash
export STRATACAT_MANAGEMENT_TOKEN_FILE=/path/to/profile/agent-management.token
stratacat-agent brand apply -f brands.yaml --dry-run --json
stratacat-agent brand apply -f brands.yaml --json

# Optional removal of non-default brands absent from the file:
stratacat-agent brand apply -f brands.yaml --prune --json
```

## 2. Credential Injection with `fill_secret`

The model never receives the credential value. It supplies only a target element and either an operator-configured alias or an inline local source descriptor. The CLI verifies the live target origin before reading secret material, then injects the value through a single-use browser nonce.

### KeePassXC aliases

Configure `~/.config/stratacat/secrets.json` with mode `0600`:

```json
{
  "version": 1,
  "aliases": {
    "acme/portal": {
      "source": "keepassxc",
      "allowed_origins": ["https://portal.example.com"],
      "database": "/home/user/vaults/work.kdbx",
      "keyfile": "/home/user/vaults/work.key",
      "entry": "Stratacat/acme/portal",
      "password_env": "KEEPASSXC_MASTER_PASSWORD"
    }
  }
}
```

Fill username, password, or TOTP fields without exposing secrets to the model:

```bash
stratacat-agent fill-secret "$TAB" @e3 acme/portal --field username
stratacat-agent fill-secret "$TAB" @e4 acme/portal --field password --submit
stratacat-agent fill-secret "$TAB" @e5 acme/portal --field totp
```

`keepassxc-cli` is invoked with a fixed argument vector by the local broker. Arbitrary model-supplied shell commands are never executed.

### Inline local descriptors

Inline descriptors are useful for tightly scoped automation. They are resolved inside the local bot process and are accepted only when the corresponding operator allowlist permits that source:

```bash
# STRATACAT_SECRET_ENV_ALLOW must explicitly allow ACME_PORTAL_PASSWORD.
stratacat-agent fill-secret "$TAB" @e4 \
  --secret '{"source":"env","name":"ACME_PORTAL_PASSWORD","origins":["https://portal.example.com"]}'

# File sources remain confined below directories listed in STRATACAT_SECRET_DIRS.
stratacat-agent fill-secret "$TAB" @e4 \
  --secret '{"source":"file","path":"acme/portal.json","field":"password","origins":["https://portal.example.com"]}'

# KeePassXC can also be referenced inline.
stratacat-agent fill-secret "$TAB" @e4 \
  --secret '{"source":"keepassxc","database":"/home/user/vaults/work.kdbx","entry":"Stratacat/acme/portal","password_env":"KEEPASSXC_MASTER_PASSWORD","origins":["https://portal.example.com"]}'
```

## 3. Multi-Step Forms and Uploads

Use `batch` for dependent interactions, then continue with fresh refs after navigation or handoff:

```bash
stratacat-agent batch "$TAB" --steps '[
  {"action":"fill","ref":"@e2","text":"Acme Industries"},
  {"action":"select_option","ref":"@e3","value":"production"},
  {"action":"click","ref":"@e4"}
]' --snapshot-after

stratacat-agent upload "$TAB" @e7 --path /path/to/logo.png

# For dropzone UIs without a visible <input type="file">:
stratacat-agent upload "$TAB" @e8 --path /path/to/logo.png --drop
```

## 4. Silent Agent Downloads

Downloads triggered in agent tabs save silently into `<download_root>/<session_id>/` without opening OS save dialogs or cluttering the user's Downloads toolbar:

```bash
stratacat-agent downloads list --json
stratacat-agent downloads read dl-1 --max-bytes 65536 --json
```

## 5. Human Handoff on MFA or CAPTCHA

When passive detection reports a challenge (`captcha`, `otp`, `passkey`, `interstitial`), hand control to the human operator and wait for completion:

```bash
stratacat-agent handoff "$TAB" --reason 2fa_sms --message "Enter SMS verification code" --wait --timeout-s 300
# After the human clicks "Return to Bot", take a fresh snapshot. Old refs are invalidated:
stratacat-agent snapshot "$TAB" --interactive-only --format compact
```

Stratacat detects challenges passively. It does not solve or bypass CAPTCHAs.

## 6. Per-Session Emulation Overrides

```bash
stratacat-agent session start \
  --brand "Acme Local" \
  --device mobile \
  --timezone "America/Chicago" \
  --accept-language "en-US,en;q=0.9" \
  --geo '{"lat":41.8781,"lon":-87.6298,"accuracy":25}' \
  --trace
```

`STRATACAT_CLIENT_NAME`, `STRATACAT_CLIENT_ID`, and `STRATACAT_CLIENT_PURPOSE` provide default operator-facing client metadata when the corresponding session flags are omitted.

## 7. Exporting Cookies Safely Across Brands

```bash
export STRATACAT_MANAGEMENT_TOKEN_FILE=/path/to/profile/agent-management.token
stratacat-agent brand cookies export "Acme Staging" --path /tmp/acme-cookies.json --format json
stratacat-agent brand cookies import "Acme Prod" --path /tmp/acme-cookies.json --overwrite
```

Cross-provenance moves require an explicit `provenance_ack` and remain fail-closed when a VPN kill switch is active.

## 8. Inspecting `.zip` Action Traces

Sessions started with `--trace` write sanitized action events, compact snapshots, frame metadata, and failure screenshots to `download_root/traces/<session>.zip`. The CLI reads `.zip` archives natively, as well as plain `trace.jsonl` files and trace directories:

```bash
# Generate a standalone CSP-hardened HTML report. Archive screenshots are embedded safely.
stratacat-agent trace view ~/.local/share/stratacat/downloads/<brand>/<session>/traces/<session>.zip

# Print the normalized event stream and extracted frame metadata as JSON.
stratacat-agent trace replay ~/.local/share/stratacat/downloads/<brand>/<session>/traces/<session>.zip --json

# Legacy uncompressed traces remain supported.
stratacat-agent trace view ~/.local/share/stratacat/downloads/<brand>/<session>/traces
```

The viewer rejects remote screenshot URLs, traversal paths, symlink output destinations, zip-slip archive members, and oversized archives.

## 9. Watchdog and systemd Operation

The watchdog probes `agent.health`, reports readiness only after a successful probe, pets the systemd watchdog, and exits non-zero after sustained failure:

```bash
stratacat-agent watchdog --interval 5s --probe-timeout 2s --max-failures 3
```

The bundled systemd user unit is installed to `/usr/lib/systemd/user/stratacat-agentd.service` (source file: `packaging/systemd/stratacat-agentd.service`; agent documentation is installed to `/usr/share/doc/stratacat/agent/`). Enable and start it with `systemctl --user enable --now stratacat-agentd.service`. It uses `Type=notify` with `WatchdogSec=30`. Its shell wrapper starts headless Stratacat inside the service cgroup and then execs `stratacat-agent watchdog` as the main PID, so a dead browser or dead watchdog causes the whole unit to restart.

Useful diagnostics:

```bash
stratacat-agent doctor --json
stratacat-agent version --json
stratacat-agent session list --json
```

`doctor` reports malformed cache files, stale versus live discovery sockets, agent enablement hints, and concrete remediation. `version --json` includes the CLI version, protocol version, and the live browser version when a browser is discoverable.

## 7. Non-Systemd Daemon, Chrome Profile Migration, and Session Audit

For migrating multiple Chrome profiles into isolated Stratacat brands, running a shared low-RAM background supervisor without systemd (`stratacat-agent daemon --memory-profile compact --require-client-tokens`), issuing per-bot client ACL tokens (`client-token create|list|revoke`, `brand onboard`), auditing login sessions across a fleet (`brand check-sessions`), and running a batched human re-login sprint (`brand login-sprint`), see [CHROME_MIGRATION.md](CHROME_MIGRATION.md).
