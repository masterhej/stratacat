# Stratacat agent

This standalone Go 1.22 module builds `stratacat-agent` with the standard library. Enable agent access in Stratacat and allow the target profile before starting a session.

```sh
go build -C tools/agent-mcp -o stratacat-agent ./cmd/brandbrowser-agent
tools/agent-mcp/stratacat-agent discover
tools/agent-mcp/stratacat-agent --profile Work session start "Example Profile"
tools/agent-mcp/stratacat-agent open --block-media https://example.com
tools/agent-mcp/stratacat-agent extract --tab TAB_ID --mode markdown --max-chars 12000
tools/agent-mcp/stratacat-agent fetch --tab TAB_ID https://example.com/api --cache no-cache --response-type json
tools/agent-mcp/stratacat-agent batch --tab TAB_ID --steps '[{"action":"click","ref":"@f0e1"},{"action":"fill","ref":"@f0e2","text":"hello"}]' --snapshot-after
tools/agent-mcp/stratacat-agent snapshot --tab TAB_ID --format compact --max-nodes 500
tools/agent-mcp/stratacat-agent click --tab TAB_ID --ref ELEMENT_REF
tools/agent-mcp/stratacat-agent screenshot --tab TAB_ID -o screenshot.png
tools/agent-mcp/stratacat-agent release --tab TAB_ID
tools/agent-mcp/stratacat-agent session stop
```

Use `stratacat-agent mcp` as the command for a local MCP stdio server. Call `session_start` once to reuse its session across tools. The server stops its active session when stdin closes or the process receives SIGINT or SIGTERM. It exposes 51 tools.

For token-efficient, cookie/cache-aware browsing, prefer `observe` for a compact structured page overview, `extract` for page content, and `brand_fetch` (`fetch` in the CLI) for requests that need the tab's browser cookies or cache. Use `snapshot` with `format: "compact"` and `max_nodes` when element references are needed, and `batch_actions` (`batch` in the CLI) to combine multi-step interactions into one call. `open_tab` accepts `block_media` to reduce bandwidth. Use `release_tab` (`release` in the CLI) to return a user-shared tab without closing it; use `close_tab` only for agent-owned tabs that should be closed.

On Linux and macOS, the agent discovers live authenticated UNIX sockets in `$XDG_STATE_HOME/stratacat/agent` (`~/.local/state/stratacat/agent`), `$XDG_RUNTIME_DIR/bb`, and `/tmp/bb-<uid>`. On Windows, it discovers authenticated IPv4 loopback TCP endpoint descriptors in the user's local app data runtime directory. Use `--profile` when more than one browser profile is live. Use `--socket` or `STRATACAT_AGENT_SOCK` (`BRANDBROWSER_AGENT_SOCK` is still accepted) to select a socket or endpoint path directly. `--json` prints compact JSON. Run any command with `--help` for flags and use `--flag=false` for an explicit boolean false. Repeat array flags such as `upload --path file1 --path file2` or pass a JSON array. Batch actions have a 60-second overall deadline by default. Set `--timeout-ms` to a value from 1 to 120000 to change it. `batch --steps` accepts a JSON array of objects (or repeated JSON object flags), and `fetch --headers` accepts a JSON object.

CLI session starts save the socket, session ID, and reconnect token to a mode-0600 file at `$XDG_CACHE_HOME/stratacat-agent/session.json` or `~/.cache/stratacat-agent/session.json`. Use `--no-cache` to disable persistence and `--session` and `--token` (or `STRATACAT_SESSION` and `STRATACAT_SESSION_TOKEN`; `BRANDBROWSER_SESSION` and `BRANDBROWSER_SESSION_TOKEN` remain accepted) to supply a handle explicitly.

The browser can call the same file broker through the CLI to stage uploads within the profile's configured root (using `openat2` on Linux amd64/arm64, plus native staging implementations on macOS and Windows). Staging defaults to a limit of 256 MiB per file. Use `--max-bytes` to override that cap.

```sh
stratacat-agent stage-file --root /path/to/upload-root --path nested/file.txt --dest /path/to/staging
```
