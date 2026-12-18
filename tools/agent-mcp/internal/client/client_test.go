package client_test

import (
	"context"
	"encoding/json"
	"errors"
	"net"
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

func TestDiscoveryAndAuthentication(t *testing.T) {
	runtimeDir := testserver.Runtime(t)
	auth := make(chan string, 2)
	handler := func(r testserver.Request) (any, *protocol.Error) {
		switch r.Method {
		case "auth":
			auth <- r.String("token")
			return map[string]any{"ok": true, "server_version": "1.0", "capabilities": []string{}}, nil
		case "brands.list":
			return map[string]any{"brands": []string{"example"}}, nil
		}
		return nil, &protocol.Error{Code: -32601, Message: "unexpected method"}
	}
	socket := testserver.Start(t, runtimeDir, "aaaaaaaa", "example", handler)
	other := testserver.Start(t, runtimeDir, "bbbbbbbb", "other", handler)

	if _, err := (client.Target{}).Resolve(); err == nil || !strings.Contains(err.Error(), "multiple live") {
		t.Fatalf("ambiguous discovery = %v", err)
	}
	for _, profile := range []string{"example", "aaaaaaaa"} {
		found, err := (client.Target{Profile: profile}).Resolve()
		if err != nil || found.Address() != socket {
			t.Fatalf("profile discovery returned %+v, %v", found, err)
		}
	}
	if runtime.GOOS != "windows" {
		if err := os.Chmod(strings.TrimSuffix(other, ".sock")+".json", 0644); err != nil {
			t.Fatal(err)
		}
		if _, err := (client.Target{Profile: "other"}).Resolve(); err == nil {
			t.Fatal("discovered a publicly readable token file")
		}
		if err := os.Chmod(filepath.Join(runtimeDir, "bb"), 0755); err != nil {
			t.Fatal(err)
		}
		if _, err := (client.Target{Profile: "example"}).Resolve(); err == nil {
			t.Fatal("discovered a profile in a public socket directory")
		}
		if err := os.Chmod(filepath.Join(runtimeDir, "bb"), 0700); err != nil {
			t.Fatal(err)
		}
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	for _, token := range []string{"", "session-token"} {
		conn, err := client.Connect(ctx, client.Target{Socket: socket}, token)
		if err != nil {
			t.Fatal(err)
		}
		var result struct{ Brands []string }
		err = conn.Call(ctx, "brands.list", nil, &result)
		conn.Close()
		if err != nil || len(result.Brands) != 1 || result.Brands[0] != "example" {
			t.Fatalf("brands.list returned %+v, %v", result, err)
		}
		want := token
		if want == "" {
			want = "bootstrap-token"
		}
		if got := <-auth; got != want {
			t.Errorf("auth token = %q, want %q", got, want)
		}
	}
}

func TestDiscoveryRejectsWrongPeerPID(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("requires SO_PEERCRED")
	}
	dir := testserver.Runtime(t)
	socket := testserver.Start(t, dir, "cccccccc", "wrong-peer", func(testserver.Request) (any, *protocol.Error) {
		return map[string]bool{"ok": true}, nil
	})
	path := strings.TrimSuffix(socket, ".sock") + ".json"
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var record map[string]any
	if err := json.Unmarshal(data, &record); err != nil {
		t.Fatal(err)
	}
	record["pid"] = os.Getppid()
	data, err = json.Marshal(record)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, data, 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := (client.Target{Profile: "wrong-peer"}).Resolve(); err == nil {
		t.Fatal("advertised a socket owned by a different live process")
	}
	if _, err := (client.Target{Socket: socket}).Resolve(); err == nil {
		t.Fatal("resolved an explicit socket owned by a different live process")
	}
	if conn, err := client.Connect(context.Background(), client.Target{Socket: socket}, ""); err == nil {
		conn.Close()
		t.Fatal("authenticated to the wrong socket peer")
	}
}

func TestMultiInstanceAmbiguityListsCandidatesAndInstanceFlag(t *testing.T) {
	runtimeDir := testserver.Runtime(t)
	handler := func(r testserver.Request) (any, *protocol.Error) {
		return map[string]bool{"ok": true}, nil
	}
	sockA := testserver.Start(t, runtimeDir, "11111111", "prof-alpha", handler)
	sockB := testserver.Start(t, runtimeDir, "22222222", "prof-beta", handler)

	// Tag instance_name in the sidecars (#18).
	tagInstance := func(sock, name string) {
		t.Helper()
		if runtime.GOOS == "windows" {
			return
		}
		metaPath := strings.TrimSuffix(sock, ".sock") + ".json"
		raw, err := os.ReadFile(metaPath)
		if err != nil {
			t.Fatal(err)
		}
		var doc map[string]any
		if err := json.Unmarshal(raw, &doc); err != nil {
			t.Fatal(err)
		}
		doc["instance_name"] = name
		encoded, err := json.Marshal(doc)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(metaPath, encoded, 0600); err != nil {
			t.Fatal(err)
		}
	}
	tagInstance(sockA, "work-1")
	tagInstance(sockB, "staging-2")

	_, err := (client.Target{}).Resolve()
	if err == nil {
		t.Fatal("expected ambiguity error with two live instances")
	}
	msg := err.Error()
	if !strings.Contains(msg, "multiple live") || !strings.Contains(msg, "prof-alpha") || !strings.Contains(msg, "prof-beta") {
		t.Fatalf("ambiguity error should list all candidates: %s", msg)
	}
	if runtime.GOOS != "windows" {
		if !strings.Contains(msg, "work-1") || !strings.Contains(msg, "staging-2") {
			t.Fatalf("ambiguity error should list instance names: %s", msg)
		}
		found, err := (client.Target{Instance: "staging-2"}).Resolve()
		if err != nil || found.Address() != sockB {
			t.Fatalf("Resolve(Instance=staging-2) = %+v, %v (want %s)", found, err, sockB)
		}
	}
}

func TestDiscoveryDirsIncludesExplicitAndXDGState(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("unix discovery dir layout")
	}
	stateDir := t.TempDir()
	explicitDir := t.TempDir()
	t.Setenv("XDG_STATE_HOME", stateDir)
	dirs := client.DiscoveryDirs(explicitDir)
	if len(dirs) < 2 || dirs[0] != explicitDir {
		t.Fatalf("DiscoveryDirs(%q) = %v, want explicit first", explicitDir, dirs)
	}
	wantState := filepath.Join(stateDir, "stratacat", "agent")
	foundState := false
	for _, d := range dirs {
		if d == wantState {
			foundState = true
			break
		}
	}
	if !foundState {
		t.Fatalf("DiscoveryDirs missing XDG_STATE_HOME dir %q: %v", wantState, dirs)
	}
}

func TestEarlyNotificationDeliveredAfterSetNotificationHandler(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("unix test socket")
	}
	dir := testserver.Runtime(t)
	sockDir := filepath.Join(dir, "bb")
	if err := os.MkdirAll(sockDir, 0700); err != nil {
		t.Fatal(err)
	}
	sockPath := filepath.Join(sockDir, "early-notify.sock")
	// Start a custom raw JSON-RPC server that sends a notification immediately after auth reply.
	ln, err := net.Listen("unix", sockPath)
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	if err := os.Chmod(sockPath, 0600); err != nil {
		t.Fatal(err)
	}
	go func() {
		for {
			conn, err := ln.Accept()
			if err != nil {
				return
			}
			go func(c net.Conn) {
				defer c.Close()
				scanner := protocol.Scanner(c)
				if !scanner.Scan() {
					return
				}
				var req struct {
					ID uint64 `json:"id"`
				}
				_ = json.Unmarshal(scanner.Bytes(), &req)
				reply, _ := json.Marshal(map[string]any{
					"jsonrpc": "2.0",
					"id":      req.ID,
					"result":  map[string]any{"ok": true},
				})
				_, _ = c.Write(append(reply, '\n'))
				note := []byte(`{"jsonrpc":"2.0","method":"agent.event","params":{"event":"immediate_after_auth","seq":1}}` + "\n")
				_, _ = c.Write(note)
				for scanner.Scan() {
				}
			}(conn)
		}
	}()

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	c, err := client.Connect(ctx, client.Target{Socket: sockPath}, "tok-early")
	if err != nil {
		t.Fatalf("Connect failed: %v", err)
	}
	defer c.Close()

	// Sleep briefly to ensure the reader goroutine has already queued the notification
	// before SetNotificationHandler is installed (#8).
	time.Sleep(30 * time.Millisecond)

	got := make(chan string, 1)
	c.SetNotificationHandler(func(method string, params json.RawMessage) {
		got <- method + ":" + string(params)
	})
	select {
	case msg := <-got:
		if !strings.Contains(msg, "immediate_after_auth") {
			t.Fatalf("unexpected early notification: %s", msg)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("early post-auth notification was dropped before SetNotificationHandler")
	}
}

func TestResolveClientTokenFormatsPermissionsAndPrecedence(t *testing.T) {
	t.Setenv("STRATACAT_CLIENT_TOKEN", "")
	t.Setenv("STRATACAT_CLIENT_TOKEN_FILE", "")

	// Unconfigured returns empty token and nil error.
	tok, err := client.ResolveClientToken("")
	if err != nil || tok != "" {
		t.Fatalf("ResolveClientToken empty = (%q, %v), want (\"\", nil)", tok, err)
	}

	// Env fallback works when file and explicit are unset.
	t.Setenv("STRATACAT_CLIENT_TOKEN", "env-client-tok-123")
	tok, err = client.ResolveClientToken("")
	if err != nil || tok != "env-client-tok-123" {
		t.Fatalf("ResolveClientToken env = (%q, %v), want env-client-tok-123", tok, err)
	}

	tmp := t.TempDir()
	rawFile := filepath.Join(tmp, "bot-raw.token")
	if err := os.WriteFile(rawFile, []byte("file-raw-client-tok-456\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("STRATACAT_CLIENT_TOKEN_FILE", rawFile)
	tok, err = client.ResolveClientToken("")
	if err != nil || tok != "file-raw-client-tok-456" {
		t.Fatalf("ResolveClientToken raw file = (%q, %v), want file-raw-client-tok-456", tok, err)
	}

	// JSON {"token":"..."} format is supported.
	jsonFile := filepath.Join(tmp, "bot.json")
	if err := os.WriteFile(jsonFile, []byte(`{"client_id":"bot-1","token":"file-json-client-tok-789"}`+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("STRATACAT_CLIENT_TOKEN_FILE", jsonFile)
	tok, err = client.ResolveClientToken("")
	if err != nil || tok != "file-json-client-tok-789" {
		t.Fatalf("ResolveClientToken JSON file = (%q, %v), want file-json-client-tok-789", tok, err)
	}

	// Explicit parameter wins over file and env.
	tok, err = client.ResolveClientToken("explicit-client-tok-000")
	if err != nil || tok != "explicit-client-tok-000" {
		t.Fatalf("ResolveClientToken explicit = (%q, %v), want explicit-client-tok-000", tok, err)
	}

	// Missing file fails closed instead of falling back to STRATACAT_CLIENT_TOKEN.
	t.Setenv("STRATACAT_CLIENT_TOKEN_FILE", filepath.Join(tmp, "does-not-exist.token"))
	if _, err := client.ResolveClientToken(""); err == nil {
		t.Fatal("expected missing STRATACAT_CLIENT_TOKEN_FILE to fail closed")
	}

	// Malformed JSON fails closed without leaking token content.
	badJSON := filepath.Join(tmp, "bad.json")
	const secretFragment = "super-secret-bad-json-value"
	if err := os.WriteFile(badJSON, []byte(`{"token":"`+secretFragment), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("STRATACAT_CLIENT_TOKEN_FILE", badJSON)
	if _, err := client.ResolveClientToken(""); err == nil {
		t.Fatal("expected malformed JSON client token file to fail")
	} else if strings.Contains(err.Error(), secretFragment) {
		t.Fatalf("error leaked client token fragment: %v", err)
	}

	// Symlink file is rejected.
	linkPath := filepath.Join(tmp, "link.token")
	if err := os.Symlink(rawFile, linkPath); err != nil {
		if runtime.GOOS != "windows" {
			t.Fatalf("create symlink: %v", err)
		}
	} else {
		t.Setenv("STRATACAT_CLIENT_TOKEN_FILE", linkPath)
		if _, err := client.ResolveClientToken(""); err == nil || !strings.Contains(strings.ToLower(err.Error()), "symlink") {
			t.Fatalf("expected symlink rejection, got: %v", err)
		}
	}

	// World/group-readable mode 0644 is rejected on Unix.
	if runtime.GOOS != "windows" {
		insecureFile := filepath.Join(tmp, "insecure.token")
		if err := os.WriteFile(insecureFile, []byte("should-never-be-read\n"), 0o644); err != nil {
			t.Fatal(err)
		}
		if err := os.Chmod(insecureFile, 0o644); err != nil {
			t.Fatal(err)
		}
		t.Setenv("STRATACAT_CLIENT_TOKEN_FILE", insecureFile)
		if _, err := client.ResolveClientToken(""); err == nil || !strings.Contains(err.Error(), "0600") {
			t.Fatalf("expected 0644 client token file rejection, got: %v", err)
		}
	}
}

func TestConnectClientTokenPrecedenceRequireFlagAndPreAuthHealth(t *testing.T) {
	t.Setenv("STRATACAT_CLIENT_TOKEN", "")
	t.Setenv("STRATACAT_CLIENT_TOKEN_FILE", "")

	runtimeDir := testserver.Runtime(t)
	var mu sync.Mutex
	var gotTokens []string
	var sawHealthWithoutAuth bool
	socket := testserver.Start(t, runtimeDir, "ac1ac1ac", "aclprof", func(r testserver.Request) (any, *protocol.Error) {
		mu.Lock()
		defer mu.Unlock()
		switch r.Method {
		case "auth":
			tok := r.String("token")
			gotTokens = append(gotTokens, tok)
			if tok == "bad-echo-token-999" || tok == "token" {
				return nil, &protocol.Error{
					Code:    -32001,
					Message: "rejected " + tok,
					Data:    json.RawMessage(`{"agent_code":"invalid_token","echo":"` + tok + `"}`),
				}
			}
			return map[string]any{"ok": true}, nil
		case "agent.health":
			sawHealthWithoutAuth = true
			return map[string]any{"ok": true, "browser_version": "128.0-acl", "sessions": 1, "tabs": 2}, nil
		}
		return nil, &protocol.Error{Code: -32601, Message: "unexpected " + r.Method}
	})

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	// 1. Target.ClientToken beats discovery auth_token, and explicit sessionToken beats Target.ClientToken.
	c1, err := client.Connect(ctx, client.Target{Socket: socket, ClientToken: "bot-target-tok"}, "")
	if err != nil {
		t.Fatalf("Connect with Target.ClientToken: %v", err)
	}
	c1.Close()

	c2, err := client.Connect(ctx, client.Target{Socket: socket, ClientToken: "bot-target-tok"}, "explicit-session-tok")
	if err != nil {
		t.Fatalf("Connect with explicit sessionToken: %v", err)
	}
	c2.Close()

	// 2. Auth error echoing client token is scrubbed without corrupting agent_code.
	if _, err := client.Connect(ctx, client.Target{Socket: socket, ClientToken: "bad-echo-token-999"}, ""); err == nil {
		t.Fatal("expected auth failure for bad-echo-token-999")
	} else if strings.Contains(err.Error(), "bad-echo-token-999") {
		t.Fatalf("Connect auth error leaked client token: %v", err)
	}
	if _, err := client.Connect(ctx, client.Target{Socket: socket}, "token"); err == nil {
		t.Fatal("expected auth failure for token")
	} else {
		var rpc *protocol.Error
		if !errors.As(err, &rpc) || rpc.AgentCode() != "invalid_token" {
			t.Fatalf("Connect auth scrubbing corrupted agent_code: err=%v rpc=%+v", err, rpc)
		}
		if strings.Contains(string(rpc.Data), `"echo":"token"`) {
			t.Fatalf("Connect auth error failed to scrub echoed token in data: %s", string(rpc.Data))
		}
	}

	// 3. Patch sidecar with require_client_tokens=true and empty auth_token.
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

		// Without client token -> ErrClientTokenRequired.
		if _, err := client.Connect(ctx, client.Target{Socket: socket}, ""); !errors.Is(err, client.ErrClientTokenRequired) {
			t.Fatalf("expected ErrClientTokenRequired, got: %v", err)
		}

		// Pre-auth ProbeHealth still succeeds without any client token!
		health, err := client.ProbeHealth(ctx, client.Target{Socket: socket})
		if err != nil || !health.OK || health.BrowserVersion != "128.0-acl" {
			t.Fatalf("ProbeHealth = (%+v, %v), want ok=true", health, err)
		}

		// With 0600 STRATACAT_CLIENT_TOKEN_FILE -> Connect succeeds.
		tokFile := filepath.Join(t.TempDir(), "bot.json")
		if err := os.WriteFile(tokFile, []byte(`{"token":"bot-acl-file-tok"}`), 0o600); err != nil {
			t.Fatal(err)
		}
		t.Setenv("STRATACAT_CLIENT_TOKEN_FILE", tokFile)
		c3, err := client.Connect(ctx, client.Target{Socket: socket}, "")
		if err != nil {
			t.Fatalf("Connect with require_client_tokens + token file failed: %v", err)
		}
		c3.Close()
	}

	mu.Lock()
	defer mu.Unlock()
	if len(gotTokens) < 3 || gotTokens[0] != "bot-target-tok" || gotTokens[1] != "explicit-session-tok" {
		t.Fatalf("auth token precedence = %v", gotTokens)
	}
	if runtime.GOOS != "windows" && !sawHealthWithoutAuth {
		t.Fatal("expected ProbeHealth to reach agent.health pre-auth")
	}
}
