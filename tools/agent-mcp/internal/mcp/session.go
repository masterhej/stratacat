package mcp

import (
	"context"
	"encoding/json"
	"errors"
	"sync"
	"time"

	"brandbrowser-agent/internal/browser"
	"brandbrowser-agent/internal/client"
	"brandbrowser-agent/internal/protocol"
)

type session struct {
	// Serializes changes to session ownership, including shutdown.
	lifecycle sync.Mutex
	// Protects the active handle, seen tokens, and connection, independently of browser calls.
	mu         sync.Mutex
	target     client.Target
	active     browser.SessionHandle
	seenTokens []string
	conn       *client.Client
}

func (s *session) rememberTokenLocked(token string) {
	if token == "" {
		return
	}
	for _, existing := range s.seenTokens {
		if existing == token {
			return
		}
	}
	s.seenTokens = append(s.seenTokens, token)
	if len(s.seenTokens) > 16 {
		s.seenTokens = s.seenTokens[len(s.seenTokens)-16:]
	}
}

func (s *session) knownTokens() []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.active.Token != "" {
		s.rememberTokenLocked(s.active.Token)
	}
	out := make([]string, len(s.seenTokens))
	copy(out, s.seenTokens)
	return out
}

func sessionRejected(err error) bool {
	var rpc *protocol.Error
	if !errors.As(err, &rpc) {
		return false
	}
	switch rpc.AgentCode() {
	case "session_not_found", "invalid_session_token", "unauthorized", "invalid_token":
		return true
	}
	return false
}

func (s *session) connect(ctx context.Context) (*client.Client, browser.SessionHandle, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := ctx.Err(); err != nil {
		return nil, s.active, err
	}
	if s.conn != nil {
		select {
		case <-s.conn.Done():
			s.conn = nil
		default:
			return s.conn, s.active, nil
		}
	}
	if s.active.Token != "" {
		s.rememberTokenLocked(s.active.Token)
	}
	conn, err := client.Connect(ctx, s.target, s.active.Token)
	if err != nil {
		if s.active.Token != "" && sessionRejected(err) {
			s.active = browser.SessionHandle{}
		}
		return nil, s.active, err
	}
	s.conn = conn
	s.target = client.Target{Socket: conn.SocketPath()}
	return conn, s.active, nil
}

func (s *session) activeToken() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.active.Token
}

func (s *session) clearHandle(active browser.SessionHandle) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.active == active {
		s.active = browser.SessionHandle{}
		if s.conn != nil {
			s.conn.Close()
			s.conn = nil
		}
	}
}

func (s *session) call(ctx context.Context, tool browser.Tool, args map[string]json.RawMessage) (json.RawMessage, error) {
	if tool.Method == "session.start" || tool.Method == "session.stop" {
		s.lifecycle.Lock()
		defer s.lifecycle.Unlock()
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		// Finish session transitions during shutdown so cleanup sees the
		// resulting handle even if stdin closes while a start is in flight.
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
		defer cancel()
	}
	conn, active, err := s.connect(ctx)
	if err != nil {
		return nil, err
	}
	var id string
	if tool.Session {
		id = active.ID
		if raw, exists := args["session_id"]; exists {
			if err := json.Unmarshal(raw, &id); err != nil || string(raw) == "null" {
				return nil, errors.New("session_id must be a string")
			}
		}
		if id == "" {
			return nil, errors.New("start a session or supply session_id")
		}
		args["session_id"], _ = json.Marshal(id)
	}

	if tool.Method == "session.start" && active.ID != "" {
		return nil, errors.New("stop the active session before starting another")
	}
	var result json.RawMessage
	if err := conn.Call(ctx, tool.Method, args, &result); err != nil {
		if id != "" && id == active.ID && sessionRejected(err) {
			s.clearHandle(active)
		}
		return nil, err
	}
	switch tool.Method {
	case "session.start":
		var started browser.SessionHandle
		if err := json.Unmarshal(result, &started); err != nil || started.ID == "" {
			return nil, errors.New("browser did not return a session ID")
		}
		s.mu.Lock()
		s.active = started
		s.rememberTokenLocked(started.Token)
		s.mu.Unlock()
		if started.Token == "" {
			return nil, errors.New("browser did not return a reconnectable session token")
		}
	case "session.stop":
		if id == active.ID {
			s.clearHandle(active)
		}
	}
	return result, nil
}

func (s *session) shutdown() error {
	s.lifecycle.Lock()
	defer s.lifecycle.Unlock()
	s.mu.Lock()
	id := s.active.ID
	conn := s.conn
	s.mu.Unlock()
	if conn != nil {
		defer conn.Close()
	}
	if id == "" {
		return nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	conn, _, err := s.connect(ctx)
	if err != nil {
		return err
	}
	defer conn.Close()
	return conn.Call(ctx, "session.stop", map[string]string{"session_id": id}, nil)
}
