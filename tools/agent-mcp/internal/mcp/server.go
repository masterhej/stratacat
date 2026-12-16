// Package mcp serves Stratacat tools over MCP's stdio transport.
package mcp

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"strings"
	"time"

	"brandbrowser-agent/internal/browser"
	"brandbrowser-agent/internal/client"
	"brandbrowser-agent/internal/protocol"
)

const latestVersion = "2025-11-25"

type Options struct {
	Target  client.Target
	Session browser.SessionHandle
	Toolset string
	Brand   string
}

type request struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id"`
	Method  string          `json:"method"`
	Params  json.RawMessage `json:"params"`
}

type response struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id"`
	Result  any             `json:"result,omitempty"`
	Error   *protocol.Error `json:"error,omitempty"`
}

func success(id json.RawMessage, result any) response {
	return response{JSONRPC: "2.0", ID: id, Result: result}
}

func failure(id json.RawMessage, code int, message string) response {
	return response{JSONRPC: "2.0", ID: id, Error: &protocol.Error{Code: code, Message: message}}
}

type content struct {
	Type     string `json:"type"`
	Text     string `json:"text,omitempty"`
	Data     string `json:"data,omitempty"`
	MIMEType string `json:"mimeType,omitempty"`
}

type toolResult struct {
	Content           []content `json:"content"`
	IsError           bool      `json:"isError,omitempty"`
	StructuredContent any       `json:"structuredContent,omitempty"`
}

func structuredJSONObject(payload []byte) any {
	trimmed := bytes.TrimSpace(payload)
	if len(trimmed) == 0 || trimmed[0] != '{' || !json.Valid(trimmed) {
		return nil
	}
	return json.RawMessage(append([]byte(nil), trimmed...))
}

func summarizeToolOutput(toolName string, payload []byte) string {
	var obj map[string]any
	if err := json.Unmarshal(payload, &obj); err != nil || obj == nil {
		return string(payload)
	}
	strVal := func(k string) string {
		if s, ok := obj[k].(string); ok {
			return s
		}
		return ""
	}
	// Text-native modes (markdown/text) expose readable prose directly in content text.
	// Structured outputs (forms, forms_compact, links, tables, snapshot, observe, etc.)
	// live once in structuredContent and emit only a concise 1-line summary here so
	// clients reading both content and structuredContent never pay for the payload twice.
	switch toolName {
	case "extract":
		if md := strVal("markdown"); md != "" {
			return md
		}
		var parts []string
		parts = append(parts, "extract")
		if u := strVal("url"); u != "" {
			parts = append(parts, u)
		}
		if strVal("text") != "" {
			parts = append(parts, "text")
		} else if strVal("forms_compact") != "" {
			parts = append(parts, "compact")
		} else {
			for _, k := range []string{"forms", "links", "tables"} {
				if arr, ok := obj[k].([]any); ok {
					parts = append(parts, fmt.Sprintf("%s=%d", k, len(arr)))
				}
			}
			if obj["structured"] != nil {
				parts = append(parts, "structured=1")
			}
		}
		parts = append(parts, fmt.Sprintf("(%dB)", len(payload)))
		if tr, ok := obj["truncated"].(bool); ok && tr {
			parts = append(parts, "truncated=true")
		}
		return strings.Join(parts, " ")
	case "snapshot":
		if unc, ok := obj["unchanged"].(bool); ok && unc {
			return fmt.Sprintf("snapshot unchanged gen=%v", obj["snapshot_gen"])
		}
		return fmt.Sprintf("snapshot %s gen=%v refs=%v (%dB)", strVal("url"), obj["snapshot_gen"], obj["refs_count"], len(payload))
	case "observe":
		var parts []string
		parts = append(parts, "observe")
		if u := strVal("url"); u != "" {
			parts = append(parts, u)
		}
		if k := strVal("kind"); k != "" {
			parts = append(parts, "kind="+k)
		}
		if a, ok := obj["actions"].([]any); ok {
			parts = append(parts, fmt.Sprintf("actions=%d", len(a)))
		}
		if f, ok := obj["forms"].([]any); ok && len(f) > 0 {
			parts = append(parts, fmt.Sprintf("forms=%d", len(f)))
		}
		if b, ok := obj["blockers"].([]any); ok && len(b) > 0 {
			parts = append(parts, fmt.Sprintf("blockers=%d", len(b)))
		}
		if nh, ok := obj["needs_human"].(bool); ok && nh {
			if hr := strVal("human_reason"); hr != "" {
				parts = append(parts, "needs_human="+hr)
			} else {
				parts = append(parts, "needs_human=true")
			}
		}
		return strings.Join(parts, " ")
	case "list_tabs":
		tabs, _ := obj["tabs"].([]any)
		if len(tabs) == 0 {
			return "0 tabs"
		}
		items := make([]string, 0, len(tabs))
		for _, raw := range tabs {
			m, _ := raw.(map[string]any)
			tid, _ := m["tab_id"].(string)
			u, _ := m["url"].(string)
			items = append(items, strings.TrimSpace(tid+" "+u))
		}
		return fmt.Sprintf("%d tabs: %s", len(tabs), strings.Join(items, "; "))
	case "list_brands":
		brands, _ := obj["brands"].([]any)
		names := make([]string, 0, len(brands))
		for _, raw := range brands {
			m, _ := raw.(map[string]any)
			if n, ok := m["name"].(string); ok && n != "" {
				names = append(names, n)
			}
		}
		return fmt.Sprintf("%d brands: %s", len(brands), strings.Join(names, ", "))
	}
	parts := []string{toolName}
	for _, k := range []string{"outcome", "status", "session_id", "tab_id", "handoff_id", "brand_name", "url", "path"} {
		if v := strVal(k); v != "" {
			parts = append(parts, k+"="+v)
		}
	}
	if eff, ok := obj["effects"].(map[string]any); ok {
		if v, ok := eff["verdict"].(string); ok && v != "" {
			parts = append(parts, "verdict="+v)
		}
		if k, ok := eff["kind"].(string); ok && k != "" {
			parts = append(parts, "kind="+k)
		}
	}
	if n, ok := obj["completed_steps"].(float64); ok {
		if total, okT := obj["total_steps"].(float64); okT && total > 0 {
			parts = append(parts, fmt.Sprintf("completed=%d/%d", int(n), int(total)))
		} else {
			parts = append(parts, fmt.Sprintf("completed=%d", int(n)))
		}
	} else if n, ok := obj["completed"].(float64); ok {
		if total, okT := obj["total_steps"].(float64); okT && total > 0 {
			parts = append(parts, fmt.Sprintf("completed=%d/%d", int(n), int(total)))
		} else {
			parts = append(parts, fmt.Sprintf("completed=%d", int(n)))
		}
	}
	if n, ok := obj["filled"].(float64); ok {
		parts = append(parts, fmt.Sprintf("filled=%d", int(n)))
	}
	if len(parts) == 1 {
		if okv, ok := obj["ok"].(bool); ok {
			if okv {
				parts = append(parts, "ok")
			} else {
				parts = append(parts, "failed")
			}
		} else {
			parts = append(parts, "ok")
		}
	}
	return strings.Join(parts, " ")
}

func stripDuplicateFields(payload []byte, fields ...string) any {
	var obj map[string]any
	if err := json.Unmarshal(payload, &obj); err != nil || obj == nil {
		return structuredJSONObject(payload)
	}
	changed := false
	for _, f := range fields {
		if _, exists := obj[f]; exists {
			delete(obj, f)
			changed = true
		}
	}
	if !changed {
		return structuredJSONObject(payload)
	}
	out, err := json.Marshal(obj)
	if err != nil {
		return structuredJSONObject(payload)
	}
	return json.RawMessage(out)
}

func structuredTextResult(toolName string, payload []byte, protoVersion string) toolResult {
	// Pre-2025-06-18 MCP clients do not read structuredContent, so return JSON
	// in content text without structuredContent (zero duplication).
	if protoVersion == "2024-11-05" {
		return toolResult{
			Content: []content{{Type: "text", Text: string(payload)}},
		}
	}
	sc := structuredJSONObject(payload)
	if sc == nil || os.Getenv("STRATACAT_MCP_DUPLICATE_TEXT_JSON") == "1" {
		return toolResult{
			Content:           []content{{Type: "text", Text: string(payload)}},
			StructuredContent: sc,
		}
	}
	summary := summarizeToolOutput(toolName, payload)
	// When extract(mode="markdown") puts the prose directly in content text,
	// omit the duplicate markdown field from structuredContent (metadata stays).
	if toolName == "extract" {
		var probe struct {
			Markdown string `json:"markdown"`
		}
		if json.Unmarshal(payload, &probe) == nil && probe.Markdown != "" {
			sc = stripDuplicateFields(payload, "markdown")
		}
	}
	return toolResult{
		Content:           []content{{Type: "text", Text: summary}},
		StructuredContent: sc,
	}
}

// Serve processes incoming frames until EOF or cancellation and releases its
// session before returning. Browser calls run separately from the stdio loop.
func Serve(ctx context.Context, in io.Reader, out io.Writer, opts Options) (err error) {
	ctx, cancel := context.WithCancel(ctx)
	notifications := make(chan any, 64)
	var s *session
	s = &session{
		target:          opts.Target,
		active:          opts.Session,
		protocolVersion: latestVersion,
		toolset:         opts.Toolset,
		defaultBrand:    strings.TrimSpace(opts.Brand),
		onNotify: func(method string, params json.RawMessage) {
			tokens := s.knownTokens()
			cleaned := browser.ScrubSensitiveJSON(browser.RedactTokenFieldsJSON(params), tokens...)
			dec := json.NewDecoder(bytes.NewReader(cleaned))
			dec.UseNumber()
			var data any
			if err := dec.Decode(&data); err != nil {
				data = browser.ScrubSensitiveText(string(cleaned), tokens...)
			}
			frame := map[string]any{
				"jsonrpc": "2.0",
				"method":  "notifications/message",
				"params": map[string]any{
					"level":  "info",
					"logger": "stratacat." + method,
					"data":   data,
				},
			}
			select {
			case notifications <- frame:
			default:
			}
		},
	}
	defer func() {
		cancel()
		err = errors.Join(err, s.shutdown())
	}()
	frames := make(chan []byte)
	readErr := make(chan error, 1)
	go func() {
		scanner := protocol.Scanner(in)
		for scanner.Scan() {
			frame := append([]byte(nil), scanner.Bytes()...)
			select {
			case frames <- frame:
			case <-ctx.Done():
				return
			}
		}
		readErr <- scanner.Err()
	}()
	type completedCall struct {
		reply response
		slots chan struct{}
	}
	replies := make(chan completedCall)
	encoder := json.NewEncoder(out)
	var drain <-chan time.Time
	general := make(chan struct{}, 16)
	control := make(chan struct{}, 4)
	pending := 0
	for {
		select {
		case <-ctx.Done():
			return nil
		case <-drain:
			return nil
		case err := <-readErr:
			if err != nil || pending == 0 {
				return err
			}
			// Allow replies to complete for clients closing their input after
			// one last request, while bounding shutdown for long-running waits.
			readErr = nil
			timer := time.NewTimer(time.Second)
			defer timer.Stop()
			drain = timer.C
		case note := <-notifications:
			if err := encoder.Encode(note); err != nil {
				return err
			}
		case call := <-replies:
			<-call.slots
			if err := encoder.Encode(call.reply); err != nil {
				return err
			}
			pending--
			if readErr == nil && pending == 0 {
				return nil
			}
		case frame := <-frames:
			req, reply := parse(frame)
			if reply != nil {
				if err := encoder.Encode(reply); err != nil {
					return err
				}
				continue
			}
			// Notifications, including notifications/initialized, have no reply.
			if req.ID == nil {
				continue
			}
			if req.Method == "tools/call" {
				var params struct {
					Name string `json:"name"`
				}
				json.Unmarshal(req.Params, &params)
				slots := general
				if tool, ok := browser.Lookup(params.Name); ok && tool.Lane == "control" {
					slots = control
				}
				select {
				case slots <- struct{}{}:
				default:
					if err := encoder.Encode(failure(req.ID, -32000, "Too many concurrent tool calls")); err != nil {
						return err
					}
					continue
				}
				pending++
				go func(req request) {
					reply := callTool(ctx, s, req)
					select {
					case replies <- completedCall{reply, slots}:
					case <-ctx.Done():
					}
				}(req)
				continue
			}
			if err := encoder.Encode(handle(s, req)); err != nil {
				return err
			}
		}
	}
}

func parse(frame []byte) (request, *response) {
	var req request
	if !json.Valid(frame) {
		reply := failure(nil, -32700, "Parse error")
		return req, &reply
	}
	if err := json.Unmarshal(frame, &req); err != nil || req.JSONRPC != "2.0" || req.Method == "" || !validID(req.ID) {
		reply := failure(nil, -32600, "Invalid Request")
		return req, &reply
	}
	return req, nil
}

func validID(id json.RawMessage) bool {
	if len(id) == 0 || id[0] == '"' {
		return true
	}
	if id[0] == '-' || (id[0] >= '0' && id[0] <= '9') {
		return true
	}
	return false
}

func handle(s *session, req request) response {
	switch req.Method {
	case "initialize":
		var params struct {
			Version string `json:"protocolVersion"`
		}
		if err := json.Unmarshal(req.Params, &params); err != nil || params.Version == "" {
			return failure(req.ID, -32602, "initialize requires protocolVersion")
		}
		version := latestVersion
		if params.Version == "2024-11-05" {
			version = params.Version
		}
		if s != nil {
			s.setProtocolVersion(version)
		}
		return success(req.ID, map[string]any{
			"protocolVersion": version,
			"capabilities":    map[string]any{"tools": struct{}{}, "logging": struct{}{}},
			"serverInfo":      map[string]string{"name": "stratacat-agent", "version": browser.ServerVersion},
		})
	case "ping":
		return success(req.ID, struct{}{})
	case "tools/list":
		toolset := ""
		if s != nil {
			toolset = s.getToolset()
		}
		listed := browser.ToolsForToolset(toolset)
		if os.Getenv("STRATACAT_MCP_OUTPUT_SCHEMAS") != "1" {
			compact := make([]browser.Tool, len(listed))
			for i, t := range listed {
				t.OutputSchema = nil
				compact[i] = t
			}
			listed = compact
		}
		return success(req.ID, map[string]any{"tools": listed})
	default:
		return failure(req.ID, -32601, "Method not found")
	}
}

func callTool(ctx context.Context, s *session, req request) response {
	var params struct {
		Name string                     `json:"name"`
		Args map[string]json.RawMessage `json:"arguments"`
	}
	if err := json.Unmarshal(req.Params, &params); err != nil {
		return failure(req.ID, -32602, "Invalid tool parameters")
	}
	tool, ok := browser.Lookup(params.Name)
	if !ok {
		return failure(req.ID, -32602, "Unknown tool")
	}
	if s != nil && !browser.IsToolAllowedInToolset(s.getToolset(), params.Name) {
		return failure(req.ID, -32602, "Tool is not enabled in the active toolset")
	}
	for _, key := range tool.InputSchema.Required {
		value := bytes.TrimSpace(params.Args[key])
		if len(value) == 0 || bytes.Equal(value, []byte("null")) {
			return failure(req.ID, -32602, "Missing required argument: "+key)
		}
	}
	if params.Args == nil {
		params.Args = make(map[string]json.RawMessage)
	}
	ctx, cancel := browser.PrepareCall(ctx, tool.Method, params.Args)
	defer cancel()
	result, err := s.call(ctx, tool, params.Args)
	if err != nil {
		return success(req.ID, toolErrorResult(s, err))
	}
	scrubbed := scrubbedResultBytes(s, result)
	protoVersion := latestVersion
	if s != nil {
		protoVersion = s.getProtocolVersion()
	}
	if tool.Name == "screenshot" {
		var image browser.Screenshot
		if err := json.Unmarshal(result, &image); err != nil {
			return success(req.ID, toolErrorResult(s, errors.New("browser returned an invalid screenshot")))
		}
		if image.Path != "" && image.Base64 == "" {
			return success(req.ID, structuredTextResult(tool.Name, scrubbed, protoVersion))
		}
		if image.Base64 == "" || !browser.IsSupportedImageMIME(image.MIMEType) {
			return success(req.ID, toolErrorResult(s, errors.New("browser returned an invalid screenshot")))
		}
		if protoVersion == "2024-11-05" {
			return success(req.ID, toolResult{
				Content: []content{{Type: "image", Data: image.Base64, MIMEType: image.MIMEType}},
			})
		}
		sc := structuredJSONObject(scrubbed)
		if os.Getenv("STRATACAT_MCP_DUPLICATE_TEXT_JSON") != "1" {
			// Avoid duplicating the base64 image payload in structuredContent when it is
			// already delivered natively via Content[0].Data.
			sc = stripDuplicateFields(scrubbed, "data_base64")
		}
		return success(req.ID, toolResult{
			Content:           []content{{Type: "image", Data: image.Base64, MIMEType: image.MIMEType}},
			StructuredContent: sc,
		})
	}
	return success(req.ID, structuredTextResult(tool.Name, scrubbed, protoVersion))
}

func toolErrorResult(s *session, err error) toolResult {
	structured := browser.DescribeError(err)
	var tokens []string
	if s != nil {
		tokens = s.knownTokens()
	}
	structured.Message = browser.ScrubSensitiveText(structured.Message, tokens...)
	structured.Hint = browser.ScrubSensitiveText(structured.Hint, tokens...)
	if len(structured.Data) != 0 {
		redacted := browser.RedactTokenFieldsJSON(structured.Data)
		structured.Data = browser.ScrubSensitiveJSON(redacted, tokens...)
	}
	text := "[" + structured.Code + "] " + structured.Message
	return toolResult{
		Content:           []content{{Type: "text", Text: text}},
		IsError:           true,
		StructuredContent: &structured,
	}
}

func scrubbedResultBytes(s *session, result json.RawMessage) []byte {
	payload := browser.RedactTokenFieldsJSON(result)
	if s == nil {
		return payload
	}
	return browser.ScrubSensitiveJSON(payload, s.knownTokens()...)
}
