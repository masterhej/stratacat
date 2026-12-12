package mcp

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"testing"

	"brandbrowser-agent/internal/browser"
	"brandbrowser-agent/internal/client"
	"brandbrowser-agent/internal/protocol"
	"brandbrowser-agent/internal/testserver"
)

func TestDefinitiveSessionRejection(t *testing.T) {
	for _, code := range []string{"session_not_found", "unauthorized", "invalid_session_token", "invalid_token"} {
		t.Run(code, func(t *testing.T) {
			authFailed := code == "invalid_token"
			socket := testserver.Start(t, testserver.Runtime(t), "abcdef12", "test", func(r testserver.Request) (any, *protocol.Error) {
				if r.Method == "auth" && !authFailed {
					return map[string]bool{"ok": true}, nil
				}
				data, _ := json.Marshal(map[string]string{"agent_code": code})
				return nil, &protocol.Error{Code: -32001, Message: "rejected", Data: data}
			})
			s := session{target: client.Target{Socket: socket}, active: browser.SessionHandle{ID: "job", Token: "token"}}
			defer s.shutdown()
			status, _ := browser.Lookup("session_status")
			if !authFailed {
				_, err := s.call(context.Background(), status, map[string]json.RawMessage{"session_id": json.RawMessage(`"other"`)})
				if err == nil || s.active.ID != "job" || s.bootConn == nil {
					t.Fatal("unrelated rejection changed active session")
				}
			}
			if _, err := s.call(context.Background(), status, map[string]json.RawMessage{}); err == nil ||
				s.active.ID != "" || s.sessionConn != nil {
				t.Fatal("rejected handle survived")
			}
		})
	}
	if sessionRejected(errors.New("EOF")) {
		t.Fatal("transport error classified as definitive")
	}
}

func TestSessionEventsPollBrandIsolationAndShutdownBlocksConnect(t *testing.T) {
	socket := testserver.Start(t, testserver.Runtime(t), "deadbeef", "iso", func(r testserver.Request) (any, *protocol.Error) {
		switch r.Method {
		case "auth":
			return map[string]bool{"ok": true}, nil
		case "session.stop":
			return map[string]bool{"ok": true}, nil
		}
		return nil, &protocol.Error{Code: -32602, Message: "unexpected"}
	})
	s := session{
		target: client.Target{Socket: socket},
		sessions: map[string]browser.SessionHandle{
			"sess-a": {ID: "sess-a", Token: "tok-a", BrandName: "BrandA"},
			"sess-b": {ID: "sess-b", Token: "tok-b", BrandName: "BrandB"},
		},
		active: browser.SessionHandle{ID: "sess-a", Token: "tok-a", BrandName: "BrandA"},
	}

	// Emit notifications for sess-a and sess-b plus an untagged notification.
	s.handleNotificationForSession("", "agent.event", json.RawMessage(`{"session_id":"sess-a","event":"a1"}`))
	s.handleNotificationForSession("", "agent.event", json.RawMessage(`{"session_id":"sess-b","event":"b1"}`))
	s.handleNotificationForSession("", "agent.event", json.RawMessage(`{"event":"untagged-multi"}`))

	pollTool, _ := browser.Lookup("events_poll")
	rawA, err := s.call(context.Background(), pollTool, map[string]json.RawMessage{"session_id": json.RawMessage(`"sess-a"`)})
	if err != nil {
		t.Fatalf("events_poll sess-a failed: %v", err)
	}
	if !bytes.Contains(rawA, []byte(`"a1"`)) || bytes.Contains(rawA, []byte(`"b1"`)) || bytes.Contains(rawA, []byte(`"untagged-multi"`)) {
		t.Fatalf("events_poll sess-a leaked cross-brand or untagged events: %s", rawA)
	}
	rawB, err := s.call(context.Background(), pollTool, map[string]json.RawMessage{"session_id": json.RawMessage(`"sess-b"`)})
	if err != nil {
		t.Fatalf("events_poll sess-b failed: %v", err)
	}
	if !bytes.Contains(rawB, []byte(`"b1"`)) || bytes.Contains(rawB, []byte(`"a1"`)) {
		t.Fatalf("events_poll sess-b leaked cross-brand events: %s", rawB)
	}

	if err := s.shutdown(); err != nil {
		t.Fatalf("shutdown failed: %v", err)
	}
	// After shutdown, connect() MUST fail closed and never store/leak a new connection (#7).
	if _, _, err := s.connect(context.Background(), true, ""); err == nil {
		t.Fatal("connect succeeded after shutdown")
	}
	s.mu.Lock()
	leaked := s.bootConn != nil || s.sessionConn != nil
	s.mu.Unlock()
	if leaked {
		t.Fatal("shutdown left or leaked a live connection")
	}
}
