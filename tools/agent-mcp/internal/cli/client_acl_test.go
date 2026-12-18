package cli

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"brandbrowser-agent/internal/client"
	"brandbrowser-agent/internal/protocol"
	"brandbrowser-agent/internal/testserver"
)

func TestClientACLTokenFilesEnforcementAndScrubbing(t *testing.T) {
	runtimeDir := testserver.Runtime(t)
	t.Setenv("STRATACAT_SESSION", "")
	t.Setenv("STRATACAT_SESSION_TOKEN", "")
	t.Setenv("STRATACAT_CLIENT_TOKEN", "")
	t.Setenv("STRATACAT_CLIENT_TOKEN_FILE", "")

	const (
		rawBotToken  = "bot-raw-acl-token-abcdef012345"
		jsonBotToken = "bot-json-acl-token-67890fedcba"
		badBotToken  = "bot-rejected-secret-token-99999"
	)

	var mu sync.Mutex
	var authTokens []string
	var serverHits int
	socket := testserver.Start(t, runtimeDir, "ac1c1001", "aclicli", func(r testserver.Request) (any, *protocol.Error) {
		mu.Lock()
		defer mu.Unlock()
		serverHits++
		switch r.Method {
		case "auth":
			tok := r.String("token")
			authTokens = append(authTokens, tok)
			if tok == rawBotToken || tok == jsonBotToken {
				return map[string]bool{"ok": true}, nil
			}
			return nil, &protocol.Error{
				Code:    -32001,
				Message: "invalid client token " + tok,
				Data:    json.RawMessage(`{"agent_code":"invalid_token","echo":"` + tok + `"}`),
			}
		case "brands.list":
			return map[string]any{
				"brands": []map[string]any{
					{"uuid": "u-acme", "name": "Acme Corp", "slug": "acme-corp"},
				},
			}, nil
		}
		return nil, &protocol.Error{Code: -32601, Message: "unexpected " + r.Method}
	})

	// Patch sidecar to advertise require_client_tokens=true and remove bootstrap auth_token.
	if runtime.GOOS != "windows" {
		metaPath := strings.TrimSuffix(socket, ".sock") + ".json"
		raw, err := os.ReadFile(metaPath)
		if err != nil {
			t.Fatal(err)
		}
		var doc map[string]any
		if err := json.Unmarshal(raw, &doc); err != nil {
			t.Fatal(err)
		}
		doc["require_client_tokens"] = true
		delete(doc, "auth_token")
		encoded, err := json.Marshal(doc)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(metaPath, encoded, 0o600); err != nil {
			t.Fatal(err)
		}
	}

	tmp := t.TempDir()
	rawFile := filepath.Join(tmp, "bot-raw.token")
	if err := os.WriteFile(rawFile, []byte(rawBotToken+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	jsonFile := filepath.Join(tmp, "bot.json")
	if err := os.WriteFile(jsonFile, []byte(`{"token":"`+jsonBotToken+`"}`+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	// 1. Insecure 0644 file and symlink must be rejected before hitting the server.
	if runtime.GOOS != "windows" {
		insecureFile := filepath.Join(tmp, "world.token")
		if err := os.WriteFile(insecureFile, []byte(rawBotToken+"\n"), 0o644); err != nil {
			t.Fatal(err)
		}
		if err := os.Chmod(insecureFile, 0o644); err != nil {
			t.Fatal(err)
		}
		t.Setenv("STRATACAT_CLIENT_TOKEN_FILE", insecureFile)
		var out, errOut bytes.Buffer
		if code := Run(context.Background(), []string{"--socket", socket, "--json", "brands"}, strings.NewReader(""), &out, &errOut); code == 0 {
			t.Fatalf("expected 0644 client token file to fail, stdout=%s", out.String())
		}
		if strings.Contains(errOut.String(), rawBotToken) {
			t.Fatalf("0644 rejection leaked token: %s", errOut.String())
		}

		symFile := filepath.Join(tmp, "link.token")
		if err := os.Symlink(rawFile, symFile); err != nil {
			t.Fatal(err)
		}
		t.Setenv("STRATACAT_CLIENT_TOKEN_FILE", symFile)
		out.Reset()
		errOut.Reset()
		if code := Run(context.Background(), []string{"--socket", socket, "--json", "brands"}, strings.NewReader(""), &out, &errOut); code == 0 {
			t.Fatalf("expected symlink client token file to fail, stdout=%s", out.String())
		}

		// Missing token with require_client_tokens=true fails closed before hitting server.
		t.Setenv("STRATACAT_CLIENT_TOKEN_FILE", "")
		out.Reset()
		errOut.Reset()
		if code := Run(context.Background(), []string{"--socket", socket, "--json", "brands"}, strings.NewReader(""), &out, &errOut); code == 0 {
			t.Fatalf("expected require_client_tokens enforcement to fail without token, stdout=%s", out.String())
		}
		if !strings.Contains(errOut.String(), "STRATACAT_CLIENT_TOKEN_FILE") {
			t.Fatalf("missing actionable error message for require_client_tokens: %s", errOut.String())
		}

		mu.Lock()
		hits := serverHits
		mu.Unlock()
		if hits != 0 {
			t.Fatalf("unsafe/missing client token attempts reached server %d times", hits)
		}
	}

	// 2. Rejected client token is scrubbed from auth errors.
	t.Setenv("STRATACAT_CLIENT_TOKEN_FILE", "")
	t.Setenv("STRATACAT_CLIENT_TOKEN", badBotToken)
	var badOut, badErr bytes.Buffer
	if code := Run(context.Background(), []string{"--socket", socket, "--json", "brands"}, strings.NewReader(""), &badOut, &badErr); code == 0 {
		t.Fatal("expected rejected client token to fail")
	}
	if strings.Contains(badErr.String(), badBotToken) {
		t.Fatalf("auth error leaked rejected client token: %s", badErr.String())
	}

	// 3. Valid 0600 raw token file succeeds.
	t.Setenv("STRATACAT_CLIENT_TOKEN", "")
	t.Setenv("STRATACAT_CLIENT_TOKEN_FILE", rawFile)
	var rawOut, rawErr bytes.Buffer
	if code := Run(context.Background(), []string{"--socket", socket, "--json", "brands"}, strings.NewReader(""), &rawOut, &rawErr); code != 0 {
		t.Fatalf("raw token file brands failed (exit %d): %s", code, rawErr.String())
	}
	if !strings.Contains(rawOut.String(), "Acme Corp") {
		t.Fatalf("raw token file brands output = %s", rawOut.String())
	}

	// 4. Valid 0600 JSON {"token":"..."} file succeeds.
	t.Setenv("STRATACAT_CLIENT_TOKEN_FILE", jsonFile)
	var jsonOut, jsonErr bytes.Buffer
	if code := Run(context.Background(), []string{"--socket", socket, "--json", "brands"}, strings.NewReader(""), &jsonOut, &jsonErr); code != 0 {
		t.Fatalf("json token file brands failed (exit %d): %s", code, jsonErr.String())
	}
	if !strings.Contains(jsonOut.String(), "Acme Corp") {
		t.Fatalf("json token file brands output = %s", jsonOut.String())
	}

	// 5. Verify Discovery.RequireClientTokens is decoded cleanly.
	if runtime.GOOS != "windows" {
		d, err := (client.Target{Socket: socket}).Resolve()
		if err != nil || !d.RequireClientTokens {
			t.Fatalf("Resolve() = (%+v, %v), want RequireClientTokens=true", d, err)
		}
	}

	mu.Lock()
	defer mu.Unlock()
	foundRaw, foundJSON := false, false
	for _, tok := range authTokens {
		if tok == rawBotToken {
			foundRaw = true
		}
		if tok == jsonBotToken {
			foundJSON = true
		}
	}
	if !foundRaw || !foundJSON {
		t.Fatalf("expected both raw and JSON client tokens in auth calls, got %v", authTokens)
	}
}

func TestCLIMCPHardLockedBrandAndClientTokenScrubbing(t *testing.T) {
	runtimeDir := testserver.Runtime(t)
	const botToken = "bot-mcp-locked-token-zyx987654"
	tokFile := filepath.Join(t.TempDir(), "mcp-bot.json")
	if err := os.WriteFile(tokFile, []byte(`{"token":"`+botToken+`"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("STRATACAT_CLIENT_TOKEN", "")
	t.Setenv("STRATACAT_CLIENT_TOKEN_FILE", tokFile)
	t.Setenv("STRATACAT_SESSION", "")
	t.Setenv("STRATACAT_SESSION_TOKEN", "")

	var mu sync.Mutex
	var sawStartBrands []string
	socket := testserver.Start(t, runtimeDir, "ac1c1002", "aclmcp", func(r testserver.Request) (any, *protocol.Error) {
		mu.Lock()
		defer mu.Unlock()
		switch r.Method {
		case "auth":
			if r.String("token") != botToken {
				return nil, &protocol.Error{Code: -32001, Message: "bad client token"}
			}
			return map[string]bool{"ok": true}, nil
		case "brands.list":
			return map[string]any{
				"brands": []map[string]any{
					{"uuid": "uuid-alpha", "name": "Alpha Brand", "slug": "alpha-brand", "note": "secret " + botToken},
					{"uuid": "uuid-beta", "name": "Beta Brand", "slug": "beta-brand"},
				},
			}, nil
		case "session.start":
			sawStartBrands = append(sawStartBrands, r.String("brand"))
			return map[string]any{
				"session_id":    "sess-alpha",
				"session_token": "sess-tok-alpha",
				"brand_name":    "Alpha Brand",
				"brand_uuid":    "uuid-alpha",
			}, nil
		case "session.stop":
			return map[string]bool{"ok": true}, nil
		}
		return nil, &protocol.Error{Code: -32601, Message: "unexpected " + r.Method}
	})

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	inReader, inWriter := io.Pipe()
	var outBuf, errBuf bytes.Buffer
	done := make(chan int, 1)
	go func() {
		done <- Run(ctx, []string{"mcp", "--brand", "alpha-brand", "--socket", socket}, inReader, &outBuf, &errBuf)
	}()

	enc := json.NewEncoder(inWriter)
	reqs := []map[string]any{
		{"jsonrpc": "2.0", "id": "init", "method": "initialize", "params": map[string]any{"protocolVersion": "2025-11-25"}},
		{"jsonrpc": "2.0", "id": "list", "method": "tools/call", "params": map[string]any{"name": "list_brands", "arguments": map[string]any{}}},
		{"jsonrpc": "2.0", "id": "deny", "method": "tools/call", "params": map[string]any{"name": "session_start", "arguments": map[string]any{"brand": "beta-brand"}}},
		{"jsonrpc": "2.0", "id": "allow", "method": "tools/call", "params": map[string]any{"name": "session_start", "arguments": map[string]any{"brand": "alpha-brand"}}},
	}
	for _, req := range reqs {
		if err := enc.Encode(req); err != nil {
			t.Fatal(err)
		}
	}
	inWriter.Close()

	code := <-done
	if code != 0 {
		t.Fatalf("cli mcp --brand exit=%d stderr=%q", code, errBuf.String())
	}

	output := outBuf.String()
	if strings.Contains(output, botToken) {
		t.Fatalf("MCP output leaked client token: %s", output)
	}
	if strings.Contains(output, "Beta Brand") || strings.Contains(output, "uuid-beta") {
		t.Fatalf("MCP --brand list_brands leaked other brand: %s", output)
	}
	if !strings.Contains(output, "Alpha Brand") {
		t.Fatalf("MCP --brand list_brands missing allowed brand: %s", output)
	}
	if !strings.Contains(output, "unauthorized_scope") || !strings.Contains(output, "MCP server is locked to brand") {
		t.Fatalf("MCP --brand did not reject cross-brand session_start: %s", output)
	}

	mu.Lock()
	defer mu.Unlock()
	if len(sawStartBrands) != 1 || sawStartBrands[0] != "alpha-brand" {
		t.Fatalf("browser saw session.start brands = %v, want [alpha-brand]", sawStartBrands)
	}
}

func TestCLIHealthProbeSucceedsWithoutClientToken(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("unix sidecar require_client_tokens test")
	}
	runtimeDir := testserver.Runtime(t)
	t.Setenv("STRATACAT_SESSION", "")
	t.Setenv("STRATACAT_SESSION_TOKEN", "")
	t.Setenv("STRATACAT_CLIENT_TOKEN", "")
	t.Setenv("STRATACAT_CLIENT_TOKEN_FILE", "")

	socket := testserver.Start(t, runtimeDir, "ac1c1003", "aclhealth", func(r testserver.Request) (any, *protocol.Error) {
		switch r.Method {
		case "agent.health":
			return map[string]any{"ok": true, "version": "1.6.1", "browser_version": "153.0"}, nil
		}
		return nil, &protocol.Error{Code: -32601, Message: "unexpected " + r.Method}
	})

	metaPath := strings.TrimSuffix(socket, ".sock") + ".json"
	raw, err := os.ReadFile(metaPath)
	if err != nil {
		t.Fatal(err)
	}
	var doc map[string]any
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatal(err)
	}
	doc["require_client_tokens"] = true
	delete(doc, "auth_token")
	encoded, err := json.Marshal(doc)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(metaPath, encoded, 0o600); err != nil {
		t.Fatal(err)
	}

	for _, cmd := range []string{"health", "status"} {
		var out, errOut bytes.Buffer
		if code := Run(context.Background(), []string{"--socket", socket, "--json", cmd}, strings.NewReader(""), &out, &errOut); code != 0 {
			t.Fatalf("expected pre-auth %s probe to succeed under require_client_tokens=true, exit=%d stderr=%s", cmd, code, errOut.String())
		}
		var doc struct {
			OK             bool   `json:"ok"`
			Version        string `json:"version"`
			BrowserVersion string `json:"browser_version"`
		}
		if err := json.Unmarshal(out.Bytes(), &doc); err != nil {
			t.Fatalf("invalid %s JSON %q: %v", cmd, out.String(), err)
		}
		if !doc.OK || doc.Version != "1.6.1" || doc.BrowserVersion != "153.0" {
			t.Fatalf("unexpected %s output: %+v (raw=%s)", cmd, doc, out.String())
		}
	}
}
