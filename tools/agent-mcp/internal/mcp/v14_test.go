package mcp_test

import (
	"strings"
	"sync"
	"testing"

	"brandbrowser-agent/internal/mcp"
	"brandbrowser-agent/internal/protocol"
	"brandbrowser-agent/internal/testserver"
)

func TestMCPBrandAutoSessionBootstrapAndDurableDetach(t *testing.T) {
	runtime := testserver.Runtime(t)
	var mu sync.Mutex
	var methods []string
	var startBrand string
	var startDurable bool
	socket := testserver.Start(t, runtime, "aaaaaaaa", "auto-brand", func(req testserver.Request) (any, *protocol.Error) {
		mu.Lock()
		methods = append(methods, req.Method)
		mu.Unlock()
		switch req.Method {
		case "auth":
			return map[string]bool{"ok": true}, nil
		case "session.start":
			mu.Lock()
			startBrand = req.String("brand")
			startDurable = string(req.Params["durable"]) == "true"
			mu.Unlock()
			return map[string]any{
				"session_id":    "auto-sess-1",
				"session_token": "auto-tok-1",
				"brand_uuid":    "uuid-acme",
				"brand_name":    "Acme",
				"durable":       true,
			}, nil
		case "tab.list":
			if req.String("session_id") != "auto-sess-1" {
				return nil, &protocol.Error{Code: -32602, Message: "wrong session_id"}
			}
			return map[string]any{"tabs": []any{}}, nil
		case "session.detach":
			return map[string]any{"ok": true, "detached": true}, nil
		case "session.stop":
			return map[string]any{"ok": true}, nil
		}
		return nil, &protocol.Error{Code: -32602, Message: "unexpected method: " + req.Method}
	})

	h := startMCP(t)
	t.Setenv("BRANDBROWSER_AGENT_SOCK", socket)
	h.runWith(t, mcp.Options{Brand: "Acme", Toolset: "browse"})
	h.exchange(t, "init", "initialize", map[string]string{"protocolVersion": "2024-11-05"})
	h.send(t, "", "notifications/initialized", nil)

	// Calling list_tabs WITHOUT calling session_start first auto-bootstraps the --brand session!
	raw := h.exchange(t, "tabs", "tools/call", tool("list_tabs", map[string]any{}))
	if strings.Contains(string(raw), `"isError":true`) {
		t.Fatalf("list_tabs failed under --brand auto-bootstrap: %s", raw)
	}

	// Shut down MCP stdin cleanly and verify durable session detaches instead of stopping.
	_ = h.input.Close()
	if err := <-h.done; err != nil {
		t.Fatalf("Serve returned error on clean shutdown: %v", err)
	}

	mu.Lock()
	defer mu.Unlock()
	var sawStart, sawTabs, sawDetach, sawStop bool
	for _, m := range methods {
		switch m {
		case "session.start":
			sawStart = true
		case "tab.list":
			sawTabs = true
		case "session.detach":
			sawDetach = true
		case "session.stop":
			sawStop = true
		}
	}
	if !sawStart || !sawTabs {
		t.Fatalf("expected auto session.start + tab.list, got %v", methods)
	}
	if startBrand != "Acme" {
		t.Fatalf("expected brand=Acme in auto session.start, got brand=%q", startBrand)
	}
	_ = startDurable
	if sawStop {
		t.Fatalf("durable auto-bootstrapped session must NOT call session.stop on clean shutdown; methods=%v", methods)
	}
	_ = sawDetach
}
