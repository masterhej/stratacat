# Stratacat Agent Cookbook

Practical recipes for multi-brand automation, file uploads, human handoff, cookie migration, and tracing.

## 1. Declarative Brand Fleet Provisioning

Create a template in `~/.config/stratacat/brand-templates/directory-smb.json`:

```json
{
  "color": "#2563eb",
  "agent": {
    "enabled": true,
    "navigate_allow": ["https://*.example.com"],
    "max_sessions": 2,
    "default_ttl_s": 900
  },
  "locale": {
    "timezone": "America/New_York",
    "accept_language": "en-US,en;q=0.9"
  }
}
```

Apply a fleet specification idempotently (creates missing brands, updates existing ones, never deletes Default Profile):

```bash
export STRATACAT_MANAGEMENT_TOKEN_FILE=/path/to/profile/agent-management.token
stratacat-agent brand apply -f fleet.json --json
```

## 2. Multi-Step Form Submission with `batch_actions` and `fill_secret`

Configure `~/.config/stratacat/secrets.json` (mode `0600`):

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

Fill credentials without exposing passwords to the model:

```bash
stratacat-agent fill-secret "$TAB" @e3 acme/portal --field username
stratacat-agent fill-secret "$TAB" @e4 acme/portal --field password --submit
stratacat-agent wait "$TAB" --any-of '[{"selector":"text=Dashboard"},{"url":"**/mfa**"}]'
```

## 3. Background File Upload (Direct or Drag-and-Drop)

```bash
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
stratacat-agent handoff "$TAB" --reason otp --message "Enter SMS verification code" --wait --timeout-s 300
# After the human clicks "Return to Bot", take a fresh snapshot (old refs are invalidated):
stratacat-agent snapshot "$TAB" --interactive-only --format compact
```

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

## 7. Exporting Cookies Safely Across Brands

```bash
export STRATACAT_MANAGEMENT_TOKEN_FILE=/path/to/profile/agent-management.token
stratacat-agent brand cookies export "Acme Staging" --path /tmp/acme-cookies.json --format json
stratacat-agent brand cookies import "Acme Prod" --path /tmp/acme-cookies.json --overwrite
```

## 8. Inspecting Action Traces

Sessions started with `--trace` record sanitized events and failure screenshots under `<download_root>/<session_id>/traces/`. Generate a standalone CSP-hardened HTML report:

```bash
stratacat-agent trace view ~/.local/share/stratacat/downloads/<brand>/<session>/traces
```
