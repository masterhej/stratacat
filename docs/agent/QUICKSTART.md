# Stratacat Agent Quickstart

Run Stratacat as a multi-brand, background-controllable browser for local AI agents in under 5 minutes.

## 1. Launch Stratacat with Agent Runtime Enabled

### Interactive desktop mode (human + agent sharing the same browser)

```bash
stratacat --agent
```

### Headless daemon mode (CI, servers, systemd)

```bash
stratacat --headless --agent
```

To enable Tier-3 headless brand management (`brand create`, `brand cookies`, `catalog backup`):

```bash
stratacat --headless --agent --agent-management
# Stratacat generates a mode 0600 management token at <profile-dir>/agent-management.token
```

Verify the socket and runtime are ready:

```bash
stratacat-agent health --json
stratacat-agent info --json
```

## 2. Enable Agent Access on a Brand Profile

Agent access is disabled by default on every brand profile.

- **Via UI:** Open the Brand Editor for your profile, enable **Allow background agent sessions**, and add allowed origin patterns (for example, `https://*.example.com`).
- **Via Tier-3 management CLI:**

```bash
export STRATACAT_MANAGEMENT_TOKEN_FILE=/path/to/profile/agent-management.token
stratacat-agent brand create \
  --name "Acme Local" \
  --agent '{"enabled":true,"navigate_allow":["https://*.example.com"],"max_sessions_per_brand":4}'
```

Update the agent policy on an existing brand with `brand update`. Shorthand flags are merged into the patch, and `--patch` or `--from-file` can be used for larger changes:

```bash
stratacat-agent brand update "Acme Local" \
  --agent '{"enabled":true,"navigate_allow":["https://*.example.com","https://portal.example.com"],"max_sessions_per_brand":4}'
```

## 3. Start a Session and Take Your First Actions

```bash
# List agent-enabled profiles
stratacat-agent brands --json

# Start an isolated agent session (token is cached automatically, never echoed)
stratacat-agent session start --brand "Acme Local" --client-name "cli-demo" --purpose "Check dashboard"

# Open a background tab and capture a compact accessibility snapshot
TAB=$(stratacat-agent open https://example.com --json | jq -r '.tab_id')
stratacat-agent snapshot "$TAB" --interactive-only --format compact

# Interact using short @e refs from the snapshot
stratacat-agent click "$TAB" @e1
stratacat-agent wait "$TAB" --network-idle-ms 500 --timeout-ms 15000

# Extract clean text or structured JSON
stratacat-agent extract "$TAB" --mode markdown --max-chars 6000

# Clean up the session
stratacat-agent session stop
```

## 4. Run as an MCP Server

```bash
stratacat-agent mcp
```

See [MCP_CONFIG.md](./MCP_CONFIG.md) for Claude Code, Codex, Cursor, and Windsurf configuration snippets, [TOOLS.md](./TOOLS.md) for the complete generated tool reference, and [ERRORS.md](./ERRORS.md) for every error code and CLI exit status.
