package mcp

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"runtime"
	"sort"
	"strconv"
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

	target      client.Target
	active      browser.SessionHandle
	sessions    map[string]browser.SessionHandle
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
	// mgmtConn is authenticated with STRATACAT_MANAGEMENT_TOKEN[_FILE] when configured.
	mgmtConn        *client.Client
	mgmtToken       string
	stopping        bool
	closed          bool
	protocolVersion    string
	toolset            string
	defaultBrand       string
	brandLocked        bool
	lockedBrandAliases map[string]bool

	eventsBySession   map[string][]bufferedNotification
	eventSeqBySession map[string]uint64
	onNotify          func(method string, params json.RawMessage)
}

func isMissingJSONArg(raw json.RawMessage) bool {
	trimmed := bytes.TrimSpace(raw)
	return len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null"))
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
	if s.eventsBySession == nil {
		s.eventsBySession = make(map[string][]bufferedNotification)
	}
	if s.eventSeqBySession == nil {
		s.eventSeqBySession = make(map[string]uint64)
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
	delete(s.eventsBySession, id)
	delete(s.eventSeqBySession, id)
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

func (s *session) rememberResolvedClientToken() {
	s.mu.Lock()
	explicit := s.target.ClientToken
	s.mu.Unlock()
	if tok, err := client.ResolveClientToken(explicit); err == nil && tok != "" {
		s.mu.Lock()
		s.rememberTokenLocked(tok)
		s.mu.Unlock()
	}
}

func (s *session) isBrandLocked() bool {
	s.mu.Lock()
	locked := s.brandLocked || s.defaultBrand != ""
	s.mu.Unlock()
	return locked
}

func (s *session) ensureLockedBrandAliasesLocked() {
	if !s.brandLocked && s.defaultBrand == "" {
		return
	}
	s.brandLocked = true
	if s.lockedBrandAliases == nil {
		s.lockedBrandAliases = make(map[string]bool)
	}
	if k := strings.ToLower(strings.TrimSpace(s.defaultBrand)); k != "" {
		s.lockedBrandAliases[k] = true
	}
}

func (s *session) recordLockedBrandAliasesLocked(values ...string) {
	if !s.brandLocked && s.defaultBrand == "" {
		return
	}
	s.ensureLockedBrandAliasesLocked()
	for _, v := range values {
		if k := strings.ToLower(strings.TrimSpace(v)); k != "" {
			s.lockedBrandAliases[k] = true
		}
	}
}

func (s *session) matchesLockedBrandLocked(candidate string) bool {
	if !s.brandLocked && s.defaultBrand == "" {
		return true
	}
	k := strings.ToLower(strings.TrimSpace(candidate))
	if k == "" {
		return false
	}
	s.ensureLockedBrandAliasesLocked()
	if s.lockedBrandAliases[k] {
		return true
	}
	if strings.EqualFold(strings.TrimSpace(s.active.BrandName), k) ||
		strings.EqualFold(strings.TrimSpace(s.active.BrandUUID), k) {
		return true
	}
	for _, h := range s.sessions {
		if strings.EqualFold(strings.TrimSpace(h.BrandName), k) ||
			strings.EqualFold(strings.TrimSpace(h.BrandUUID), k) {
			return true
		}
	}
	return false
}

func (s *session) matchesLockedBrand(candidate string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.matchesLockedBrandLocked(candidate)
}

func (s *session) lockedBrandError(requested string) error {
	s.mu.Lock()
	lockedBrand := s.defaultBrand
	s.mu.Unlock()
	msg := fmt.Sprintf("MCP server is locked to brand %q", lockedBrand)
	if trimmed := strings.TrimSpace(requested); trimmed != "" {
		msg = fmt.Sprintf("MCP server is locked to brand %q; access to brand %q is not permitted", lockedBrand, trimmed)
	}
	return &secrets.Error{
		Code:    "unauthorized_scope",
		Message: msg,
	}
}

func (s *session) enforceBrandLockBeforeCall(tool browser.Tool, args map[string]json.RawMessage) error {
	s.mu.Lock()
	locked := s.brandLocked || s.defaultBrand != ""
	lockedBrand := s.defaultBrand
	s.mu.Unlock()
	if !locked {
		return nil
	}
	if raw, exists := args["brand"]; exists && !isMissingJSONArg(raw) {
		var brand string
		if err := json.Unmarshal(raw, &brand); err != nil || strings.TrimSpace(brand) == "" {
			return &secrets.Error{Code: "invalid_params", Message: "brand must be a non-empty string"}
		}
		if !s.matchesLockedBrand(brand) {
			return s.lockedBrandError(brand)
		}
	}
	if tool.Session {
		if raw, exists := args["session_id"]; exists && !isMissingJSONArg(raw) {
			var id string
			if err := json.Unmarshal(raw, &id); err != nil || strings.TrimSpace(id) == "" {
				return &secrets.Error{Code: "invalid_params", Message: "session_id must be a non-empty string"}
			}
			s.mu.Lock()
			s.ensureMapsLocked()
			h, ok := s.sessions[id]
			allowed := ok && ((h.BrandName == "" && h.BrandUUID == "") ||
				s.matchesLockedBrandLocked(h.BrandName) ||
				s.matchesLockedBrandLocked(h.BrandUUID))
			s.mu.Unlock()
			if !allowed {
				return &secrets.Error{
					Code:    "unauthorized_scope",
					Message: fmt.Sprintf("MCP server is locked to brand %q; session %q is not accessible", lockedBrand, id),
				}
			}
		}
	}
	return nil
}

func (s *session) filterBrandsListResult(raw json.RawMessage) json.RawMessage {
	if !s.isBrandLocked() {
		return raw
	}
	var obj map[string]json.RawMessage
	if err := json.Unmarshal(raw, &obj); err != nil || obj == nil {
		return raw
	}
	brandsRaw, ok := obj["brands"]
	if !ok {
		return raw
	}
	var items []json.RawMessage
	if err := json.Unmarshal(brandsRaw, &items); err != nil {
		return raw
	}
	filtered := make([]json.RawMessage, 0, 1)
	for _, item := range items {
		var entry map[string]any
		if err := json.Unmarshal(item, &entry); err == nil && entry != nil {
			slug, _ := entry["slug"].(string)
			name, _ := entry["name"].(string)
			uuid, _ := entry["uuid"].(string)
			brandUUID, _ := entry["brand_uuid"].(string)
			id, _ := entry["id"].(string)
			if s.matchesLockedBrand(slug) ||
				s.matchesLockedBrand(name) ||
				s.matchesLockedBrand(uuid) ||
				s.matchesLockedBrand(brandUUID) ||
				s.matchesLockedBrand(id) {
				s.mu.Lock()
				s.recordLockedBrandAliasesLocked(slug, name, uuid, brandUUID, id)
				s.mu.Unlock()
				filtered = append(filtered, item)
			}
			continue
		}
		var label string
		if err := json.Unmarshal(item, &label); err == nil {
			if s.matchesLockedBrand(label) {
				filtered = append(filtered, item)
			}
		}
	}
	encodedBrands, err := json.Marshal(filtered)
	if err != nil {
		return raw
	}
	obj["brands"] = encodedBrands
	out, err := json.Marshal(obj)
	if err != nil {
		return raw
	}
	return json.RawMessage(out)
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

func isOwnershipTransitionEvent(method string) bool {
	switch method {
	case "handoff_requested", "handoff_resolved", "tab_yielded", "tab_resumed",
		"session_paused", "session_taken_over", "tab_closed":
		return true
	}
	return false
}

func (s *session) invalidateEventsCache(sessionID string) {
	if sessionID == "" {
		return
	}
	s.mu.Lock()
	delete(s.eventsBySession, sessionID)
	s.mu.Unlock()
}

func (s *session) handleNotificationForSession(boundSessionID, method string, params json.RawMessage) {
	var envelope struct {
		SessionID string `json:"session_id"`
	}
	_ = json.Unmarshal(params, &envelope)

	s.mu.Lock()
	s.ensureMapsLocked()
	sid := strings.TrimSpace(envelope.SessionID)
	if sid == "" {
		sid = boundSessionID
	}
	if sid == "" && len(s.sessions) == 1 {
		for onlyID := range s.sessions {
			sid = onlyID
		}
	}
	if sid != "" {
		s.eventSeqBySession[sid]++
		seq := s.eventSeqBySession[sid]
		ev := bufferedNotification{Seq: seq, Method: method, Params: append(json.RawMessage(nil), params...)}
		var list []bufferedNotification
		if isOwnershipTransitionEvent(method) {
			// Drop pre-transition buffered events so handoff/ownership changes never leak stale events.
			list = []bufferedNotification{ev}
		} else {
			list = append(s.eventsBySession[sid], ev)
			if len(list) > 200 {
				list = list[len(list)-200:]
			}
		}
		s.eventsBySession[sid] = list
	}
	notify := s.onNotify
	s.mu.Unlock()
	if notify != nil {
		notify(method, params)
	}
}

func (s *session) pollBufferedEvents(sessionID string, sinceSeq uint64, limit int) ([]bufferedNotification, uint64) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if limit <= 0 {
		limit = 50
	}
	if limit > 200 {
		limit = 200
	}
	list := s.eventsBySession[sessionID]
	out := make([]bufferedNotification, 0, min(limit, len(list)))
	nextSeq := s.eventSeqBySession[sessionID]
	for _, ev := range list {
		if ev.Seq <= sinceSeq {
			continue
		}
		out = append(out, ev)
		if len(out) == limit {
			nextSeq = ev.Seq
			break
		}
	}
	return out, nextSeq
}

func uint64Argument(args map[string]json.RawMessage, canonical, alias string) (uint64, error) {
	raw := args[canonical]
	if isMissingJSONArg(raw) {
		raw = args[alias]
	}
	if isMissingJSONArg(raw) {
		return 0, nil
	}
	var number json.Number
	if err := json.Unmarshal(raw, &number); err != nil {
		return 0, fmt.Errorf("%s must be a non-negative integer", canonical)
	}
	value, err := strconv.ParseUint(number.String(), 10, 64)
	if err != nil {
		return 0, fmt.Errorf("%s must be a non-negative integer", canonical)
	}
	return value, nil
}

func optionalPositiveIntArgument(args map[string]json.RawMessage, canonical, alias string, defaultVal int) (int, error) {
	raw := args[canonical]
	if isMissingJSONArg(raw) {
		raw = args[alias]
	}
	if isMissingJSONArg(raw) {
		return defaultVal, nil
	}
	var number json.Number
	if err := json.Unmarshal(raw, &number); err != nil {
		return 0, fmt.Errorf("%s must be a positive integer", canonical)
	}
	value, err := strconv.ParseInt(number.String(), 10, 64)
	if err != nil || value <= 0 {
		return 0, fmt.Errorf("%s must be a positive integer", canonical)
	}
	return int(value), nil
}

func (s *session) localEventsPoll(sessionID string, args map[string]json.RawMessage) (json.RawMessage, error) {
	since, err := uint64Argument(args, "since", "since_seq")
	if err != nil {
		return nil, &secrets.Error{Code: "invalid_params", Message: err.Error()}
	}
	limit, err := optionalPositiveIntArgument(args, "max_events", "limit", 50)
	if err != nil {
		return nil, &secrets.Error{Code: "invalid_params", Message: err.Error()}
	}
	events, nextSeq := s.pollBufferedEvents(sessionID, since, limit)
	if events == nil {
		events = []bufferedNotification{}
	}
	payload, err := json.Marshal(map[string]any{
		"events":   events,
		"next_seq": nextSeq,
	})
	if err != nil {
		return nil, err
	}
	return json.RawMessage(payload), nil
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
	return s.connectInternal(ctx, requireBootstrap, preferredSessionToken, false)
}

func (s *session) connectInternal(ctx context.Context, requireBootstrap bool, preferredSessionToken string, allowDuringShutdown bool) (*client.Client, bool, error) {
	if err := ctx.Err(); err != nil {
		return nil, false, err
	}

	// Fast path under s.mu: return an existing live connection without acquiring dialMu.
	s.mu.Lock()
	if s.closed || (s.stopping && !allowDuringShutdown) {
		s.mu.Unlock()
		return nil, false, errors.New("MCP session is shut down")
	}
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
	if s.closed || (s.stopping && !allowDuringShutdown) {
		s.mu.Unlock()
		return nil, false, errors.New("MCP session is shut down")
	}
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
	boundSessionID := ""
	if usePinned {
		authToken = s.pinnedSessionToken
		s.rememberTokenLocked(authToken)
		for id, h := range s.sessions {
			if h.Token == authToken {
				boundSessionID = id
				break
			}
		}
	}
	s.mu.Unlock()

	if authToken == "" {
		if tok, err := client.ResolveClientToken(target.ClientToken); err == nil && tok != "" {
			s.mu.Lock()
			s.rememberTokenLocked(tok)
			s.mu.Unlock()
		}
	}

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
	conn.SetNotificationHandler(func(method string, params json.RawMessage) {
		s.handleNotificationForSession(boundSessionID, method, params)
	})

	s.mu.Lock()
	if s.closed || (s.stopping && !allowDuringShutdown) {
		s.mu.Unlock()
		conn.Close()
		return nil, false, errors.New("MCP session is shut down")
	}
	if usePinned {
		s.sessionConn = conn
	} else {
		s.bootConn = conn
	}
	s.target = client.Target{
		Socket:      conn.SocketPath(),
		Profile:     s.target.Profile,
		Instance:    s.target.Instance,
		SocketDir:   s.target.SocketDir,
		ClientToken: s.target.ClientToken,
	}
	s.mu.Unlock()
	return conn, !usePinned, nil
}

func readMCPManagementToken() (string, error) {
	if tok := strings.TrimSpace(os.Getenv("STRATACAT_MANAGEMENT_TOKEN")); tok != "" {
		return tok, nil
	}
	if tokFile := strings.TrimSpace(os.Getenv("STRATACAT_MANAGEMENT_TOKEN_FILE")); tokFile != "" {
		info, err := os.Lstat(tokFile)
		if err != nil {
			return "", &secrets.Error{Code: "not_found", Message: fmt.Sprintf("read STRATACAT_MANAGEMENT_TOKEN_FILE: %v", err)}
		}
		if info.Mode()&os.ModeSymlink != 0 {
			return "", &secrets.Error{Code: "symlink_rejected", Message: "refusing symlink management token file"}
		}
		if !info.Mode().IsRegular() {
			return "", &secrets.Error{Code: "invalid_params", Message: "management token file must be a regular file"}
		}
		if runtime.GOOS != "windows" && info.Mode().Perm()&0o077 != 0 {
			return "", &secrets.Error{
				Code:    "unauthorized_scope",
				Message: fmt.Sprintf("management token file has insecure permissions %04o (must be 0600)", info.Mode().Perm()),
			}
		}
		b, err := os.ReadFile(tokFile)
		if err != nil {
			return "", &secrets.Error{Code: "not_found", Message: fmt.Sprintf("read STRATACAT_MANAGEMENT_TOKEN_FILE: %v", err)}
		}
		if tok := strings.TrimSpace(string(b)); tok != "" {
			return tok, nil
		}
	}
	return "", nil
}

func (s *session) connectManagement(ctx context.Context) (*client.Client, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	tok, err := readMCPManagementToken()
	if err != nil {
		return nil, err
	}
	if tok == "" {
		return nil, &secrets.Error{
			Code:    "unauthorized_scope",
			Message: "management tool requires STRATACAT_MANAGEMENT_TOKEN or STRATACAT_MANAGEMENT_TOKEN_FILE (with Stratacat launched with --agent-management)",
		}
	}
	s.mu.Lock()
	if s.closed || s.stopping {
		s.mu.Unlock()
		return nil, errors.New("MCP session is shut down")
	}
	s.rememberTokenLocked(tok)
	if connAlive(s.mgmtConn) && s.mgmtToken == tok {
		c := s.mgmtConn
		s.mu.Unlock()
		return c, nil
	}
	s.mu.Unlock()

	s.dialMu.Lock()
	defer s.dialMu.Unlock()

	s.mu.Lock()
	if s.closed || s.stopping {
		s.mu.Unlock()
		return nil, errors.New("MCP session is shut down")
	}
	if connAlive(s.mgmtConn) && s.mgmtToken == tok {
		c := s.mgmtConn
		s.mu.Unlock()
		return c, nil
	}
	old := s.mgmtConn
	s.mgmtConn = nil
	s.mgmtToken = ""
	target := s.target
	s.mu.Unlock()
	if old != nil {
		old.Close()
	}

	conn, err := client.Connect(ctx, target, tok)
	if err != nil {
		return nil, err
	}
	s.mu.Lock()
	if s.closed || s.stopping {
		s.mu.Unlock()
		conn.Close()
		return nil, errors.New("MCP session is shut down")
	}
	s.mgmtConn = conn
	s.mgmtToken = tok
	s.mu.Unlock()
	return conn, nil
}

func (s *session) setProtocolVersion(v string) {
	s.mu.Lock()
	s.protocolVersion = v
	s.mu.Unlock()
}

func (s *session) getProtocolVersion() string {
	s.mu.Lock()
	v := s.protocolVersion
	s.mu.Unlock()
	if v == "" {
		return latestVersion
	}
	return v
}

func (s *session) getToolset() string {
	s.mu.Lock()
	ts := s.toolset
	s.mu.Unlock()
	return ts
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

	if raw, exists := args["session_id"]; exists && !isMissingJSONArg(raw) {
		var id string
		if err := json.Unmarshal(raw, &id); err != nil || id == "" {
			return browser.SessionHandle{}, errors.New("session_id must be a non-empty string")
		}
		if h, ok := s.sessions[id]; ok {
			return h, nil
		}
		return browser.SessionHandle{ID: id}, nil
	}

	if raw, exists := args["brand"]; exists && !isMissingJSONArg(raw) {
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

func (s *session) secretBrokerFor(handle browser.SessionHandle, conn *client.Client) *secrets.Broker {
	brands := make([]string, 0, 4)
	seen := make(map[string]bool)
	add := func(value string) {
		value = strings.TrimSpace(value)
		if value == "" {
			return
		}
		key := strings.ToLower(value)
		if !seen[key] {
			seen[key] = true
			brands = append(brands, value)
		}
	}
	s.mu.Lock()
	add(handle.BrandName)
	add(handle.BrandUUID)
	for alias, sessionID := range s.byBrand {
		if sessionID == handle.ID {
			add(alias)
		}
	}
	s.mu.Unlock()
	return secrets.BrandScopedBroker(brands...).WithProfileDir(conn.ProfileDir(), true)
}

func (s *session) ensureDefaultBrandSession(ctx context.Context) (browser.SessionHandle, error) {
	s.lifecycle.Lock()
	defer s.lifecycle.Unlock()

	s.mu.Lock()
	s.ensureMapsLocked()
	brand := strings.TrimSpace(s.defaultBrand)
	if brand == "" {
		s.mu.Unlock()
		return browser.SessionHandle{}, errors.New("start a session or supply session_id")
	}
	if id, ok := s.byBrand[strings.ToLower(brand)]; ok {
		if h, exists := s.sessions[id]; exists {
			s.mu.Unlock()
			return h, nil
		}
	}
	if len(s.sessions) == 1 {
		for _, h := range s.sessions {
			s.mu.Unlock()
			return h, nil
		}
	}
	s.mu.Unlock()

	conn, _, err := s.connect(ctx, true, "")
	if err != nil {
		return browser.SessionHandle{}, err
	}
	startArgs := map[string]any{
		"brand":   brand,
		"if_busy": "wait",
	}
	if name := os.Getenv("STRATACAT_CLIENT_NAME"); name != "" {
		startArgs["client_name"] = name
	}
	if cid := os.Getenv("STRATACAT_CLIENT_ID"); cid != "" {
		startArgs["client_id"] = cid
	}
	if purpose := os.Getenv("STRATACAT_CLIENT_PURPOSE"); purpose != "" {
		startArgs["purpose"] = purpose
	}
	var raw json.RawMessage
	if err := conn.Call(ctx, "session.start", startArgs, &raw); err != nil {
		return browser.SessionHandle{}, err
	}
	var started browser.SessionHandle
	if err := json.Unmarshal(raw, &started); err != nil || started.ID == "" {
		return browser.SessionHandle{}, errors.New("browser did not return a session ID")
	}
	if started.BrandName == "" {
		started.BrandName = brand
	}
	s.mu.Lock()
	s.ensureMapsLocked()
	s.sessions[started.ID] = started
	s.indexBrandLocked(started, brand)
	s.recordLockedBrandAliasesLocked(brand, started.BrandName, started.BrandUUID)
	s.active = started
	s.rememberTokenLocked(started.Token)
	s.mu.Unlock()
	return started, nil
}

func (s *session) call(ctx context.Context, tool browser.Tool, args map[string]json.RawMessage) (json.RawMessage, error) {
	if err := s.enforceBrandLockBeforeCall(tool, args); err != nil {
		return nil, err
	}
	if tool.Method == "session.start" || tool.Method == "session.stop" || tool.Method == "session.attach" || tool.Method == "session.detach" {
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
		if isMissingJSONArg(args["client_name"]) {
			if name := os.Getenv("STRATACAT_CLIENT_NAME"); name != "" {
				args["client_name"], _ = json.Marshal(name)
			}
		}
		if isMissingJSONArg(args["client_id"]) {
			if cid := os.Getenv("STRATACAT_CLIENT_ID"); cid != "" {
				args["client_id"], _ = json.Marshal(cid)
			}
		}
		if isMissingJSONArg(args["purpose"]) {
			if purpose := os.Getenv("STRATACAT_CLIENT_PURPOSE"); purpose != "" {
				args["purpose"], _ = json.Marshal(purpose)
			}
		}
	}

	var requestedArgBrand string
	if raw := args["brand"]; !isMissingJSONArg(raw) {
		_ = json.Unmarshal(raw, &requestedArgBrand)
	}
	var targetHandle browser.SessionHandle
	var err error
	if tool.Session {
		targetHandle, err = s.resolveTargetSession(tool, args)
		if err != nil {
			// Auto-bootstrap default --brand session on first tool call when configured.
			if s.defaultBrand != "" && isMissingJSONArg(args["session_id"]) &&
				(isMissingJSONArg(args["brand"]) || s.matchesLockedBrand(requestedArgBrand)) {
				targetHandle, err = s.ensureDefaultBrandSession(ctx)
			}
			if err != nil {
				return nil, err
			}
		}
		args["session_id"], _ = json.Marshal(targetHandle.ID)
	}
	// Selector parameters are MCP-local session selectors generated into the
	// public tool schema. They are never part of Gecko's RPC contract.
	for _, selectorParam := range tool.SelectorParams {
		delete(args, selectorParam)
	}

	if tool.AuthTier == "management" {
		conn, err := s.connectManagement(ctx)
		if err != nil {
			return nil, err
		}
		var result json.RawMessage
		if err := conn.Call(ctx, tool.Method, args, &result); err != nil {
			return nil, err
		}
		return result, nil
	}

	needBootstrap := !tool.Session
	conn, usingBootstrap, err := s.connect(ctx, needBootstrap, targetHandle.Token)
	if err != nil {
		return nil, err
	}

	if tool.Method == "events.poll" {
		return s.localEventsPoll(targetHandle.ID, args)
	}

	if tool.Session && usingBootstrap && targetHandle.Token != "" && isMissingJSONArg(args["session_token"]) {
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
		result, err = secrets.ExecuteFillSecret(ctx, s.secretBrokerFor(targetHandle, conn), rpcCall, recordSecret, args)
	case "input.fill_http_auth":
		result, err = secrets.ExecuteFillHTTPAuth(ctx, s.secretBrokerFor(targetHandle, conn), rpcCall, recordSecret, args)
	case "input.batch":
		result, err = secrets.ExecuteBatchActions(ctx, s.secretBrokerFor(targetHandle, conn), rpcCall, recordSecret, args)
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
	case "brands.list":
		if s.isBrandLocked() {
			result = s.filterBrandsListResult(result)
		}
	case "session.start":
		var started browser.SessionHandle
		if err := json.Unmarshal(result, &started); err != nil || started.ID == "" {
			return nil, errors.New("browser did not return a session ID")
		}
		if started.BrandName == "" {
			started.BrandName = requestedBrand
		}
		if !started.Durable && len(args["durable"]) > 0 {
			var dur bool
			if json.Unmarshal(args["durable"], &dur) == nil && dur {
				started.Durable = true
			}
		}
		s.mu.Lock()
		s.ensureMapsLocked()
		s.sessions[started.ID] = started
		s.indexBrandLocked(started, requestedBrand)
		s.recordLockedBrandAliasesLocked(requestedBrand, started.BrandName, started.BrandUUID)
		s.active = started
		s.rememberTokenLocked(started.Token)
		s.mu.Unlock()
		if started.Token == "" {
			return nil, errors.New("browser did not return a reconnectable session token")
		}
	case "session.detach":
		if targetHandle.ID != "" {
			s.mu.Lock()
			s.ensureMapsLocked()
			if h, ok := s.sessions[targetHandle.ID]; ok {
				h.Durable = true
				s.sessions[targetHandle.ID] = h
				if s.active.ID == h.ID {
					s.active = h
				}
			}
			delete(s.eventsBySession, targetHandle.ID)
			s.mu.Unlock()
		}
	case "handoff.request", "handoff.wait":
		if targetHandle.ID != "" {
			s.invalidateEventsCache(targetHandle.ID)
		}
	case "session.attach":
		var attached struct {
			SessionID string `json:"session_id"`
			BrandName string `json:"brand_name"`
			BrandUUID string `json:"brand_uuid"`
			BrandSlug string `json:"brand_slug"`
			Slug      string `json:"slug"`
		}
		if err := json.Unmarshal(result, &attached); err == nil {
			if s.isBrandLocked() {
				matched := s.matchesLockedBrand(attached.BrandName) ||
					s.matchesLockedBrand(attached.BrandUUID) ||
					s.matchesLockedBrand(attached.BrandSlug) ||
					s.matchesLockedBrand(attached.Slug)
				if !matched {
					label := attached.BrandName
					if label == "" {
						label = attached.BrandSlug
					}
					if label == "" {
						label = attached.Slug
					}
					if label == "" {
						label = attached.BrandUUID
					}
					return nil, s.lockedBrandError(label)
				}
			}
			if attached.SessionID != "" {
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
				s.recordLockedBrandAliasesLocked(attached.BrandName, attached.BrandUUID, attached.BrandSlug, attached.Slug)
				s.active = handle
				s.rememberTokenLocked(tok)
				s.mu.Unlock()
			}
		} else if s.isBrandLocked() {
			return nil, s.lockedBrandError("")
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
	s.stopping = true
	s.ensureMapsLocked()
	handles := make([]browser.SessionHandle, 0, len(s.sessions))
	for _, h := range s.sessions {
		handles = append(handles, h)
	}
	s.mu.Unlock()

	defer func() {
		s.mu.Lock()
		s.closed = true
		if s.bootConn != nil {
			s.bootConn.Close()
			s.bootConn = nil
		}
		if s.sessionConn != nil {
			s.sessionConn.Close()
			s.sessionConn = nil
		}
		if s.mgmtConn != nil {
			s.mgmtConn.Close()
			s.mgmtConn = nil
		}
		s.mgmtToken = ""
		s.mu.Unlock()
	}()

	if len(handles) == 0 {
		return nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	var errs []error
	for _, h := range handles {
		if h.Durable {
			continue
		}
		conn, usingBootstrap, err := s.connectInternal(ctx, false, h.Token, true)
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
