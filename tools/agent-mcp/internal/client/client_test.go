package client_test

import (
	"context"
	"encoding/json"
	"net"
	"os"
	"path/filepath"
	"runtime"
	"strings"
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
