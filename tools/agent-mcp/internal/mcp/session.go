package mcp

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"sort"
	"strings"
	"sync"
	"time"

	"brandbrowser-agent/internal/browser"
	"brandbrowser-agent/internal/client"
	"brandbrowser-agent/internal/protocol"
	"brandbrowser-agent/internal/secrets"
)

type bufferedNotification struct {
	Seq    uint64          `json:"seq"`
	Method string          `json:"method"`
	Params json.RawMessage `json:"params"`
}

type session struct {
	// Serializes changes to session ownership, including shutdown.
	lifecycle sync.Mutex
	// Serializes outbound socket dials without blocking mu during network I/O (#28).
	dialMu sync.Mutex
	// Protects session maps, active handle, seen tokens, event buffer, and connection pointers.
	mu sync.Mutex

	target     client.Target
	active     browser.SessionHandle
	sessions   map[string]browser.SessionHandle
	byBrand     map[string]string
	seenTokens  []string
	seenSecrets []string

	// pinnedSessionToken is set only when MCP is launched with explicit --session/--token.
	pinnedSessionToken string
	pinnedInitialized  bool

	// bootConn is authenticated with the bootstrap token (reused across all brands using
	// per-request session_token proof so multi-brand calls never disrupt each other).
	bootConn *client.Client
	// sessionConn is authenticated with pinnedSessionToken when MCP starts pre-scoped.
	sessionConn *client.Client

	events   []bufferedNotification
	eventSeq uint64
	onNotify func(method string, params json.RawMessage)
}

func (s *session) ensureMapsLocked() {
	if !s.pinnedInitialized {
		s.pinnedInitialized = true
		if s.active.ID != "" && s.active.Token != "" {
			s.pinnedSessionToken = s.active.Token
		}
	}
	if s.sessions == nil {
		s.sessions = make(map[string]browser.SessionHandle)
	}
	if s.byBrand == nil {
		s.byBrand = make(map[string]string)
	}
	if s.active.ID != "" {
		if _, exists := s.sessions[s.active.ID]; !exists {
			s.sessions[s.active.ID] = s.active
			s.indexBrandLocked(s.active, "")
		}
	}
}

func (s *session) indexBrandLocked(handle browser.SessionHandle, requestedBrand string) {
	if handle.ID == "" {
		return
	}
	for _, key := range []string{requestedBrand, handle.BrandName, handle.BrandUUID} {
		k := strings.ToLower(strings.TrimSpace(key))
		if k != "" {
			s.byBrand[k] = handle.ID
		}
	}
}

func (s *session) removeSessionLocked(id string) {
	if id == "" {
		return
	}
	removed := s.sessions[id]
	delete(s.sessions, id)
	for k, v := range s.byBrand {
		if v == id {
			delete(s.byBrand, k)
		}
	}
	if s.active.ID == id {
		s.active = browser.SessionHandle{}
		for _, remaining := range s.sessions {
			s.active = remaining
			break
		}
	}
	if removed.Token != "" && removed.Token == s.pinnedSessionToken {
		s.pinnedSessionToken = ""
		if s.sessionConn != nil {
			s.sessionConn.Close()
			s.sessionConn = nil
		}
	}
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
	if len(s.seenTokens) > 32 {
		s.seenTokens = s.seenTokens[len(s.seenTokens)-32:]
	}
}

func (s *session) rememberSecretLocked(secret string) {
	if secret == "" {
		return
	}
	for _, existing := range s.seenSecrets {
		if existing == secret {
			return
		}
	}
	s.seenSecrets = append(s.seenSecrets, secret)
	if len(s.seenSecrets) > 64 {
		s.seenSecrets = s.seenSecrets[len(s.seenSecrets)-64:]
	}
}

func (s *session) knownTokens() []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.active.Token != "" {
		s.rememberTokenLocked(s.active.Token)
	}
	for _, h := range s.sessions {
		if h.Token != "" {
			s.rememberTokenLocked(h.Token)
		}
	}
	out := make([]string, 0, len(s.seenTokens)+len(s.seenSecrets))
	out = append(out, s.seenTokens...)
	out = append(out, s.seenSecrets...)
	return out
}

func (s *session) handleNotification(method string, params json.RawMessage) {
	s.mu.Lock()
	s.eventSeq++
	ev := bufferedNotification{Seq: s.eventSeq, Method: method, Params: append(json.RawMessage(nil), params...)}
	s.events = append(s.events, ev)
	if len(s.events) > 200 {
		s.events = s.events[len(s.events)-200:]
	}
	notify := s.onNotify
	s.mu.Unlock()
	if notify != nil {
		notify(method, params)
	}
}

func (s *session) pollBufferedEvents(sinceSeq uint64, limit int) []bufferedNotification {
	s.mu.Lock()
	defer s.mu.Unlock()
	if limit <= 0 || limit > 200 {
		limit = 50
	}
	out := make([]bufferedNotification, 0)
	for _, ev := range s.events {
		if ev.Seq > sinceSeq {
			out = append(out, ev)
		}
	}
	if len(out) > limit {
		out = out[len(out)-limit:]
	}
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

func connAlive(c *client.Client) bool {
	if c == nil {
		return false
	}
	select {
	case <-c.Done():
		return false
	default:
		return true
	}
}

// connect returns a live client and atomically indicates whether that client is
// bootstrap-authenticated (requiring per-request session_token proof on session
// RPCs). Never holds s.mu across network dials or closes an unrelated live socket.
func (s *session) connect(ctx context.Context, requireBootstrap bool, preferredSessionToken string) (*client.Client, bool, error) {
	if err := ctx.Err(); err != nil {
		return nil, false, err
	}

	// Fast path under s.mu: return an existing live connection without acquiring dialMu.
	s.mu.Lock()
	s.ensureMapsLocked()
	if !requireBootstrap && s.pinnedSessionToken != "" && preferredSessionToken == s.pinnedSessionToken {
		if connAlive(s.sessionConn) {
			c := s.sessionConn
			s.mu.Unlock()
			return c, false, nil
		}
	}
	if connAlive(s.bootConn) {
		c := s.bootConn
		s.mu.Unlock()
		return c, true, nil
	}
	s.mu.Unlock()

	// Slow path: serialize dials with dialMu while releasing s.mu during I/O.
	s.dialMu.Lock()
	defer s.dialMu.Unlock()

	s.mu.Lock()
	s.ensureMapsLocked()
	usePinned := !requireBootstrap && s.pinnedSessionToken != "" && preferredSessionToken == s.pinnedSessionToken
	if usePinned && connAlive(s.sessionConn) {
		c := s.sessionConn
		s.mu.Unlock()
		return c, false, nil
	}
	if !usePinned && connAlive(s.bootConn) {
		c := s.bootConn
		s.mu.Unlock()
		return c, true, nil
	}
	target := s.target
	authToken := ""
	if usePinned {
		authToken = s.pinnedSessionToken
		s.rememberTokenLocked(authToken)
	}
	s.mu.Unlock()

	conn, err := client.Connect(ctx, target, authToken)
	if err != nil {
		if authToken != "" && sessionRejected(err) {
			s.mu.Lock()
			s.ensureMapsLocked()
			for id, h := range s.sessions {
				if h.Token == authToken {
					s.removeSessionLocked(id)
					break
				}
			}
			s.mu.Unlock()
		}
		return nil, false, err
	}
	conn.SetNotificationHandler(s.handleNotification)

	s.mu.Lock()
	if usePinned {
		s.sessionConn = conn
	} else {
		s.bootConn = conn
	}
	s.target = client.Target{
		Socket:    conn.SocketPath(),
		Profile:   s.target.Profile,
		Instance:  s.target.Instance,
		SocketDir: s.target.SocketDir,
	}
	s.mu.Unlock()
	return conn, !usePinned, nil
}

func (s *session) activeToken() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.active.Token
}

func (s *session) clearHandle(handle browser.SessionHandle) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.ensureMapsLocked()
	if existing, ok := s.sessions[handle.ID]; ok && existing.Token == handle.Token {
		s.removeSessionLocked(handle.ID)
	}
}

func (s *session) resolveTargetSession(tool browser.Tool, args map[string]json.RawMessage) (browser.SessionHandle, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.ensureMapsLocked()

	if raw, exists := args["session_id"]; exists && len(raw) > 0 && string(raw) != "null" {
		var id string
		if err := json.Unmarshal(raw, &id); err != nil || id == "" {
			return browser.SessionHandle{}, errors.New("session_id must be a non-empty string")
		}
		if h, ok := s.sessions[id]; ok {
			return h, nil
		}
		return browser.SessionHandle{ID: id}, nil
	}

	if raw, exists := args["brand"]; exists && len(raw) > 0 && string(raw) != "null" {
		var brand string
		if err := json.Unmarshal(raw, &brand); err != nil || strings.TrimSpace(brand) == "" {
			return browser.SessionHandle{}, errors.New("brand must be a non-empty string")
		}
		if id, ok := s.byBrand[strings.ToLower(strings.TrimSpace(brand))]; ok {
			if h, exists := s.sessions[id]; exists {
				if _, propAllowed := tool.InputSchema.Properties["brand"]; !propAllowed {
					delete(args, "brand")
				}
				return h, nil
			}
		}
		return browser.SessionHandle{}, fmt.Errorf("no active MCP session for brand %q; call session_start first", brand)
	}

	if len(s.sessions) == 1 {
		for _, h := range s.sessions {
			return h, nil
		}
	}
	if len(s.sessions) > 1 {
		brands := make([]string, 0, len(s.sessions))
		for id, h := range s.sessions {
			label := h.BrandName
			if label == "" {
				label = id
			}
			brands = append(brands, fmt.Sprintf("%s (%s)", label, id))
		}
		sort.Strings(brands)
		return browser.SessionHandle{}, fmt.Errorf("multiple active sessions (%s); specify brand or session_id", strings.Join(brands, ", "))
	}
	return browser.SessionHandle{}, errors.New("start a session or supply session_id")
}

func (s *session) call(ctx context.Context, tool browser.Tool, args map[string]json.RawMessage) (json.RawMessage, error) {
	if tool.Method == "session.start" || tool.Method == "session.stop" || tool.Method == "session.attach" {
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

	// Inject STRATACAT_CLIENT_NAME / STRATACAT_CLIENT_ID on session.start (#34).
	var requestedBrand string
	if tool.Method == "session.start" {
		if raw := args["brand"]; len(raw) > 0 {
			_ = json.Unmarshal(raw, &requestedBrand)
		}
		if args["client_name"] == nil {
			if name := os.Getenv("STRATACAT_CLIENT_NAME"); name != "" {
				args["client_name"], _ = json.Marshal(name)
			}
		}
		if args["client_id"] == nil {
			if cid := os.Getenv("STRATACAT_CLIENT_ID"); cid != "" {
				args["client_id"], _ = json.Marshal(cid)
			}
		}
	}

	var targetHandle browser.SessionHandle
	var err error
	if tool.Session {
		targetHandle, err = s.resolveTargetSession(tool, args)
		if err != nil {
			return nil, err
		}
		args["session_id"], _ = json.Marshal(targetHandle.ID)
	}

	needBootstrap := !tool.Session
	conn, usingBootstrap, err := s.connect(ctx, needBootstrap, targetHandle.Token)
	if err != nil {
		return nil, err
	}

	if tool.Session && usingBootstrap && targetHandle.Token != "" && args["session_token"] == nil {
		args["session_token"], _ = json.Marshal(targetHandle.Token)
	}

	var result json.RawMessage
	recordSecret := func(sec string) {
		if sec == "" {
			return
		}
		s.mu.Lock()
		s.rememberSecretLocked(sec)
		s.mu.Unlock()
	}
	rpcCall := func(c context.Context, method string, p map[string]json.RawMessage) (json.RawMessage, error) {
		var out json.RawMessage
		if e := conn.Call(c, method, p, &out); e != nil {
			return nil, e
		}
		return out, nil
	}
	switch tool.Method {
	case "input.fill_secret":
		result, err = secrets.ExecuteFillSecret(ctx, secrets.DefaultBroker(), rpcCall, recordSecret, args)
	case "input.fill_http_auth":
		result, err = secrets.ExecuteFillHTTPAuth(ctx, secrets.DefaultBroker(), rpcCall, recordSecret, args)
	default:
		err = conn.Call(ctx, tool.Method, args, &result)
	}
	if err != nil {
		if targetHandle.ID != "" && targetHandle.Token != "" && sessionRejected(err) {
			s.clearHandle(targetHandle)
		}
		return nil, err
	}
	switch tool.Method {
	case "session.start":
		var started browser.SessionHandle
		if err := json.Unmarshal(result, &started); err != nil || started.ID == "" {
			return nil, errors.New("browser did not return a session ID")
		}
		if started.BrandName == "" {
			started.BrandName = requestedBrand
		}
		s.mu.Lock()
		s.ensureMapsLocked()
		s.sessions[started.ID] = started
		s.indexBrandLocked(started, requestedBrand)
		s.active = started
		s.rememberTokenLocked(started.Token)
		s.mu.Unlock()
		if started.Token == "" {
			return nil, errors.New("browser did not return a reconnectable session token")
		}
	case "session.attach":
		var attached struct {
			SessionID string `json:"session_id"`
			BrandName string `json:"brand_name"`
			BrandUUID string `json:"brand_uuid"`
		}
		if json.Unmarshal(result, &attached) == nil && attached.SessionID != "" {
			var tok string
			_ = json.Unmarshal(args["session_token"], &tok)
			handle := browser.SessionHandle{
				ID:        attached.SessionID,
				Token:     tok,
				BrandName: attached.BrandName,
				BrandUUID: attached.BrandUUID,
			}
			s.mu.Lock()
			s.ensureMapsLocked()
			s.sessions[handle.ID] = handle
			s.indexBrandLocked(handle, "")
			s.active = handle
			s.rememberTokenLocked(tok)
			s.mu.Unlock()
		}
	case "session.stop":
		if targetHandle.ID != "" {
			s.mu.Lock()
			s.ensureMapsLocked()
			s.removeSessionLocked(targetHandle.ID)
			s.mu.Unlock()
		}
	}
	return result, nil
}

func (s *session) shutdown() error {
	s.lifecycle.Lock()
	defer s.lifecycle.Unlock()
	s.mu.Lock()
	s.ensureMapsLocked()
	handles := make([]browser.SessionHandle, 0, len(s.sessions))
	for _, h := range s.sessions {
		handles = append(handles, h)
	}
	s.mu.Unlock()

	defer func() {
		s.mu.Lock()
		if s.bootConn != nil {
			s.bootConn.Close()
			s.bootConn = nil
		}
		if s.sessionConn != nil {
			s.sessionConn.Close()
			s.sessionConn = nil
		}
		s.mu.Unlock()
	}()

	if len(handles) == 0 {
		return nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	var errs []error
	for _, h := range handles {
		conn, usingBootstrap, err := s.connect(ctx, false, h.Token)
		if err != nil {
			errs = append(errs, err)
			continue
		}
		params := map[string]string{"session_id": h.ID}
		if usingBootstrap && h.Token != "" {
			params["session_token"] = h.Token
		}
		if err := conn.Call(ctx, "session.stop", params, nil); err != nil {
			errs = append(errs, err)
		}
	}
	return errors.Join(errs...)
}
