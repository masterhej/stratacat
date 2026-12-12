package mcp

import (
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
