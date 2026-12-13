// Package mcp serves Stratacat tools over MCP's stdio transport.
package mcp

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"time"

	"brandbrowser-agent/internal/browser"
	"brandbrowser-agent/internal/client"
	"brandbrowser-agent/internal/protocol"
)

const latestVersion = "2025-11-25"

type Options struct {
	Target  client.Target
	Session browser.SessionHandle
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

func structuredTextResult(payload []byte) toolResult {
	return toolResult{
		Content:           []content{{Type: "text", Text: string(payload)}},
		StructuredContent: structuredJSONObject(payload),
	}
}

// Serve processes incoming frames until EOF or cancellation and releases its
// session before returning. Browser calls run separately from the stdio loop.
func Serve(ctx context.Context, in io.Reader, out io.Writer, opts Options) (err error) {
	ctx, cancel := context.WithCancel(ctx)
	notifications := make(chan any, 64)
	var s *session
	s = &session{
		target: opts.Target,
		active: opts.Session,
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
			if err := encoder.Encode(handle(req)); err != nil {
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

func handle(req request) response {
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
		return success(req.ID, map[string]any{
			"protocolVersion": version,
			"capabilities":    map[string]any{"tools": struct{}{}, "logging": struct{}{}},
			"serverInfo":      map[string]string{"name": "stratacat-agent", "version": browser.ServerVersion},
		})
	case "ping":
		return success(req.ID, struct{}{})
	case "tools/list":
		return success(req.ID, map[string]any{"tools": browser.Tools})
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
	if tool.Name == "screenshot" {
		var image browser.Screenshot
		if err := json.Unmarshal(result, &image); err != nil {
			return success(req.ID, toolErrorResult(s, errors.New("browser returned an invalid screenshot")))
		}
		if image.Path != "" && image.Base64 == "" {
			return success(req.ID, structuredTextResult(scrubbed))
		}
		if image.Base64 == "" || !browser.IsSupportedImageMIME(image.MIMEType) {
			return success(req.ID, toolErrorResult(s, errors.New("browser returned an invalid screenshot")))
		}
		return success(req.ID, toolResult{
			Content:           []content{{Type: "image", Data: image.Base64, MIMEType: image.MIMEType}},
			StructuredContent: structuredJSONObject(scrubbed),
		})
	}
	return success(req.ID, structuredTextResult(scrubbed))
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
