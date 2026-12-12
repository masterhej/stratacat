# Stratacat MCP Server Configuration

`stratacat-agent mcp` speaks Model Context Protocol (MCP `2024-11-05` and `2025-11-25`) over stdio. It supports multi-brand routing in a single MCP server instance, structured error payloads, automatic token scrubbing, and local secret injection via `fill_secret`.

## Prerequisites

1. Stratacat is installed with its version-locked `stratacat-agent` binary (`/usr/bin/stratacat-agent`).
2. Stratacat is running with `--agent` (or via the bundled systemd user service `packaging/systemd/stratacat-agentd.service`).

## Claude Code (`~/.claude.json` or `.mcp.json`)

```json
{
  "mcpServers": {
    "stratacat": {
      "command": "stratacat-agent",
      "args": ["mcp"],
      "env": {
        "STRATACAT_CLIENT_NAME": "claude-code",
        "STRATACAT_SECRETS_FILE": "/home/YOUR_USER/.config/stratacat/secrets.json"
      }
    }
  }
}
```

## OpenAI Codex CLI (`~/.codex/config.toml`)

```toml
[mcp_servers.stratacat]
command = "stratacat-agent"
args = ["mcp"]

[mcp_servers.stratacat.env]
STRATACAT_CLIENT_NAME = "codex"
STRATACAT_SECRETS_FILE = "/home/YOUR_USER/.config/stratacat/secrets.json"
```

## Cursor (`.cursor/mcp.json`)

```json
{
  "mcpServers": {
    "stratacat": {
      "command": "stratacat-agent",
      "args": ["mcp"],
      "env": {
        "STRATACAT_CLIENT_NAME": "cursor"
      }
    }
  }
}
```

## Windsurf (`~/.codeium/windsurf/mcp_config.json`)

```json
{
  "mcpServers": {
    "stratacat": {
      "command": "stratacat-agent",
      "args": ["mcp"],
      "env": {
        "STRATACAT_CLIENT_NAME": "windsurf"
      }
    }
  }
}
```

## Multi-Instance Targeting

When running multiple Stratacat profiles simultaneously (for example desktop and headless), target a specific browser instance using environment variables or CLI flags:

- `STRATACAT_AGENT_SOCK`: explicit Unix socket path (takes highest precedence).
- `STRATACAT_INSTANCE`: instance name passed to `stratacat --agent-instance <name>`.
- `STRATACAT_AGENT_SOCKET_DIR`: override directory for socket discovery.

## Multi-Brand Sessions in One MCP Server

A single `stratacat-agent mcp` process can manage concurrent sessions across multiple brands. Pass `brand` or `session_id` on any session-scoped tool call to target a specific brand without restarting the MCP server.
