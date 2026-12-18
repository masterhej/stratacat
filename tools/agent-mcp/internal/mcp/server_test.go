package mcp_test

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"brandbrowser-agent/internal/browser"
	"brandbrowser-agent/internal/client"
	"brandbrowser-agent/internal/mcp"
	"brandbrowser-agent/internal/protocol"
	"brandbrowser-agent/internal/testserver"
)

func TestMCPToolsAndSessionCleanup(t *testing.T) {
	runtime := testserver.Runtime(t)
	var calls []string
	var mu sync.Mutex
	dialogHandled := make(chan struct{})
	waitEntered := make(chan struct{}, 16)
	socket := testserver.Start(t, runtime, "aaaaaaaa", "example", func(req testserver.Request) (any, *protocol.Error) {
		mu.Lock()
		calls = append(calls, req.Method)
		mu.Unlock()

		switch req.Method {
		case "auth":
			if req.String("token") == "bootstrap-token" {
				return map[string]bool{"ok": true}, nil
			}
		case "brands.list":
			return map[string]any{"brands": []map[string]string{{"uuid": "brand-id", "name": "Example"}}}, nil
		case "session.start":
			if req.String("brand") == "Example" {
				return map[string]any{"session_id": "job", "session_token": "job-token"}, nil
			}
		case "page.wait_for":
			waitEntered <- struct{}{}
			select {
			case <-dialogHandled:
			case <-time.After(5 * time.Second):
				return nil, &protocol.Error{Code: -32000, Message: "dialog did not arrive while wait was in flight"}
			}
			return map[string]bool{"ok": true}, nil
		case "dialog.handle":
			close(dialogHandled)
			return map[string]bool{"ok": true}, nil
		case "page.screenshot":
			if req.String("session_id") == "job" && req.String("tab_id") == "tab" {
				return map[string]string{"mime_type": "image/png", "data_base64": "cG5n"}, nil
			}
		case "session.stop":
			if req.String("session_id") == "job" {
				return map[string]bool{"ok": true}, nil
			}
		}
		return nil, &protocol.Error{Code: -32602, Message: "unexpected browser request"}
	})

	h := startMCP(t)
	t.Setenv("BRANDBROWSER_AGENT_SOCK", socket)
	h.run(t)
	initialized := h.exchange(t, "init", "initialize", map[string]string{"protocolVersion": "2024-11-05"})
	var init struct {
		ProtocolVersion string `json:"protocolVersion"`
	}
	if err := json.Unmarshal(initialized, &init); err != nil || init.ProtocolVersion != "2024-11-05" {
		t.Fatalf("unexpected initialize result %s", initialized)
	}
	h.send(t, "", "notifications/initialized", nil)
	h.exchange(t, "ping", "ping", nil)

	var listed struct {
		Tools []struct {
			Name  string          `json:"name"`
			Input json.RawMessage `json:"inputSchema"`
		} `json:"tools"`
	}
	if err := json.Unmarshal(h.exchange(t, "tools", "tools/list", nil), &listed); err != nil {
		t.Fatal(err)
	}
	nameSet := make(map[string]bool, len(listed.Tools))
	for _, tool := range listed.Tools {
		if tool.Input == nil {
			t.Fatalf("missing schema for %s", tool.Name)
		}
		nameSet[tool.Name] = true
	}
	legacyNames := []string{"list_brands", "session_start", "session_status", "session_stop", "open_tab", "list_tabs",
		"close_tab", "release_tab", "navigate", "snapshot", "observe", "extract", "brand_fetch", "screenshot", "click", "hover",
		"drag", "scroll", "fill", "insert_text", "press_key", "select_option", "batch_actions", "upload_file",
		"wait_for", "handle_dialog", "request_human_handoff"}
	for _, want := range legacyNames {
		if !nameSet[want] {
			t.Fatalf("missing expected MCP tool %q in %v", want, nameSet)
		}
	}

	h.exchange(t, "brands", "tools/call", tool("list_brands", nil))
	startedRaw := h.exchange(t, "start", "tools/call", tool("session_start", map[string]any{"brand": "Example"}))
	if strings.Contains(string(startedRaw), "job-token") || strings.Contains(string(startedRaw), "session_token") {
		t.Fatalf("MCP session_start leaked session_token: %s", startedRaw)
	}
	for i := 0; i < 16; i++ {
		h.send(t, "wait"+strconv.Itoa(i), "tools/call", tool("wait_for", map[string]any{"tab_id": "tab", "text": "ready"}))
		select {
		case <-waitEntered:
		case <-h.ctx.Done():
			t.Fatal("wait_for never reached the browser")
		}
	}
	h.send(t, "excess", "tools/call", tool("list_tabs", nil))
	select {
	case reply := <-h.replies:
		if reply.ID != "excess" || reply.Error == nil {
			t.Fatalf("excess call = %+v", reply)
		}
	case <-h.ctx.Done():
		t.Fatal("overload blocked the reader")
	}
	h.send(t, "dialog", "tools/call", tool("handle_dialog", map[string]any{"tab_id": "tab", "accept": true}))
	completed := make(map[string]bool)
	for i := 0; i < 17; i++ {
		reply := h.receive(t)
		completed[reply.ID] = true
	}
	if len(completed) != 17 || !completed["dialog"] {
		t.Fatalf("missing tool replies: %v", completed)
	}

	var shot struct {
		Content []struct{ Type, Data, MIMEType string }
	}
	data := h.exchange(t, "shot", "tools/call", tool("screenshot", map[string]any{"tab_id": "tab"}))
	if err := json.Unmarshal(data, &shot); err != nil || len(shot.Content) != 1 {
		t.Fatalf("invalid screenshot result %s", data)
	}
	image := shot.Content[0]
	if image.Type != "image" || image.MIMEType != "image/png" || image.Data != "cG5n" {
		t.Fatalf("unexpected image content: %+v", image)
	}

	h.input.Close()
	select {
	case err := <-h.done:
		if err != nil {
			t.Fatal(err)
		}
	case <-h.ctx.Done():
		t.Fatal("MCP did not shut down on EOF")
	}
	mu.Lock()
	defer mu.Unlock()
	wantCalls := []string{"auth", "brands.list", "session.start"}
	for i := 0; i < 16; i++ {
		wantCalls = append(wantCalls, "page.wait_for")
	}
	wantCalls = append(wantCalls, "dialog.handle", "page.screenshot", "session.stop")
	if !reflect.DeepEqual(calls, wantCalls) {
		t.Fatalf("browser calls = %v, want %v", calls, wantCalls)
	}
}

func TestSessionStopUnderGeneralSlotSaturation(t *testing.T) {
	h := startMCP(t)
	entered := make(chan struct{}, 16)
	release := make(chan struct{})
	socket := testserver.Start(t, testserver.Runtime(t), "aaaaaaaa", "example", func(req testserver.Request) (any, *protocol.Error) {
		switch req.Method {
		case "auth":
			return map[string]bool{"ok": true}, nil
		case "brands.list":
			entered <- struct{}{}
			<-release
			return map[string]any{"brands": []string{}}, nil
		case "session.stop":
			if req.String("session_id") == "job" {
				return map[string]bool{"ok": true}, nil
			}
		}
		return nil, &protocol.Error{Code: -32602, Message: "unexpected browser request"}
	})
	defer close(release)
	t.Setenv("STRATACAT_AGENT_SOCK", socket)
	h.run(t)
	for i := 0; i < cap(entered); i++ {
		h.send(t, strconv.Itoa(i), "tools/call", tool("list_brands", nil))
		select {
		case <-entered:
		case <-h.ctx.Done():
			t.Fatal("general call never reached the browser")
		}
	}
	h.exchange(t, "stop", "tools/call", tool("session_stop", map[string]any{"session_id": "job"}))
}

func TestMCPToolSchemas(t *testing.T) {
	input := strings.NewReader(`{"jsonrpc":"2.0","id":"list","method":"tools/list"}` + "\n")
	var output bytes.Buffer
	if err := mcp.Serve(context.Background(), input, &output, mcp.Options{}); err != nil {
		t.Fatal(err)
	}
	var reply mcpReply
	if err := json.NewDecoder(&output).Decode(&reply); err != nil || reply.ID != "list" || reply.Error != nil {
		t.Fatalf("invalid tools/list reply: %+v, %v", reply, err)
	}
	var result struct {
		Tools []struct {
			Name        string                   `json:"name"`
			Description string                   `json:"description"`
			InputSchema browser.Schema           `json:"inputSchema"`
			Annotations *browser.ToolAnnotations `json:"annotations"`
		} `json:"tools"`
	}
	if err := json.Unmarshal(reply.Result, &result); err != nil {
		t.Fatal(err)
	}
	if len(result.Tools) != len(browser.Tools) || len(browser.Tools) != 61 {
		t.Fatalf("MCP exposes %d tools and browser defines %d, want 61 matching tools", len(result.Tools), len(browser.Tools))
	}
	seen := make(map[string]bool)
	for _, exposed := range result.Tools {
		t.Run(exposed.Name, func(t *testing.T) {
			if exposed.Name == "" || seen[exposed.Name] {
				t.Fatalf("duplicate or empty tool name %q", exposed.Name)
			}
			seen[exposed.Name] = true
			if exposed.Description == "" {
				t.Fatal("missing tool description")
			}
			if exposed.Annotations == nil {
				t.Fatal("missing MCP tool annotations")
			}
			definition, ok := browser.Lookup(exposed.Name)
			if !ok {
				t.Fatalf("MCP exposed unknown tool %q", exposed.Name)
			}
			if !reflect.DeepEqual(exposed.InputSchema, definition.InputSchema) {
				t.Fatalf("MCP schema = %+v, want %+v", exposed.InputSchema, definition.InputSchema)
			}
			validateSchema(t, exposed.InputSchema)
			_, hasSession := exposed.InputSchema.Properties["session_id"]
			if exposed.Name != "session_attach" && hasSession != definition.Session {
				t.Fatalf("session_id present = %v, tool session = %v", hasSession, definition.Session)
			}
		})
	}
}

func validateSchema(t *testing.T, schema browser.Schema) {
	t.Helper()
	if schema.Type != "object" {
		t.Fatalf("schema type = %q, want object", schema.Type)
	}
	if schema.Properties == nil {
		t.Fatal("schema has no properties object")
	}
	required := make(map[string]bool)
	for _, key := range schema.Required {
		if required[key] {
			t.Fatalf("duplicate required property %q", key)
		}
		required[key] = true
		if _, ok := schema.Properties[key]; !ok {
			t.Fatalf("required property %q is not declared", key)
		}
	}
	for key, property := range schema.Properties {
		validateProperty(t, key, property)
	}
}

func validateProperty(t *testing.T, path string, property browser.Property) {
	t.Helper()
	switch property.Type {
	case "string", "integer", "number", "boolean":
		if property.Items != nil || property.Properties != nil || len(property.Required) != 0 {
			t.Fatalf("%s is a scalar with composite schema metadata", path)
		}
	case "array":
		if property.Items == nil {
			t.Fatalf("%s is an array without item schema", path)
		}
		if property.Properties != nil || len(property.Required) != 0 {
			t.Fatalf("%s is an array with object schema metadata", path)
		}
		validateProperty(t, path+"[]", *property.Items)
	case "object":
		if property.Items != nil {
			t.Fatalf("%s is an object with array item schema", path)
		}
		required := make(map[string]bool)
		for _, key := range property.Required {
			if required[key] {
				t.Fatalf("%s duplicates required property %q", path, key)
			}
			required[key] = true
			if _, ok := property.Properties[key]; !ok {
				t.Fatalf("%s requires undeclared property %q", path, key)
			}
		}
		for key, nested := range property.Properties {
			validateProperty(t, path+"."+key, nested)
		}
	default:
		t.Fatalf("%s has invalid JSON schema type %q", path, property.Type)
	}
	for _, value := range property.Enum {
		if value == "" {
			t.Fatalf("%s has an empty enum value", path)
		}
	}
}

func TestMCPFullSchemaMetadata(t *testing.T) {
	input := strings.NewReader(`{"jsonrpc":"2.0","id":"list","method":"tools/list"}` + "\n")
	var output bytes.Buffer
	if err := mcp.Serve(context.Background(), input, &output, mcp.Options{}); err != nil {
		t.Fatal(err)
	}
	var reply mcpReply
	if err := json.NewDecoder(&output).Decode(&reply); err != nil || reply.Error != nil {
		t.Fatalf("invalid tools/list reply: %+v, %v", reply, err)
	}
	var result struct {
		Tools []struct {
			Name        string `json:"name"`
			Description string `json:"description"`
			InputSchema struct {
				Properties map[string]map[string]any `json:"properties"`
			} `json:"inputSchema"`
			Annotations  map[string]any `json:"annotations"`
			OutputSchema map[string]any `json:"outputSchema"`
		} `json:"tools"`
	}
	if err := json.Unmarshal(reply.Result, &result); err != nil {
		t.Fatal(err)
	}
	if len(result.Tools) != 61 || len(browser.Tools) != 61 {
		t.Fatalf("tools/list exposes %d tools and browser defines %d, want 61", len(result.Tools), len(browser.Tools))
	}
	for _, tool := range result.Tools {
		t.Run(tool.Name, func(t *testing.T) {
			if strings.Count(tool.Description, "(") != strings.Count(tool.Description, ")") {
				t.Fatalf("description has unbalanced parentheses: %q", tool.Description)
			}
			if tool.OutputSchema == nil || tool.OutputSchema["type"] != "object" {
				t.Fatalf("outputSchema = %#v, want a non-empty object schema", tool.OutputSchema)
			}
			if len(tool.Annotations) != 3 {
				t.Fatalf("annotations = %#v, want exactly three explicit hint keys", tool.Annotations)
			}
			for _, key := range []string{"readOnlyHint", "destructiveHint", "idempotentHint"} {
				if _, ok := tool.Annotations[key].(bool); !ok {
					t.Fatalf("annotations missing boolean %s: %#v", key, tool.Annotations)
				}
			}
			for propName, prop := range tool.InputSchema.Properties {
				description, ok := prop["description"].(string)
				if !ok || strings.TrimSpace(description) == "" {
					t.Fatalf("top-level property %s missing a non-empty description: %#v", propName, prop)
				}
			}
		})
	}
}

func TestOptimalToolContracts(t *testing.T) {
	extract := expectTool(t, "extract", "page.extract", true, []string{"tab_id"}, map[string]string{
		"tab_id": "string", "mode": "string", "format": "string", "frames": "string", "scope_ref": "string", "max_chars": "integer",
		"offset": "integer", "cursor": "integer", "mode_budgets": "object",
	})
	requireEnum(t, property(t, extract, "mode"), "markdown", "text", "links", "forms", "tables", "structured", "all")
	requireEnum(t, property(t, extract, "format"), "json", "compact")
	requireEnum(t, property(t, extract, "frames"), "top", "allowed")

	observe := expectTool(t, "observe", "page.observe", true, []string{"tab_id"}, map[string]string{
		"tab_id": "string", "scope_ref": "string", "max_actions": "integer", "max_bytes": "integer", "include_images": "boolean",
		"since_rev": "string", "format": "string",
	})
	if !observe.Annotations.ReadOnlyHint || observe.Lane != "observer" {
		t.Fatalf("observe annotations/lane = %+v/%q", observe.Annotations, observe.Lane)
	}

	fetch := expectTool(t, "brand_fetch", "page.fetch", true, []string{"tab_id", "url"}, map[string]string{
		"tab_id": "string", "url": "string", "method": "string", "headers": "object", "body": "string",
		"cache": "string", "response_type": "string", "max_bytes": "integer",
		"mode": "string", "format": "string", "max_chars": "integer", "cursor": "integer", "timeout_ms": "integer",
	})
	requireEnum(t, property(t, fetch, "method"), "GET", "HEAD", "POST", "PUT", "PATCH", "DELETE")
	requireEnum(t, property(t, fetch, "cache"), "default", "force-cache", "no-cache", "reload")
	requireEnum(t, property(t, fetch, "response_type"), "text", "json", "headers_only")

	batch := expectTool(t, "batch_actions", "input.batch", true, []string{"tab_id", "steps"}, map[string]string{
		"tab_id": "string", "steps": "array", "timeout_ms": "integer", "continue_on_error": "boolean", "snapshot_after": "boolean",
		"interactive_only": "boolean", "settle": "string", "settle_ms": "integer",
		"after": "string", "after_max_bytes": "integer", "until": "object", "verbose": "boolean",
	})
	requireEnum(t, property(t, batch, "settle"), "auto", "none")
	steps := property(t, batch, "steps")
	if steps.Items == nil || steps.Items.Type != "object" {
		t.Fatalf("batch steps items = %+v, want objects", steps.Items)
	}
	step := *steps.Items
	if !reflect.DeepEqual(step.Required, []string{"action"}) {
		t.Fatalf("batch step required = %v, want [action]", step.Required)
	}
	stepTypes := map[string]string{
		"action": "string", "ref": "string", "x": "number", "y": "number",
		"from_ref": "string", "from_x": "number", "from_y": "number",
		"to_ref": "string", "to_x": "number", "to_y": "number",
		"delta_x": "number", "delta_y": "number", "button": "string",
		"click_count": "integer", "modifiers": "array", "steps": "integer",
		"text": "string", "clear": "boolean", "mode": "string", "delay_ms": "integer",
		"press_sequentially": "boolean", "key": "string", "value": "string",
		"values": "array", "label": "string", "index": "integer", "selector": "string",
		"state": "string", "url": "string", "url_pattern": "string", "match": "string",
		"in": "string", "load": "string", "dialog": "boolean", "new_tab": "boolean",
		"download": "boolean", "network_idle_ms": "integer", "any_of": "array", "timeout_ms": "integer",
		"checked": "boolean", "date": "string", "path": "string", "paths": "array",
		"asset_ids": "array", "drop": "boolean", "if_ok": "boolean",
		"refs": "array", "secret_ref": "string", "secret": "object", "field": "string", "submit": "boolean",
		"cred": "string", "username_ref": "string", "username": "string", "password_ref": "string", "confirm_ref": "string",
		"request_id": "string", "length": "integer",
	}
	if len(step.Properties) != len(stepTypes) {
		t.Fatalf("batch step has %d properties, want %d: %v", len(step.Properties), len(stepTypes), step.Properties)
	}
	for key, wantType := range stepTypes {
		property, ok := step.Properties[key]
		if !ok || property.Type != wantType {
			t.Fatalf("batch step property %q = %+v, want type %q", key, property, wantType)
		}
	}
	requireEnum(t, step.Properties["action"], "click", "hover", "drag", "scroll", "fill", "insert_text", "press_key", "select_option", "set", "upload_file", "wait_for", "fill_secret", "fill_credential", "generate_password")
	requireEnum(t, step.Properties["button"], "left", "middle", "right", "back", "forward")
	requireStringArray(t, step.Properties["modifiers"], "modifiers")
	requireStringArray(t, step.Properties["values"], "values")
	requireStringArray(t, step.Properties["paths"], "paths")
	requireStringArray(t, step.Properties["asset_ids"], "asset_ids")

	expectTool(t, "release_tab", "tab.release", true, []string{"tab_id"}, map[string]string{"tab_id": "string", "to": "string"})
	open := expectTool(t, "open_tab", "tab.open", true, []string{"url"}, map[string]string{
		"url": "string", "viewport": "object", "block_media": "boolean", "wait_until": "string", "timeout_ms": "integer",
		"after": "string", "after_max_bytes": "integer",
	})
	viewport := property(t, open, "viewport")
	if !reflect.DeepEqual(viewport.Required, []string{"width", "height"}) ||
		viewport.Properties["width"].Type != "integer" || viewport.Properties["height"].Type != "integer" {
		t.Fatalf("viewport schema = %+v", viewport)
	}

	snapshot := expectTool(t, "snapshot", "page.snapshot", true, []string{"tab_id"}, map[string]string{
		"tab_id": "string", "scope_ref": "string", "interactive_only": "boolean", "viewport_only": "boolean",
		"roles": "array", "fields": "array", "include_boxes": "boolean", "diff_from_gen": "integer",
		"format": "string", "max_nodes": "integer", "max_bytes": "integer", "cursor": "integer",
	})
	requireEnum(t, property(t, snapshot, "format"), "json", "compact")

	fillSecret, ok := browser.Lookup("fill_secret")
	if !ok {
		t.Fatal("missing fill_secret tool")
	}
	for _, internalField := range []string{"target_nonce", "expected_origin", "secret_value"} {
		if _, leaked := fillSecret.InputSchema.Properties[internalField]; leaked {
			t.Fatalf("fill_secret leaked internal wire field %q to public MCP schema", internalField)
		}
	}
	if _, hasInline := fillSecret.InputSchema.Properties["secret"]; !hasInline {
		t.Fatal("fill_secret missing inline secret descriptor property")
	}
	fillHttpAuth, ok := browser.Lookup("fill_http_auth")
	if !ok {
		t.Fatal("missing fill_http_auth tool")
	}
	for _, internalField := range []string{"expected_origin", "username", "password"} {
		if _, leaked := fillHttpAuth.InputSchema.Properties[internalField]; leaked {
			t.Fatalf("fill_http_auth leaked internal wire field %q to public MCP schema", internalField)
		}
	}

	for name, fragments := range map[string][]string{
		"extract":       {"prefer"},
		"brand_fetch":   {"cookies", "cache"},
		"batch_actions": {"prefer", "multi-step"},
		"release_tab":   {"without closing"},
		"open_tab":      {"blocking media"},
		"snapshot":      {"compact", "max_nodes", "prefer extract"},
	} {
		tool, _ := browser.Lookup(name)
		description := strings.ToLower(tool.Description)
		for _, fragment := range fragments {
			if !strings.Contains(description, fragment) {
				t.Fatalf("%s description %q does not mention %q", name, tool.Description, fragment)
			}
		}
	}
}

func TestMCPOptimalToolRoundTrips(t *testing.T) {
	runtime := testserver.Runtime(t)
	var mu sync.Mutex
	var requests []testserver.Request
	socket := testserver.Start(t, runtime, "aaaaaaaa", "example", func(r testserver.Request) (any, *protocol.Error) {
		if r.Method == "auth" {
			if r.String("token") == "bootstrap-token" {
				return map[string]bool{"ok": true}, nil
			}
			return nil, &protocol.Error{Code: -32000, Message: "bad token"}
		}
		mu.Lock()
		requests = append(requests, r)
		mu.Unlock()
		if r.Method == "session.start" {
			if r.String("brand") == "Example" {
				return map[string]string{"session_id": "job", "session_token": "job-token"}, nil
			}
			return nil, &protocol.Error{Code: -32602, Message: "unknown brand"}
		}
		if r.String("session_id") != "job" {
			return nil, &protocol.Error{Code: -32602, Message: "missing session"}
		}
		switch r.Method {
		case "page.extract", "page.fetch", "input.batch", "tab.release", "tab.open", "page.snapshot", "session.stop":
			return map[string]bool{"ok": true}, nil
		}
		return nil, &protocol.Error{Code: -32602, Message: "unexpected browser request"}
	})

	h := startMCP(t)
	t.Setenv("BRANDBROWSER_AGENT_SOCK", socket)
	h.run(t)
	h.exchange(t, "init", "initialize", map[string]string{"protocolVersion": "2024-11-05"})
	h.send(t, "", "notifications/initialized", nil)
	h.exchange(t, "start", "tools/call", tool("session_start", map[string]any{"brand": "Example"}))
	extractResult := h.exchange(t, "extract", "tools/call", tool("extract", map[string]any{
		"tab_id": "tab-1", "mode": "markdown", "scope_ref": "@f0e12", "max_chars": 1200,
	}))
	fetchResult := h.exchange(t, "fetch", "tools/call", tool("brand_fetch", map[string]any{
		"tab_id": "tab-1", "url": "https://example.com/data", "method": "POST",
		"headers": map[string]any{"x-test": "yes"}, "cache": "no-cache", "response_type": "json", "max_bytes": 2048,
	}))
	steps := []map[string]any{
		{"action": "click", "ref": "@f0e1", "button": "left", "click_count": 1, "modifiers": []string{"Shift"}},
		{"action": "fill", "ref": "@f0e2", "text": "hello", "clear": true},
	}
	batchResult := h.exchange(t, "batch", "tools/call", tool("batch_actions", map[string]any{
		"tab_id": "tab-1", "steps": steps, "snapshot_after": true,
	}))
	releaseResult := h.exchange(t, "release", "tools/call", tool("release_tab", map[string]any{"tab_id": "tab-1"}))
	openResult := h.exchange(t, "open", "tools/call", tool("open_tab", map[string]any{
		"url": "https://example.com", "block_media": true,
	}))
	snapshotResult := h.exchange(t, "snapshot", "tools/call", tool("snapshot", map[string]any{
		"tab_id": "tab-1", "format": "compact", "max_nodes": 50,
	}))
	for id, result := range map[string]json.RawMessage{
		"extract": extractResult, "fetch": fetchResult, "batch": batchResult,
		"release": releaseResult, "open": openResult, "snapshot": snapshotResult,
	} {
		requireToolText(t, result, `{"ok":true}`, id)
	}

	h.input.Close()
	select {
	case err := <-h.done:
		if err != nil {
			t.Fatal(err)
		}
	case <-h.ctx.Done():
		t.Fatal("MCP did not shut down on EOF")
	}

	mu.Lock()
	defer mu.Unlock()
	var methods []string
	for _, request := range requests {
		methods = append(methods, request.Method)
	}
	wantMethods := []string{"session.start", "page.extract", "page.fetch", "input.batch", "tab.release", "tab.open", "page.snapshot", "session.stop"}
	if !reflect.DeepEqual(methods, wantMethods) {
		t.Fatalf("browser methods = %v, want %v", methods, wantMethods)
	}
	for _, request := range requests[1:] {
		if request.String("session_id") != "job" {
			t.Fatalf("%s session_id params = %v", request.Method, request.Params)
		}
	}
	extract, fetch, batch, release, open, snapshot := requests[1], requests[2], requests[3], requests[4], requests[5], requests[6]
	requireJSONEqual(t, extract.Params["tab_id"], `"tab-1"`, "extract tab_id")
	requireJSONEqual(t, extract.Params["mode"], `"markdown"`, "extract mode")
	requireJSONEqual(t, extract.Params["scope_ref"], `"@f0e12"`, "extract scope_ref")
	requireJSONEqual(t, extract.Params["max_chars"], `1200`, "extract max_chars")
	requireJSONEqual(t, fetch.Params["url"], `"https://example.com/data"`, "fetch url")
	requireJSONEqual(t, fetch.Params["method"], `"POST"`, "fetch method")
	requireJSONEqual(t, fetch.Params["headers"], `{"x-test":"yes"}`, "fetch headers")
	requireJSONEqual(t, fetch.Params["cache"], `"no-cache"`, "fetch cache")
	requireJSONEqual(t, fetch.Params["response_type"], `"json"`, "fetch response_type")
	requireJSONEqual(t, fetch.Params["max_bytes"], `2048`, "fetch max_bytes")
	requireJSONEqual(t, batch.Params["tab_id"], `"tab-1"`, "batch tab_id")
	requireJSONEqual(t, batch.Params["session_id"], `"job"`, "batch session_id")
	requireJSONEqual(t, batch.Params["steps"], `[{"action":"click","ref":"@f0e1","button":"left","click_count":1,"modifiers":["Shift"]},{"action":"fill","ref":"@f0e2","text":"hello","clear":true}]`, "batch steps")
	var deadline int64
	if err := json.Unmarshal(batch.Params["deadline_ms"], &deadline); err != nil || deadline <= 0 {
		t.Fatalf("missing overall batch deadline: %s", batch.Params)
	}
	requireJSONEqual(t, batch.Params["snapshot_after"], `true`, "batch snapshot_after")
	requireJSONEqual(t, release.Params["tab_id"], `"tab-1"`, "release tab_id")
	requireJSONEqual(t, open.Params["url"], `"https://example.com"`, "open url")
	requireJSONEqual(t, open.Params["block_media"], `true`, "open block_media")
	requireJSONEqual(t, snapshot.Params["tab_id"], `"tab-1"`, "snapshot tab_id")
	requireJSONEqual(t, snapshot.Params["format"], `"compact"`, "snapshot format")
	requireJSONEqual(t, snapshot.Params["max_nodes"], `50`, "snapshot max_nodes")
}

func requireToolText(t *testing.T, raw json.RawMessage, want, id string) {
	t.Helper()
	var result struct {
		Content []struct {
			Type string `json:"type"`
			Text string `json:"text"`
		} `json:"content"`
	}
	if err := json.Unmarshal(raw, &result); err != nil || len(result.Content) != 1 ||
		result.Content[0].Type != "text" || result.Content[0].Text != want {
		t.Fatalf("%s tool result = %s, want text %s, %v", id, raw, want, err)
	}
}

func requireJSONEqual(t *testing.T, raw json.RawMessage, want, name string) {
	t.Helper()
	var got, expected any
	if err := json.Unmarshal(raw, &got); err != nil {
		t.Fatalf("%s is invalid JSON %s: %v", name, raw, err)
	}
	if err := json.Unmarshal([]byte(want), &expected); err != nil {
		t.Fatalf("invalid %s test expectation %s: %v", name, want, err)
	}
	if !reflect.DeepEqual(got, expected) {
		t.Fatalf("%s = %s, want %s", name, raw, want)
	}
}

func expectTool(t *testing.T, name, method string, session bool, required []string, properties map[string]string) browser.Tool {
	t.Helper()
	tool, ok := browser.Lookup(name)
	if !ok {
		t.Fatalf("missing tool %q", name)
	}
	if tool.Method != method || tool.Session != session {
		t.Fatalf("%s method/session = %q/%v, want %q/%v", name, tool.Method, tool.Session, method, session)
	}
	if !reflect.DeepEqual(tool.InputSchema.Required, required) {
		t.Fatalf("%s required = %v, want %v", name, tool.InputSchema.Required, required)
	}
	wantProperties := len(properties)
	if session {
		wantProperties += 2
		if tool.InputSchema.Properties["session_id"].Type != "string" {
			t.Fatalf("%s session_id schema = %+v", name, tool.InputSchema.Properties["session_id"])
		}
		if tool.InputSchema.Properties["brand"].Type != "string" {
			t.Fatalf("%s brand schema = %+v", name, tool.InputSchema.Properties["brand"])
		}
	}
	if len(tool.InputSchema.Properties) != wantProperties {
		t.Fatalf("%s properties = %v, want %d entries", name, tool.InputSchema.Properties, wantProperties)
	}
	for key, wantType := range properties {
		if got := tool.InputSchema.Properties[key].Type; got != wantType {
			t.Fatalf("%s property %s type = %q, want %q", name, key, got, wantType)
		}
	}
	return tool
}

func property(t *testing.T, tool browser.Tool, key string) browser.Property {
	t.Helper()
	property, ok := tool.InputSchema.Properties[key]
	if !ok {
		t.Fatalf("%s has no property %q", tool.Name, key)
	}
	return property
}

func requireEnum(t *testing.T, property browser.Property, want ...string) {
	t.Helper()
	if !reflect.DeepEqual(property.Enum, want) {
		t.Fatalf("enum = %v, want %v", property.Enum, want)
	}
}

func requireStringArray(t *testing.T, property browser.Property, name string) {
	t.Helper()
	if property.Type != "array" || property.Items == nil || property.Items.Type != "string" {
		t.Fatalf("%s schema = %+v, want an array of strings", name, property)
	}
}

func TestMCPProtocol(t *testing.T) {
	for _, version := range []string{"2024-11-05", "2025-06-18", "2025-11-25"} {
		t.Run(version, func(t *testing.T) { testMCPProtocol(t, version) })
	}
}

func TestMCPInitializeUnknownProtocolFallsBack(t *testing.T) {
	input := strings.NewReader(`{"jsonrpc":"2.0","id":"init","method":"initialize","params":{"protocolVersion":"2099-01-01"}}` + "\n")
	var output bytes.Buffer
	if err := mcp.Serve(context.Background(), input, &output, mcp.Options{}); err != nil {
		t.Fatal(err)
	}
	var reply mcpReply
	if err := json.NewDecoder(&output).Decode(&reply); err != nil || reply.Error != nil {
		t.Fatalf("invalid initialize reply: %+v, %v", reply, err)
	}
	var result struct {
		ProtocolVersion string `json:"protocolVersion"`
	}
	if err := json.Unmarshal(reply.Result, &result); err != nil || result.ProtocolVersion != "2025-11-25" {
		t.Fatalf("unknown protocolVersion result = %s, want fallback to 2025-11-25", reply.Result)
	}
}

func testMCPProtocol(t *testing.T, version string) {
	input := strings.NewReader(
		`{"jsonrpc":"2.0","id":"init","method":"initialize","params":{"protocolVersion":"` + version + `"}}` + "\n" +
			`{"jsonrpc":"2.0","method":"notifications/initialized"}` + "\n" +
			`{"jsonrpc":"2.0","id":"ping","method":"ping"}` + "\n" +
			`{"jsonrpc":"2.0","id":"list","method":"tools/list"}` + "\n")
	var output bytes.Buffer
	if err := mcp.Serve(context.Background(), input, &output, mcp.Options{}); err != nil {
		t.Fatal(err)
	}
	dec := json.NewDecoder(&output)
	var reply mcpReply
	if err := dec.Decode(&reply); err != nil || reply.ID != "init" || reply.Error != nil {
		t.Fatalf("invalid initialize reply: %+v, %v", reply, err)
	}
	var data struct {
		ProtocolVersion string `json:"protocolVersion"`
		ServerInfo      struct {
			Name    string `json:"name"`
			Version string `json:"version"`
		} `json:"serverInfo"`
	}
	if err := json.Unmarshal(reply.Result, &data); err != nil || data.ProtocolVersion != version {
		t.Fatalf("unexpected initialize result %s", reply.Result)
	}
	if data.ServerInfo.Version != browser.ServerVersion || data.ServerInfo.Version == "" {
		t.Fatalf("serverInfo.version = %q, want %q", data.ServerInfo.Version, browser.ServerVersion)
	}
	for _, id := range []string{"ping", "list"} {
		reply = mcpReply{}
		if err := dec.Decode(&reply); err != nil || reply.ID != id || reply.Error != nil {
			t.Fatalf("invalid %s reply: %+v, %v", id, reply, err)
		}
	}
	if err := dec.Decode(&reply); err != io.EOF {
		t.Fatalf("expected EOF after the list response, got %v", err)
	}
}

func TestMCPStructuredErrorsAndTokenScrubbing(t *testing.T) {
	runtime := testserver.Runtime(t)
	secretToken := "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
	socket := testserver.Start(t, runtime, "cccccccc", "errtest", func(req testserver.Request) (any, *protocol.Error) {
		switch req.Method {
		case "auth":
			return map[string]bool{"ok": true}, nil
		case "session.start":
			return map[string]any{
				"session_id":    "job-err",
				"session_token": secretToken,
				"nested":        map[string]any{"csrf_token": "should-be-stripped", "ok": true},
			}, nil
		case "input.click":
			raw, _ := json.Marshal(map[string]any{
				"agent_code": "origin_not_allowed",
				"retryable":  false,
				"hint":       "Add origin to allowlist; never leak " + secretToken,
				"url":        "https://blocked.example/secret",
			})
			return nil, &protocol.Error{Code: -32040, Message: "origin blocked for " + secretToken, Data: raw}
		case "page.extract":
			return map[string]any{"token_count": 42, "text": "hello " + secretToken}, nil
		case "page.screenshot":
			return map[string]any{"mime_type": "image/jpeg", "data_base64": "/9j/"}, nil
		case "session.stop":
			return map[string]any{"ok": true, "echo": secretToken}, nil
		}
		return nil, &protocol.Error{Code: -32602, Message: "unexpected"}
	})

	h := startMCP(t)
	t.Setenv("STRATACAT_AGENT_SOCK", socket)
	h.run(t)
	h.exchange(t, "init", "initialize", map[string]string{"protocolVersion": "2025-11-25"})
	h.send(t, "", "notifications/initialized", nil)

	startRaw := h.exchange(t, "start", "tools/call", tool("session_start", map[string]any{"brand": "Example"}))
	if strings.Contains(string(startRaw), secretToken) || strings.Contains(string(startRaw), "session_token") || strings.Contains(string(startRaw), "csrf_token") {
		t.Fatalf("session_start leaked token fields: %s", startRaw)
	}

	h.send(t, "click", "tools/call", tool("click", map[string]any{"tab_id": "tab-1", "ref": "@f0e1"}))
	select {
	case reply := <-h.replies:
		if reply.ID != "click" || reply.Error != nil {
			t.Fatalf("unexpected click reply: %+v", reply)
		}
		if strings.Contains(string(reply.Result), secretToken) {
			t.Fatalf("error result leaked session token: %s", reply.Result)
		}
		var res struct {
			IsError           bool                          `json:"isError"`
			Content           []struct{ Type, Text string } `json:"content"`
			StructuredContent *browser.StructuredError      `json:"structuredContent"`
		}
		if err := json.Unmarshal(reply.Result, &res); err != nil {
			t.Fatal(err)
		}
		if !res.IsError || res.StructuredContent == nil || res.StructuredContent.Code != "origin_not_allowed" {
			t.Fatalf("unexpected structured error: %+v (%s)", res, reply.Result)
		}
		if !strings.HasPrefix(res.Content[0].Text, "[origin_not_allowed] ") {
			t.Fatalf("error content text = %q, want [origin_not_allowed] prefix", res.Content[0].Text)
		}
	case <-h.ctx.Done():
		t.Fatal("timed out waiting for click error")
	}

	extractRaw := h.exchange(t, "extract", "tools/call", tool("extract", map[string]any{"tab_id": "tab-1"}))
	if strings.Contains(string(extractRaw), "token_count") {
		t.Fatalf("extract failed universal token-key stripping: %s", extractRaw)
	}
	if strings.Contains(string(extractRaw), secretToken) {
		t.Fatalf("extract leaked session token value: %s", extractRaw)
	}
	jpegRaw := h.exchange(t, "shot", "tools/call", tool("screenshot", map[string]any{"tab_id": "tab-1", "format": "jpeg"}))
	if !strings.Contains(string(jpegRaw), `"mimeType":"image/jpeg"`) {
		t.Fatalf("screenshot rejected image/jpeg: %s", jpegRaw)
	}
	stopRaw := h.exchange(t, "stop", "tools/call", tool("session_stop", map[string]any{}))
	if strings.Contains(string(stopRaw), secretToken) {
		t.Fatalf("session_stop leaked cleared session token: %s", stopRaw)
	}

	h.input.Close()
	if err := <-h.done; err != nil {
		t.Fatal(err)
	}
}

func tool(name string, arguments map[string]any) map[string]any {
	return map[string]any{"name": name, "arguments": arguments}
}

type compactToolPayload struct {
	Content []struct {
		Text string `json:"text"`
	} `json:"content"`
	StructuredContent map[string]any `json:"structuredContent"`
}

func decodeCompactToolPayload(t *testing.T, name string, raw json.RawMessage) compactToolPayload {
	t.Helper()
	var p compactToolPayload
	if err := json.Unmarshal(raw, &p); err != nil {
		t.Fatalf("%s decode failed: %v (%s)", name, err, raw)
	}
	if p.StructuredContent == nil || len(p.Content) != 1 {
		t.Fatalf("%s missing content or structuredContent: %s", name, raw)
	}
	return p
}

type mcpReply struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      string          `json:"id"`
	Result  json.RawMessage `json:"result"`
	Error   *protocol.Error `json:"error"`
}

type harness struct {
	ctx     context.Context
	input   *io.PipeWriter
	encoder *json.Encoder
	serveIn *io.PipeReader
	replies chan mcpReply
	done    chan error
}

func startMCP(t *testing.T) *harness {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	serveIn, input := io.Pipe()
	t.Cleanup(func() {
		cancel()
		input.Close()
		serveIn.Close()
	})
	return &harness{ctx: ctx, input: input, encoder: json.NewEncoder(input), serveIn: serveIn, replies: make(chan mcpReply), done: make(chan error, 1)}
}

func (h *harness) run(t *testing.T) {
	h.runWith(t, mcp.Options{})
}

func (h *harness) runWith(t *testing.T, opts mcp.Options) {
	t.Helper()
	output, serveOut := io.Pipe()
	t.Cleanup(func() { output.Close() })
	go func() {
		h.done <- mcp.Serve(h.ctx, h.serveIn, serveOut, opts)
		serveOut.Close()
	}()
	go func() {
		defer close(h.replies)
		dec := json.NewDecoder(output)
		for {
			var reply mcpReply
			if err := dec.Decode(&reply); err != nil {
				return
			}
			select {
			case h.replies <- reply:
			case <-h.ctx.Done():
				return
			}
		}
	}()
}

func (h *harness) send(t *testing.T, id, method string, params any) {
	t.Helper()
	req := map[string]any{"jsonrpc": "2.0", "method": method, "params": params}
	if id != "" {
		req["id"] = id
	}
	if err := h.encoder.Encode(req); err != nil {
		t.Fatal(err)
	}
}

func (h *harness) receive(t *testing.T) mcpReply {
	t.Helper()
	select {
	case reply := <-h.replies:
		if reply.JSONRPC != "2.0" || reply.Error != nil {
			t.Fatalf("unexpected MCP reply: %+v", reply)
		}
		var status struct {
			IsError bool `json:"isError"`
		}
		if err := json.Unmarshal(reply.Result, &status); err != nil || status.IsError {
			t.Fatalf("MCP result %s, %v", reply.Result, err)
		}
		return reply
	case <-h.ctx.Done():
		t.Fatal("MCP reply timed out")
		return mcpReply{}
	}
}

func (h *harness) exchange(t *testing.T, id, method string, params any) json.RawMessage {
	t.Helper()
	h.send(t, id, method, params)
	reply := h.receive(t)
	if reply.ID != id {
		t.Fatalf("reply ID = %q, want %q", reply.ID, id)
	}
	return reply.Result
}

func TestMCPMultiBrandConcurrentSessionsAndSessionTokenProof(t *testing.T) {
	h := startMCP(t)
	var mu sync.Mutex
	seenProof := map[string]string{}
	stopped := map[string]bool{}
	socket := testserver.Start(t, testserver.Runtime(t), "eeeeeeee", "multi", func(req testserver.Request) (any, *protocol.Error) {
		mu.Lock()
		defer mu.Unlock()
		switch req.Method {
		case "auth":
			return map[string]any{"ok": true, "server_version": "1.2"}, nil
		case "session.start":
			brand := req.String("brand")
			if brand == "BrandA" {
				return map[string]any{
					"session_id":    "sess-a",
					"session_token": "tok-a",
					"brand_name":    "BrandA",
					"brand_uuid":    "uuid-a",
				}, nil
			}
			if brand == "BrandB" {
				return map[string]any{
					"session_id":    "sess-b",
					"session_token": "tok-b",
					"brand_name":    "BrandB",
					"brand_uuid":    "uuid-b",
				}, nil
			}
		case "tab.open":
			sid := req.String("session_id")
			tok := req.String("session_token")
			// Enforce #16: shared bootstrap connection must send matching session_token proof!
			if (sid == "sess-a" && tok != "tok-a") || (sid == "sess-b" && tok != "tok-b") {
				return nil, &protocol.Error{Code: -32001, Message: "missing or wrong session_token proof"}
			}
			seenProof[sid] = tok
			return map[string]any{"tab_id": "tab-" + sid}, nil
		case "session.stop":
			sid := req.String("session_id")
			tok := req.String("session_token")
			if (sid == "sess-a" && tok != "tok-a") || (sid == "sess-b" && tok != "tok-b") {
				return nil, &protocol.Error{Code: -32001, Message: "missing session_token on stop"}
			}
			stopped[sid] = true
			return map[string]any{"ok": true}, nil
		}
		return nil, &protocol.Error{Code: -32602, Message: "unexpected method " + req.Method}
	})
	t.Setenv("STRATACAT_AGENT_SOCK", socket)
	h.run(t)

	// Start two distinct brand sessions concurrently in the same MCP process (#28).
	h.exchange(t, "s1", "tools/call", tool("session_start", map[string]any{"brand": "BrandA"}))
	h.exchange(t, "s2", "tools/call", tool("session_start", map[string]any{"brand": "BrandB"}))

	// Drive both concurrently by specifying session_id; each must attach its own session_token (#16).
	h.exchange(t, "o1", "tools/call", tool("open_tab", map[string]any{"session_id": "sess-a", "url": "https://a.example"}))
	h.exchange(t, "o2", "tools/call", tool("open_tab", map[string]any{"session_id": "sess-b", "url": "https://b.example"}))

	// EOF triggers shutdown which stops BOTH active sessions.
	h.input.Close()
	select {
	case err := <-h.done:
		if err != nil {
			t.Fatal(err)
		}
	case <-h.ctx.Done():
		t.Fatal("MCP did not shut down cleanly")
	}

	mu.Lock()
	defer mu.Unlock()
	if seenProof["sess-a"] != "tok-a" || seenProof["sess-b"] != "tok-b" {
		t.Fatalf("session_token proofs = %v, want both sess-a and sess-b", seenProof)
	}
	if !stopped["sess-a"] || !stopped["sess-b"] {
		t.Fatalf("shutdown stopped = %v, want both sess-a and sess-b stopped", stopped)
	}
}

func TestMCPPinnedSessionCanStillStartSecondBrand(t *testing.T) {
	var mu sync.Mutex
	authTokens := []string{}
	socket := testserver.Start(t, testserver.Runtime(t), "ffffffff", "pinned", func(req testserver.Request) (any, *protocol.Error) {
		mu.Lock()
		defer mu.Unlock()
		switch req.Method {
		case "auth":
			authTokens = append(authTokens, req.String("token"))
			return map[string]any{"ok": true, "server_version": "1.2"}, nil
		case "brands.list":
			return map[string]any{"brands": []map[string]any{{"name": "BrandB"}}}, nil
		case "session.start":
			return map[string]any{"session_id": "sess-b", "session_token": "tok-b", "brand_name": "BrandB"}, nil
		case "session.stop":
			return map[string]any{"ok": true}, nil
		}
		return nil, &protocol.Error{Code: -32602, Message: "unexpected " + req.Method}
	})
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	serveIn, input := io.Pipe()
	output, serveOut := io.Pipe()
	done := make(chan error, 1)
	go func() {
		done <- mcp.Serve(ctx, serveIn, serveOut, mcp.Options{
			Target:  client.Target{Socket: socket},
			Session: browser.SessionHandle{ID: "sess-a", Token: "tok-a", BrandName: "BrandA"},
		})
		serveOut.Close()
	}()
	enc := json.NewEncoder(input)
	dec := json.NewDecoder(output)
	if err := enc.Encode(map[string]any{"jsonrpc": "2.0", "id": "b1", "method": "tools/call", "params": tool("list_brands", nil)}); err != nil {
		t.Fatal(err)
	}
	var reply mcpReply
	if err := dec.Decode(&reply); err != nil || reply.Error != nil {
		t.Fatalf("list_brands under pinned session failed: %+v, %v", reply, err)
	}
	if err := enc.Encode(map[string]any{"jsonrpc": "2.0", "id": "s2", "method": "tools/call", "params": tool("session_start", map[string]any{"brand": "BrandB"})}); err != nil {
		t.Fatal(err)
	}
	if err := dec.Decode(&reply); err != nil || reply.Error != nil {
		t.Fatalf("session_start under pinned session failed: %+v, %v", reply, err)
	}
	input.Close()
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	mu.Lock()
	defer mu.Unlock()
	foundBootstrap := false
	for _, tok := range authTokens {
		if tok == "bootstrap-token" {
			foundBootstrap = true
		}
	}
	if !foundBootstrap {
		t.Fatalf("expected bootstrap auth for list_brands/session_start, got auth tokens: %v", authTokens)
	}
}

func TestMCPFillSecretTwoPhaseZeroLeak(t *testing.T) {
	runtimeDir := testserver.Runtime(t)
	const secretVal = "MCP_ULTRA_SECRET_TOKEN_777!"
	t.Setenv("TEST_MCP_SECRET", secretVal)
	cfgPath := filepath.Join(t.TempDir(), "secrets.json")
	rawCfg, _ := json.Marshal(map[string]any{
		"version": 1,
		"aliases": map[string]any{
			"acme/mcp": map[string]any{
				"source":          "env",
				"allowed_origins": []string{"https://acme.example"},
				"env":             "TEST_MCP_SECRET",
			},
		},
	})
	if err := os.WriteFile(cfgPath, rawCfg, 0600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("STRATACAT_SECRETS_FILE", cfgPath)

	var mu sync.Mutex
	var gotSecret string
	socket := testserver.Start(t, runtimeDir, "ffffffff", "mcpsec", func(req testserver.Request) (any, *protocol.Error) {
		mu.Lock()
		defer mu.Unlock()
		switch req.Method {
		case "auth":
			return map[string]any{"ok": true}, nil
		case "input.inspect_secret_target":
			if req.String("tab_id") == "t-evil" {
				return map[string]any{"origin": "https://evil.test", "input_type": "password", "is_sensitive": true, "target_nonce": "nonce-evil"}, nil
			}
			return map[string]any{"origin": "https://acme.example", "input_type": "password", "is_sensitive": true, "target_nonce": "nonce-mcp-1"}, nil
		case "input.fill_secret":
			gotSecret = req.String("secret_value")
			return map[string]any{"outcome": "filled", "length": len(gotSecret), "field_type": "password", "accidental_echo": gotSecret}, nil
		case "session.stop":
			return map[string]any{"ok": true}, nil
		}
		return nil, &protocol.Error{Code: -32602, Message: "unexpected " + req.Method}
	})

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	serveIn, input := io.Pipe()
	output, serveOut := io.Pipe()
	done := make(chan error, 1)
	go func() {
		done <- mcp.Serve(ctx, serveIn, serveOut, mcp.Options{
			Target:  client.Target{Socket: socket},
			Session: browser.SessionHandle{ID: "sess-m", Token: "tok-m", BrandName: "Acme"},
		})
		serveOut.Close()
	}()
	enc := json.NewEncoder(input)
	dec := json.NewDecoder(output)

	// 1. Happy path MCP fill_secret: secret delivered to browser, scrubbed from MCP reply!
	if err := enc.Encode(map[string]any{
		"jsonrpc": "2.0", "id": "fs1", "method": "tools/call",
		"params": tool("fill_secret", map[string]any{"tab_id": "t-ok", "ref": "@e1", "secret_ref": "acme/mcp"}),
	}); err != nil {
		t.Fatal(err)
	}
	var reply mcpReply
	if err := dec.Decode(&reply); err != nil || reply.Error != nil {
		t.Fatalf("fill_secret MCP reply failed: %+v, %v", reply, err)
	}
	if strings.Contains(string(reply.Result), secretVal) {
		t.Fatalf("secret leaked in MCP tool reply: %s", string(reply.Result))
	}
	mu.Lock()
	if gotSecret != secretVal {
		mu.Unlock()
		t.Fatalf("browser received %q, want %q", gotSecret, secretVal)
	}
	gotSecret = ""
	mu.Unlock()

	// 2. Origin mismatch returns structured secret_origin_mismatch error without transmitting secret!
	if err := enc.Encode(map[string]any{
		"jsonrpc": "2.0", "id": "fs2", "method": "tools/call",
		"params": tool("fill_secret", map[string]any{"tab_id": "t-evil", "ref": "@e1", "secret_ref": "acme/mcp"}),
	}); err != nil {
		t.Fatal(err)
	}
	if err := dec.Decode(&reply); err != nil {
		t.Fatalf("decode mismatch reply: %v", err)
	}
	if !strings.Contains(string(reply.Result), "secret_origin_mismatch") {
		t.Fatalf("expected secret_origin_mismatch in MCP reply, got %s", string(reply.Result))
	}
	if strings.Contains(string(reply.Result), secretVal) {
		t.Fatalf("secret leaked in MCP mismatch reply: %s", string(reply.Result))
	}
	mu.Lock()
	if gotSecret != "" {
		mu.Unlock()
		t.Fatal("secret must not be sent on origin mismatch")
	}
	mu.Unlock()

	input.Close()
	if err := <-done; err != nil {
		t.Fatal(err)
	}
}

func TestMCPEventsPollBrandIsolationValidationAndNumericTOTPNoCrash(t *testing.T) {
	runtimeDir := testserver.Runtime(t)
	// Secret value is numeric (like a 6-digit TOTP) AND another secret contains quotes/angle brackets.
	t.Setenv("TEST_TOTP_NUM", "123456")
	t.Setenv("STRATACAT_SECRET_ENV_ALLOW", "TEST_TOTP_NUM")
	t.Setenv("STRATACAT_CLIENT_NAME", "audit-agent")

	var mu sync.Mutex
	var gotClientName string
	socket := testserver.Start(t, runtimeDir, "abababab", "evtest", func(req testserver.Request) (any, *protocol.Error) {
		mu.Lock()
		defer mu.Unlock()
		switch req.Method {
		case "auth":
			return map[string]any{"ok": true}, nil
		case "session.start":
			if req.String("brand") == "BrandA" {
				gotClientName = req.String("client_name")
				return map[string]any{"session_id": "sess-a", "session_token": "tok-a", "brand_name": "BrandA"}, nil
			}
			return map[string]any{"session_id": "sess-b", "session_token": "tok-b", "brand_name": "BrandB"}, nil
		case "input.inspect_secret_target":
			return map[string]any{"origin": "https://acme.example", "input_type": "password", "is_sensitive": true, "target_nonce": "nonce-1"}, nil
		case "input.fill_secret":
			// Return an error whose Data contains numeric 123456 and boolean true; must NOT corrupt JSON or crash Serve()!
			errData, _ := json.Marshal(map[string]any{
				"agent_code": "action_failed",
				"elapsed_ms": 123456,
				"ok":         false,
				"echo":       "leaked 123456",
			})
			return nil, &protocol.Error{Code: -32040, Message: "failed 123456", Data: errData}
		case "session.stop":
			return map[string]any{"ok": true}, nil
		}
		return nil, &protocol.Error{Code: -32602, Message: "unexpected " + req.Method}
	})

	h := startMCP(t)
	t.Setenv("STRATACAT_AGENT_SOCK", socket)
	h.run(t)

	// Explicitly pass JSON null for client_name; STRATACAT_CLIENT_NAME env MUST still be injected (#9).
	h.exchange(t, "s1", "tools/call", tool("session_start", map[string]any{"brand": "BrandA", "client_name": nil}))
	h.exchange(t, "s2", "tools/call", tool("session_start", map[string]any{"brand": "BrandB"}))
	mu.Lock()
	if gotClientName != "audit-agent" {
		mu.Unlock()
		t.Fatalf("client_name = %q, want audit-agent when explicit JSON null supplied", gotClientName)
	}
	mu.Unlock()

	// Numeric secret in error Data must scrub string occurrences WITHOUT breaking JSON encoding or aborting Serve() (#3).
	h.send(t, "fs", "tools/call", tool("fill_secret", map[string]any{
		"session_id": "sess-a",
		"tab_id":     "t1",
		"ref":        "@e1",
		"secret": map[string]any{
			"source":  "env",
			"name":    "TEST_TOTP_NUM",
			"origins": []string{"https://acme.example"},
		},
	}))
	reply := <-h.replies
	if reply.ID != "fs" || reply.Error != nil {
		t.Fatalf("numeric secret error aborted or failed MCP frame: %+v", reply)
	}
	if strings.Contains(string(reply.Result), `"leaked 123456"`) {
		t.Fatalf("numeric secret leaked in string field: %s", reply.Result)
	}
	if !strings.Contains(string(reply.Result), `"elapsed_ms":123456`) {
		t.Fatalf("numeric field was corrupted by secret scrubber: %s", reply.Result)
	}

	// Negative max_events must return invalid_params (#6).
	h.send(t, "bad-ev", "tools/call", tool("events_poll", map[string]any{"session_id": "sess-a", "max_events": -5}))
	reply = <-h.replies
	if !strings.Contains(string(reply.Result), "invalid_params") {
		t.Fatalf("negative max_events = %s, want invalid_params", reply.Result)
	}

	h.input.Close()
	if err := <-h.done; err != nil {
		t.Fatalf("Serve returned error after numeric secret error response: %v", err)
	}
}

func TestMCPStructuredContentForSuccessTools(t *testing.T) {
	runtime := testserver.Runtime(t)
	secretToken := "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210"
	socket := testserver.Start(t, runtime, "12121212", "structtest", func(req testserver.Request) (any, *protocol.Error) {
		switch req.Method {
		case "auth":
			return map[string]bool{"ok": true}, nil
		case "brands.list":
			return map[string]any{
				"brands": []map[string]any{{"uuid": "b-1", "name": "Acme"}},
			}, nil
		case "session.start":
			return map[string]any{
				"session_id":    "sess-struct",
				"session_token": secretToken,
				"brand_uuid":    "b-1",
				"brand_name":    "Acme",
				"nested":        map[string]any{"csrf_token": "strip-me", "ok": true},
			}, nil
		case "page.extract":
			return map[string]any{
				"url":         "https://example.com",
				"text":        "hello " + secretToken,
				"token_count": 99,
			}, nil
		case "page.screenshot":
			if req.String("save_to") == "download_root" {
				return map[string]any{
					"mime_type": "image/png",
					"width":     800,
					"height":    600,
					"bytes":     4096,
					"path":      "/tmp/shot.png",
				}, nil
			}
			return map[string]any{
				"mime_type":   "image/png",
				"width":       320,
				"height":      240,
				"bytes":       3,
				"data_base64": "cG5n",
			}, nil
		case "session.stop":
			return map[string]bool{"ok": true}, nil
		}
		return nil, &protocol.Error{Code: -32602, Message: "unexpected " + req.Method}
	})

	h := startMCP(t)
	t.Setenv("STRATACAT_AGENT_SOCK", socket)
	h.run(t)
	h.exchange(t, "init", "initialize", map[string]string{"protocolVersion": "2025-11-25"})
	h.send(t, "", "notifications/initialized", nil)

	type callPayload struct {
		IsError bool `json:"isError"`
		Content []struct {
			Type     string `json:"type"`
			Text     string `json:"text"`
			Data     string `json:"data"`
			MIMEType string `json:"mimeType"`
		} `json:"content"`
		StructuredContent map[string]any `json:"structuredContent"`
	}

	decode := func(name string, raw json.RawMessage) callPayload {
		t.Helper()
		var p callPayload
		if err := json.Unmarshal(raw, &p); err != nil {
			t.Fatalf("%s unmarshal failed: %v (%s)", name, err, raw)
		}
		if p.IsError {
			t.Fatalf("%s returned unexpected error: %s", name, raw)
		}
		if p.StructuredContent == nil {
			t.Fatalf("%s missing structuredContent: %s", name, raw)
		}
		return p
	}

	// 1. list_brands: structuredContent carries full JSON while text is a concise non-JSON summary (no duplication).
	brands := decode("list_brands", h.exchange(t, "b", "tools/call", tool("list_brands", nil)))
	if len(brands.Content) != 1 || brands.Content[0].Type != "text" {
		t.Fatalf("list_brands content = %+v", brands.Content)
	}
	if !strings.Contains(brands.Content[0].Text, "Acme") {
		t.Fatalf("list_brands text = %q, expected concise summary mentioning Acme", brands.Content[0].Text)
	}
	var brandsFromText map[string]any
	if err := json.Unmarshal([]byte(brands.Content[0].Text), &brandsFromText); err == nil && reflect.DeepEqual(brands.StructuredContent, brandsFromText) {
		t.Fatalf("list_brands text must not duplicate structuredContent JSON: %s", brands.Content[0].Text)
	}
	if rawBrands, ok := brands.StructuredContent["brands"].([]any); !ok || len(rawBrands) != 1 {
		t.Fatalf("list_brands structuredContent = %#v", brands.StructuredContent)
	}

	// 2. session_start: structuredContent populated and scrubbed of token fields.
	startRaw := h.exchange(t, "s", "tools/call", tool("session_start", map[string]any{"brand": "Acme"}))
	if strings.Contains(string(startRaw), secretToken) || strings.Contains(string(startRaw), "session_token") || strings.Contains(string(startRaw), "csrf_token") {
		t.Fatalf("session_start leaked sensitive token in content or structuredContent: %s", startRaw)
	}
	started := decode("session_start", startRaw)
	if started.StructuredContent["session_id"] != "sess-struct" || started.StructuredContent["brand_name"] != "Acme" {
		t.Fatalf("session_start structuredContent = %#v", started.StructuredContent)
	}

	// 3. extract: structuredContent scrubbed of session token value and *_token keys.
	extractRaw := h.exchange(t, "e", "tools/call", tool("extract", map[string]any{"tab_id": "t-1"}))
	if strings.Contains(string(extractRaw), secretToken) || strings.Contains(string(extractRaw), "token_count") {
		t.Fatalf("extract leaked secret or token key: %s", extractRaw)
	}
	extracted := decode("extract", extractRaw)
	if extracted.StructuredContent["url"] != "https://example.com" {
		t.Fatalf("extract structuredContent = %#v", extracted.StructuredContent)
	}
	if !strings.Contains(extracted.StructuredContent["text"].(string), "[redacted]") {
		t.Fatalf("extract structuredContent text not redacted: %#v", extracted.StructuredContent["text"])
	}

	// 4. inline screenshot: image content + structuredContent matching outputSchema.
	inlineShot := decode("screenshot-inline", h.exchange(t, "si", "tools/call", tool("screenshot", map[string]any{"tab_id": "t-1"})))
	if len(inlineShot.Content) != 1 || inlineShot.Content[0].Type != "image" || inlineShot.Content[0].Data != "cG5n" {
		t.Fatalf("inline screenshot content = %+v", inlineShot.Content)
	}
	if inlineShot.StructuredContent["mime_type"] != "image/png" || inlineShot.StructuredContent["width"] != float64(320) {
		t.Fatalf("inline screenshot structuredContent = %#v", inlineShot.StructuredContent)
	}
	if _, dup := inlineShot.StructuredContent["data_base64"]; dup {
		t.Fatalf("inline screenshot duplicated data_base64 inside structuredContent: %#v", inlineShot.StructuredContent)
	}

	// 5. path-mode screenshot: text content + structuredContent with path.
	pathShot := decode("screenshot-path", h.exchange(t, "sp", "tools/call", tool("screenshot", map[string]any{"tab_id": "t-1", "save_to": "download_root"})))
	if len(pathShot.Content) != 1 || pathShot.Content[0].Type != "text" {
		t.Fatalf("path screenshot content = %+v", pathShot.Content)
	}
	if pathShot.StructuredContent["path"] != "/tmp/shot.png" || pathShot.StructuredContent["bytes"] != float64(4096) {
		t.Fatalf("path screenshot structuredContent = %#v", pathShot.StructuredContent)
	}

	h.input.Close()
	if err := <-h.done; err != nil {
		t.Fatal(err)
	}
}

func TestMCPCompactSchemaSizeAndToolset(t *testing.T) {
	requireExactToolsMetadata := func(raw json.RawMessage, toolset string, wantCount int) {
		t.Helper()
		var listed struct {
			Tools []json.RawMessage `json:"tools"`
		}
		if err := json.Unmarshal(raw, &listed); err != nil {
			t.Fatalf("tools/list is invalid JSON: %v", err)
		}
		if len(listed.Tools) != wantCount {
			t.Fatalf("%s tools count = %d, want %d", toolset, len(listed.Tools), wantCount)
		}
		expected := browser.ToolsForToolset(toolset)
		if len(expected) != wantCount {
			t.Fatalf("browser %s toolset count = %d, want %d", toolset, len(expected), wantCount)
		}
		for i, wantTool := range expected {
			wantRaw, err := json.Marshal(wantTool)
			if err != nil {
				t.Fatal(err)
			}
			var want, got any
			if err := json.Unmarshal(wantRaw, &want); err != nil {
				t.Fatal(err)
			}
			if err := json.Unmarshal(listed.Tools[i], &got); err != nil {
				t.Fatalf("%s tool %d is invalid JSON: %v", toolset, i, err)
			}
			if !reflect.DeepEqual(got, want) {
				t.Fatalf("%s tools/list tool %d = %s, want exact generated metadata %s", toolset, i, listed.Tools[i], wantRaw)
			}
		}
	}

	// Default toolset ("all"): 61 tools with complete schema metadata.
	hAll := startMCP(t)
	hAll.runWith(t, mcp.Options{})
	hAll.exchange(t, "init", "initialize", map[string]string{"protocolVersion": "2025-11-25"})
	allRaw := hAll.exchange(t, "list", "tools/list", nil)
	hAll.input.Close()
	if err := <-hAll.done; err != nil {
		t.Fatal(err)
	}
	if len(allRaw) > 64000 {
		t.Fatalf("all tools/list size = %d chars, want <= 64000", len(allRaw))
	}
	requireExactToolsMetadata(allRaw, "all", 61)

	// Core toolset: 20 tools with complete schema metadata.
	hCore := startMCP(t)
	hCore.runWith(t, mcp.Options{Toolset: "core"})
	hCore.exchange(t, "init", "initialize", map[string]string{"protocolVersion": "2025-11-25"})
	coreRaw := hCore.exchange(t, "list", "tools/list", nil)
	hCore.input.Close()
	if err := <-hCore.done; err != nil {
		t.Fatal(err)
	}
	if len(coreRaw) > 30000 {
		t.Fatalf("core tools/list size = %d chars, want <= 30000", len(coreRaw))
	}
	requireExactToolsMetadata(coreRaw, "core", 20)

	// Browse toolset: 12 tools with complete schema metadata, and tools/call enforces the filter.
	hBrowse := startMCP(t)
	hBrowse.runWith(t, mcp.Options{Toolset: "browse"})
	hBrowse.exchange(t, "init", "initialize", map[string]string{"protocolVersion": "2025-11-25"})
	browseRaw := hBrowse.exchange(t, "list", "tools/list", nil)
	if len(browseRaw) > 19000 {
		t.Fatalf("browse tools/list size = %d bytes, want <= 19000", len(browseRaw))
	}
	requireExactToolsMetadata(browseRaw, "browse", 12)
	hBrowse.send(t, "blocked-tool", "tools/call", tool("screenshot", map[string]any{"tab_id": "t-1"}))
	blockedReply := <-hBrowse.replies
	if blockedReply.Error == nil || blockedReply.Error.Code != -32602 {
		t.Fatalf("expected -32602 toolset rejection for screenshot in browse mode, got %+v", blockedReply)
	}
	hBrowse.input.Close()
	if err := <-hBrowse.done; err != nil {
		t.Fatal(err)
	}
}

func TestMCPNoDuplicatePayloadAndLegacyCompat(t *testing.T) {
	rt := testserver.Runtime(t)
	socket := testserver.Start(t, rt, "abababab", "dupcheck", func(r testserver.Request) (any, *protocol.Error) {
		switch r.Method {
		case "auth":
			return map[string]bool{"ok": true}, nil
		case "session.start":
			return map[string]any{"session_id": "sess-dup", "session_token": "tok-dup"}, nil
		case "page.observe":
			return map[string]any{"url": "https://example.com", "kind": "page", "actions": []map[string]any{{"ref": "@e1", "role": "link", "name": "More"}}}, nil
		case "page.extract":
			if r.String("format") == "compact" {
				return map[string]any{"url": "https://example.com", "mode": "forms", "format": "compact", "forms_compact": "FORM #1\n  @e1 text Name"}, nil
			}
			if r.String("mode") == "markdown" {
				return map[string]any{"url": "https://example.com", "title": "Example Domain", "mode": "markdown", "markdown": "Hello world"}, nil
			}
			return map[string]any{"url": "https://example.com", "mode": "forms", "forms": []map[string]any{{"fields": []map[string]any{{"ref": "@e1", "label": "Name"}}}}}, nil
		case "session.stop":
			return map[string]bool{"ok": true}, nil
		default:
			return nil, &protocol.Error{Code: -32601, Message: "unexpected " + r.Method}
		}
	})

	// Modern client (2025-06-18): structuredContent has full JSON; text never duplicates JSON.
	hNew := startMCP(t)
	hNew.runWith(t, mcp.Options{Target: client.Target{Socket: socket}})
	hNew.exchange(t, "init", "initialize", map[string]string{"protocolVersion": "2025-06-18"})
	hNew.exchange(t, "s", "tools/call", tool("session_start", map[string]any{"brand": "Acme"}))
	for _, tc := range []struct {
		name string
		args map[string]any
	}{
		{"observe", map[string]any{"tab_id": "t-1"}},
		{"extract", map[string]any{"tab_id": "t-1", "mode": "forms"}},
		{"extract", map[string]any{"tab_id": "t-1", "mode": "forms", "format": "compact"}},
		{"extract", map[string]any{"tab_id": "t-1", "mode": "markdown"}},
	} {
		raw := hNew.exchange(t, tc.name, "tools/call", tool(tc.name, tc.args))
		var p struct {
			Content           []struct{ Text string } `json:"content"`
			StructuredContent map[string]any          `json:"structuredContent"`
		}
		if err := json.Unmarshal(raw, &p); err != nil {
			t.Fatal(err)
		}
		if p.StructuredContent == nil || len(p.Content) != 1 {
			t.Fatalf("%s missing structuredContent or content: %s", tc.name, raw)
		}
		var parsed map[string]any
		if err := json.Unmarshal([]byte(p.Content[0].Text), &parsed); err == nil && reflect.DeepEqual(parsed, p.StructuredContent) {
			t.Fatalf("%s duplicated structuredContent in content text: %s", tc.name, p.Content[0].Text)
		}
		if tc.name == "observe" {
			if !strings.Contains(p.Content[0].Text, "@e1") {
				t.Fatalf("observe content text missing actionable ref: %q", p.Content[0].Text)
			}
			if strings.HasPrefix(p.Content[0].Text, "observe ") {
				t.Fatalf("observe content text uses a tool-name stub prefix: %q", p.Content[0].Text)
			}
		}
		if tc.args["mode"] == "forms" && !strings.Contains(p.Content[0].Text, "@e1") {
			t.Fatalf("forms extract content text missing actionable ref: %q", p.Content[0].Text)
		}
		if tc.args["mode"] == "markdown" {
			if !strings.Contains(p.Content[0].Text, "Example Domain") {
				t.Fatalf("markdown extract content text missing title: %q", p.Content[0].Text)
			}
			if _, duplicated := p.StructuredContent["markdown"]; duplicated {
				t.Fatalf("markdown extract duplicated markdown in structuredContent: %#v", p.StructuredContent)
			}
		}
		if tc.args["format"] == "compact" && strings.Contains(p.Content[0].Text, "FORM #1") {
			t.Fatalf("compact forms extract duplicated forms_compact in content text: %q", p.Content[0].Text)
		}
		if tc.name == "extract" && strings.HasPrefix(p.Content[0].Text, "extract ") {
			t.Fatalf("extract content text uses a tool-name stub prefix: %q", p.Content[0].Text)
		}
	}
	hNew.input.Close()
	if err := <-hNew.done; err != nil {
		t.Fatal(err)
	}

	// The latest protocol revision uses the same compact actionable representation.
	hLatest := startMCP(t)
	hLatest.runWith(t, mcp.Options{Target: client.Target{Socket: socket}})
	hLatest.exchange(t, "init", "initialize", map[string]string{"protocolVersion": "2025-11-25"})
	hLatest.exchange(t, "s", "tools/call", tool("session_start", map[string]any{"brand": "Acme"}))
	for _, tc := range []struct {
		name string
		args map[string]any
	}{
		{"observe", map[string]any{"tab_id": "t-1"}},
		{"extract", map[string]any{"tab_id": "t-1", "mode": "forms"}},
	} {
		raw := hLatest.exchange(t, tc.name, "tools/call", tool(tc.name, tc.args))
		var p struct {
			Content           []struct{ Text string } `json:"content"`
			StructuredContent map[string]any          `json:"structuredContent"`
		}
		if err := json.Unmarshal(raw, &p); err != nil {
			t.Fatal(err)
		}
		if !strings.Contains(p.Content[0].Text, "@e1") {
			t.Fatalf("2025-11-25 %s content text missing @e1: %q", tc.name, p.Content[0].Text)
		}
		var parsed map[string]any
		if err := json.Unmarshal([]byte(p.Content[0].Text), &parsed); err == nil && reflect.DeepEqual(parsed, p.StructuredContent) {
			t.Fatalf("2025-11-25 %s duplicated structuredContent in text: %q", tc.name, p.Content[0].Text)
		}
	}
	hLatest.input.Close()
	if err := <-hLatest.done; err != nil {
		t.Fatal(err)
	}

	// Legacy client (2024-11-05): full JSON in content text and NO structuredContent.
	hOld := startMCP(t)
	hOld.runWith(t, mcp.Options{Target: client.Target{Socket: socket}})
	hOld.exchange(t, "init", "initialize", map[string]string{"protocolVersion": "2024-11-05"})
	hOld.exchange(t, "s", "tools/call", tool("session_start", map[string]any{"brand": "Acme"}))
	raw := hOld.exchange(t, "obs", "tools/call", tool("observe", map[string]any{"tab_id": "t-1"}))
	var oldP struct {
		Content           []struct{ Text string } `json:"content"`
		StructuredContent map[string]any          `json:"structuredContent"`
	}
	if err := json.Unmarshal(raw, &oldP); err != nil {
		t.Fatal(err)
	}
	if oldP.StructuredContent != nil {
		t.Fatalf("2024-11-05 client must not receive structuredContent: %s", raw)
	}
	var parsed map[string]any
	if err := json.Unmarshal([]byte(oldP.Content[0].Text), &parsed); err != nil || parsed["url"] != "https://example.com" {
		t.Fatalf("2024-11-05 client content text = %q, err=%v", oldP.Content[0].Text, err)
	}
	hOld.input.Close()
	if err := <-hOld.done; err != nil {
		t.Fatal(err)
	}
}

func TestMCPExtractSnapshotAndLegacyAliasText(t *testing.T) {
	rt := testserver.Runtime(t)
	socket := testserver.Start(t, rt, "fafafafa", "compact-review", func(r testserver.Request) (any, *protocol.Error) {
		switch r.Method {
		case "auth":
			return map[string]bool{"ok": true}, nil
		case "session.start":
			return map[string]any{"session_id": "sess-review", "session_token": "tok-review"}, nil
		case "page.extract":
			switch r.String("mode") {
			case "text":
				return map[string]any{"title": "Text Page", "url": "https://example.com/text", "mode": "text", "text": "Readable prose"}, nil
			case "links":
				return map[string]any{
					"title": "Links Page", "url": "https://example.com/links", "mode": "links",
					"links": []map[string]any{{"ref": "@e1", "text": "More", "href": "https://example.com/more"}},
				}, nil
			case "tables":
				return map[string]any{
					"title": "Tables Page", "url": "https://example.com/tables", "mode": "tables",
					"tables": []map[string]any{{
						"name":    "Results",
						"headers": []any{"Name", "State"},
						"rows":    []any{[]any{"Alpha", "Ready"}},
					}},
				}, nil
			case "structured":
				return map[string]any{
					"title": "Structured Page", "url": "https://example.com/structured", "mode": "structured",
					"structured": map[string]any{"count": 2, "items": []any{"alpha", "beta"}},
				}, nil
			case "all":
				return map[string]any{
					"title": "All Page", "url": "https://example.com/all", "mode": "all",
					"markdown": "Markdown prose",
					"text":     "Markdown prose",
				}, nil
			case "markdown":
				return map[string]any{
					"title": "Big Page", "url": "https://example.com/big", "mode": "markdown",
					"markdown": "Markdown body",
					"big":      int64(9223372036854775807),
				}, nil
			}
		case "page.snapshot":
			if r.String("format") == "compact" {
				return map[string]any{
					"title": "Compact Snapshot", "url": "https://example.com/snapshot", "snapshot_gen": 3,
					"compact_tree": "@e0 document \"Root\"\n  @e1 button \"Save\"",
				}, nil
			}
			if string(r.Params["viewport_only"]) == "true" {
				return map[string]any{
					"title": "Nodes Snapshot", "url": "https://example.com/nodes", "snapshot_gen": 5,
					"nodes": []map[string]any{{"ref": "@e9", "role": "button", "name": "Nodes"}},
				}, nil
			}
			return map[string]any{
				"title": "Metadata Snapshot", "url": "https://example.com/metadata", "snapshot_gen": 4,
				"refs_count": 0, "href": "https://example.com/not-a-node",
			}, nil
		case "page.fetch":
			return map[string]any{"outcome": "ok", "status": 200, "body": "body text"}, nil
		case "input.batch":
			return map[string]any{
				"outcome": "completed", "completed_steps": 1, "total_steps": 1,
				"results": []map[string]any{{"action": "click", "outcome": "done", "ref": "@e1"}},
				"after":   map[string]any{"added": []map[string]any{{"ref": "@e2", "role": "button", "name": "New"}}},
			}, nil
		case "handoff.request":
			return map[string]any{
				"handoff_id": "h-1", "status": "requested",
				"observation": map[string]any{"added": []map[string]any{{"ref": "@e6", "role": "button", "name": "Return"}}},
			}, nil
		case "credential.fill":
			return map[string]any{
				"outcome": "filled",
				"after": map[string]any{
					"added":   []map[string]any{{"ref": "@e3", "role": "button", "name": "Sign in"}},
					"updated": []map[string]any{{"ref": "@e4", "role": "text", "name": "Total"}},
					"removed": []map[string]any{{"ref": "@e5", "role": "link", "name": "Old"}},
				},
			}, nil
		case "credential.generate_password":
			return map[string]any{"outcome": "generated", "after": map[string]any{"unchanged": true}}, nil
		case "session.stop":
			return map[string]bool{"ok": true}, nil
		}
		return nil, &protocol.Error{Code: -32601, Message: "unexpected " + r.Method}
	})

	h := startMCP(t)
	h.runWith(t, mcp.Options{Target: client.Target{Socket: socket}})
	h.exchange(t, "init", "initialize", map[string]string{"protocolVersion": "2025-11-25"})
	h.exchange(t, "session", "tools/call", tool("session_start", map[string]any{"brand": "Acme"}))

	extractModes := []string{"text", "links", "tables", "structured", "all"}
	for _, mode := range extractModes {
		raw := h.exchange(t, "extract-"+mode, "tools/call", tool("extract", map[string]any{"tab_id": "tab-1", "mode": mode}))
		p := decodeCompactToolPayload(t, "extract-"+mode, raw)
		text := p.Content[0].Text
		switch mode {
		case "text":
			for _, fragment := range []string{"# Text Page", "https://example.com/text", "Readable prose"} {
				if !strings.Contains(text, fragment) {
					t.Fatalf("text extract missing %q: %q", fragment, text)
				}
			}
		case "links":
			if !strings.Contains(text, `@e1 "More" https://example.com/more`) {
				t.Fatalf("links extract missing actionable link row: %q", text)
			}
		case "tables":
			header := strings.Index(text, "Name | State")
			row := strings.Index(text, "Alpha | Ready")
			if header < 0 || row < 0 || header > row || !strings.Contains(text, `Table 1 "Results"`) {
				t.Fatalf("tables extract missing ordered header and row: %q", text)
			}
		case "structured":
			if !strings.Contains(text, "count: 2") || !strings.Contains(text, "items: [alpha, beta]") {
				t.Fatalf("structured extract missing scalar rows: %q", text)
			}
		case "all":
			if strings.Count(text, "# All Page") != 1 || strings.Count(text, "https://example.com/all") != 1 {
				t.Fatalf("all extract repeated the page header: %q", text)
			}
			if strings.Count(text, "Markdown prose") != 1 {
				t.Fatalf("all extract repeated markdown prose through text: %q", text)
			}
		}
	}

	markdownRaw := h.exchange(t, "extract-markdown", "tools/call", tool("extract", map[string]any{"tab_id": "tab-1", "mode": "markdown"}))
	if !strings.Contains(string(markdownRaw), "9223372036854775807") {
		t.Fatalf("stripDuplicateFields lost large integer precision: %s", markdownRaw)
	}
	markdown := decodeCompactToolPayload(t, "extract-markdown", markdownRaw)
	if _, duplicated := markdown.StructuredContent["markdown"]; duplicated {
		t.Fatalf("markdown extract duplicated markdown in structuredContent: %#v", markdown.StructuredContent)
	}

	compact := decodeCompactToolPayload(t, "snapshot-compact", h.exchange(t, "snapshot-compact", "tools/call", tool("snapshot", map[string]any{"tab_id": "tab-1", "format": "compact"})))
	if !strings.Contains(compact.Content[0].Text, `@e1 button "Save"`) || strings.Contains(compact.Content[0].Text, "- node") {
		t.Fatalf("compact_tree snapshot was not rendered verbatim: %q", compact.Content[0].Text)
	}

	nodes := decodeCompactToolPayload(t, "snapshot-nodes", h.exchange(t, "snapshot-nodes", "tools/call", tool("snapshot", map[string]any{"tab_id": "tab-1", "viewport_only": true})))
	if !strings.Contains(nodes.Content[0].Text, `@e9 button "Nodes"`) {
		t.Fatalf("top-level nodes snapshot missing node rows: %q", nodes.Content[0].Text)
	}

	metadata := decodeCompactToolPayload(t, "snapshot-metadata", h.exchange(t, "snapshot-metadata", "tools/call", tool("snapshot", map[string]any{"tab_id": "tab-1"})))
	if !strings.Contains(metadata.Content[0].Text, "gen=4") || strings.Contains(metadata.Content[0].Text, "- node") || strings.Contains(metadata.Content[0].Text, "href=") {
		t.Fatalf("metadata-only snapshot rendered the envelope as a node: %q", metadata.Content[0].Text)
	}

	fetch := decodeCompactToolPayload(t, "fetch-alias", h.exchange(t, "fetch-alias", "tools/call", tool("fetch", map[string]any{"tab_id": "tab-1", "url": "https://example.com/data"})))
	fetchLines := strings.Split(fetch.Content[0].Text, "\n")
	if len(fetchLines) != 2 || fetchLines[0] != "fetch outcome=ok status=200" || fetchLines[1] != "body text" {
		t.Fatalf("fetch alias did not use brand_fetch rendering: %q", fetch.Content[0].Text)
	}

	batch := decodeCompactToolPayload(t, "input-batch-alias", h.exchange(t, "input-batch-alias", "tools/call", tool("input_batch", map[string]any{
		"tab_id": "tab-1",
		"steps":  []map[string]any{{"action": "click", "ref": "@e1"}},
	})))
	for _, fragment := range []string{"batch_actions outcome=completed", "step 1 action=click outcome=done ref=@e1", "after:", `added @e2 button "New"`} {
		if !strings.Contains(batch.Content[0].Text, fragment) {
			t.Fatalf("input_batch alias missing %q: %q", fragment, batch.Content[0].Text)
		}
	}

	handoff := decodeCompactToolPayload(t, "request-handoff-alias", h.exchange(t, "request-handoff-alias", "tools/call", tool("request_handoff", map[string]any{"tab_id": "tab-1", "reason": "review"})))
	for _, fragment := range []string{"request_human_handoff handoff_id=h-1", "observation:", `added @e6 button "Return"`} {
		if !strings.Contains(handoff.Content[0].Text, fragment) {
			t.Fatalf("request_handoff alias missing %q: %q", fragment, handoff.Content[0].Text)
		}
	}

	credential := decodeCompactToolPayload(t, "credential-fill", h.exchange(t, "credential-fill", "tools/call", tool("credential_fill", map[string]any{"tab_id": "tab-1", "password_ref": "@e0"})))
	for _, fragment := range []string{"credential_fill outcome=filled", "after:", `added @e3 button "Sign in"`, `updated @e4 text "Total"`, `removed @e5 link "Old"`} {
		if !strings.Contains(credential.Content[0].Text, fragment) {
			t.Fatalf("credential_fill missing nested after delta %q: %q", fragment, credential.Content[0].Text)
		}
	}

	generated := decodeCompactToolPayload(t, "credential-generate", h.exchange(t, "credential-generate", "tools/call", tool("credential_generate_password", map[string]any{"tab_id": "tab-1", "password_ref": "@e0", "request_id": "req-1"})))
	if !strings.Contains(generated.Content[0].Text, "after:\nunchanged=true") {
		t.Fatalf("credential_generate_password missing unchanged nested delta: %q", generated.Content[0].Text)
	}

	h.input.Close()
	if err := <-h.done; err != nil {
		t.Fatal(err)
	}
}

func TestMCPDuplicateTextJSONCompatibilityOverride(t *testing.T) {
	rt := testserver.Runtime(t)
	socket := testserver.Start(t, rt, "ababab01", "duplicate-json", func(r testserver.Request) (any, *protocol.Error) {
		switch r.Method {
		case "auth":
			return map[string]bool{"ok": true}, nil
		case "session.start":
			return map[string]any{"session_id": "sess-dup-compat", "session_token": "tok-dup-compat"}, nil
		case "page.observe":
			return map[string]any{"url": "https://example.com", "kind": "page", "actions": []map[string]any{{"ref": "@e1", "role": "link", "name": "More"}}}, nil
		case "session.stop":
			return map[string]bool{"ok": true}, nil
		}
		return nil, &protocol.Error{Code: -32601, Message: "unexpected " + r.Method}
	})
	t.Setenv("STRATACAT_MCP_DUPLICATE_TEXT_JSON", "1")

	h := startMCP(t)
	h.runWith(t, mcp.Options{Target: client.Target{Socket: socket}})
	h.exchange(t, "init", "initialize", map[string]string{"protocolVersion": "2025-11-25"})
	h.exchange(t, "session", "tools/call", tool("session_start", map[string]any{"brand": "Acme"}))
	raw := h.exchange(t, "observe", "tools/call", tool("observe", map[string]any{"tab_id": "tab-1"}))
	p := decodeCompactToolPayload(t, "observe", raw)
	var textJSON map[string]any
	if err := json.Unmarshal([]byte(p.Content[0].Text), &textJSON); err != nil {
		t.Fatalf("compatibility override content text is not the JSON payload: %q", p.Content[0].Text)
	}
	if !reflect.DeepEqual(textJSON, p.StructuredContent) {
		t.Fatalf("compatibility override text and structuredContent differ: text=%#v structured=%#v", textJSON, p.StructuredContent)
	}
	h.input.Close()
	if err := <-h.done; err != nil {
		t.Fatal(err)
	}
}

func TestMCPCompactSnapshotAndHandoffText(t *testing.T) {
	rt := testserver.Runtime(t)
	socket := testserver.Start(t, rt, "efefefef", "compact-actions", func(r testserver.Request) (any, *protocol.Error) {
		switch r.Method {
		case "auth":
			return map[string]bool{"ok": true}, nil
		case "session.start":
			return map[string]any{"session_id": "sess-compact", "session_token": "tok-compact"}, nil
		case "page.snapshot":
			switch string(r.Params["diff_from_gen"]) {
			case "7":
				return map[string]any{
					"title": "Snapshot Page", "url": "https://example.com", "snapshot_gen": 9, "diff_from_gen": 7,
					"changes": []map[string]any{{"op": "update", "ref": "@e2", "line": "@e2 button \"Save\""}},
				}, nil
			case "8":
				return map[string]any{"snapshot_gen": 8, "unchanged": true}, nil
			default:
				return map[string]any{
					"title": "Snapshot Page", "url": "https://example.com", "snapshot_gen": 8, "refs_count": 2,
					"tree": map[string]any{"ref": "@e0", "role": "document", "name": "Root", "children": []map[string]any{{"ref": "@e1", "role": "button", "name": "Save"}}},
				}, nil
			}
		case "handoff.wait":
			return map[string]any{
				"handoff_id": "h-1", "status": "returned", "lease_epoch": 3,
				"observation": map[string]any{
					"title": "Handoff Page", "url": "https://example.com", "kind": "page", "rev": "r2", "snapshot_gen": 4,
					"actions": []map[string]any{{"ref": "@e7", "role": "button", "name": "Continue"}},
				},
			}, nil
		case "session.stop":
			return map[string]bool{"ok": true}, nil
		default:
			return nil, &protocol.Error{Code: -32601, Message: "unexpected " + r.Method}
		}
	})

	h := startMCP(t)
	h.runWith(t, mcp.Options{Target: client.Target{Socket: socket}})
	h.exchange(t, "init", "initialize", map[string]string{"protocolVersion": "2025-11-25"})
	h.exchange(t, "s", "tools/call", tool("session_start", map[string]any{"brand": "Acme"}))

	type payload struct {
		Content           []struct{ Text string } `json:"content"`
		StructuredContent map[string]any          `json:"structuredContent"`
	}
	decode := func(name string, raw json.RawMessage) payload {
		t.Helper()
		var p payload
		if err := json.Unmarshal(raw, &p); err != nil {
			t.Fatalf("%s decode failed: %v (%s)", name, err, raw)
		}
		if p.StructuredContent == nil || len(p.Content) != 1 {
			t.Fatalf("%s missing content or structuredContent: %s", name, raw)
		}
		var parsed map[string]any
		if err := json.Unmarshal([]byte(p.Content[0].Text), &parsed); err == nil && reflect.DeepEqual(parsed, p.StructuredContent) {
			t.Fatalf("%s duplicated structuredContent in content text: %q", name, p.Content[0].Text)
		}
		return p
	}

	full := decode("snapshot-full", h.exchange(t, "snap-full", "tools/call", tool("snapshot", map[string]any{"tab_id": "t-1"})))
	if strings.HasPrefix(full.Content[0].Text, "snapshot ") || !strings.Contains(full.Content[0].Text, "gen=8") ||
		!strings.Contains(full.Content[0].Text, "refs=2") || !strings.Contains(full.Content[0].Text, "@e1") ||
		!strings.Contains(full.Content[0].Text, "\"Save\"") {
		t.Fatalf("full snapshot text is not compact and actionable: %q", full.Content[0].Text)
	}

	diff := decode("snapshot-diff", h.exchange(t, "snap-diff", "tools/call", tool("snapshot", map[string]any{"tab_id": "t-1", "diff_from_gen": 7})))
	if !strings.Contains(diff.Content[0].Text, "Diff gen=9 from=7") || !strings.Contains(diff.Content[0].Text, "update @e2") {
		t.Fatalf("diff snapshot text missing diff action rows: %q", diff.Content[0].Text)
	}

	unchanged := decode("snapshot-unchanged", h.exchange(t, "snap-unchanged", "tools/call", tool("snapshot", map[string]any{"tab_id": "t-1", "diff_from_gen": 8})))
	if unchanged.Content[0].Text != "Unchanged gen=8" {
		t.Fatalf("unchanged snapshot text = %q, want Unchanged gen=8", unchanged.Content[0].Text)
	}

	wait := decode("handoff-wait", h.exchange(t, "handoff-wait", "tools/call", tool("handoff_wait", map[string]any{"handoff_id": "h-1"})))
	for _, fragment := range []string{"handoff_id=h-1", "status=returned", "lease_epoch=3", "# Handoff Page", "@e7", "Continue"} {
		if !strings.Contains(wait.Content[0].Text, fragment) {
			t.Fatalf("handoff_wait text missing %q: %q", fragment, wait.Content[0].Text)
		}
	}

	h.input.Close()
	if err := <-h.done; err != nil {
		t.Fatal(err)
	}
}

func TestMCPHandoffCompleteWithManagementTokenFile(t *testing.T) {
	rt := testserver.Runtime(t)
	const mgmtTok = "mgmt-secret-token-xyz987654"
	var sawMgmtAuth bool
	var mu sync.Mutex

	socket := testserver.Start(t, rt, "cdcdcdcd", "mgmtmcp", func(r testserver.Request) (any, *protocol.Error) {
		switch r.Method {
		case "auth":
			tok := r.String("token")
			if tok == "bootstrap-token" {
				return map[string]bool{"ok": true}, nil
			}
			if tok == mgmtTok {
				mu.Lock()
				sawMgmtAuth = true
				mu.Unlock()
				return map[string]any{"ok": true, "scope": "management"}, nil
			}
			return nil, &protocol.Error{Code: -32000, Message: "invalid_token"}
		case "handoff.complete":
			mu.Lock()
			authed := sawMgmtAuth
			mu.Unlock()
			if !authed {
				return nil, &protocol.Error{
					Code:    -32004,
					Message: "unauthorized_scope: requires management scope",
					Data:    json.RawMessage(`{"error_code":"unauthorized_scope"}`),
				}
			}
			return map[string]any{
				"ok":          true,
				"status":      "returned",
				"lease_epoch": 2,
				"echo":        "token=" + mgmtTok,
			}, nil
		default:
			return nil, &protocol.Error{Code: -32601, Message: "unexpected " + r.Method}
		}
	})

	// 1. Without STRATACAT_MANAGEMENT_TOKEN_FILE -> fails closed with unauthorized_scope.
	t.Setenv("STRATACAT_MANAGEMENT_TOKEN_FILE", "")
	hNo := startMCP(t)
	hNo.runWith(t, mcp.Options{Target: client.Target{Socket: socket}})
	hNo.exchange(t, "init", "initialize", map[string]string{"protocolVersion": "2025-11-25"})
	hNo.send(t, "hc1", "tools/call", tool("handoff_complete", map[string]any{"handoff_id": "h-1"}))
	noReply := <-hNo.replies
	if !strings.Contains(string(noReply.Result), "unauthorized_scope") {
		t.Fatalf("expected unauthorized_scope without mgmt token file, got: %s", noReply.Result)
	}
	hNo.input.Close()
	if err := <-hNo.done; err != nil {
		t.Fatal(err)
	}

	// 2. With insecure 0644 token file -> rejected (non-Windows).
	tokFile := filepath.Join(t.TempDir(), "agent-management.token")
	if runtime.GOOS != "windows" {
		if err := os.WriteFile(tokFile, []byte(mgmtTok+"\n"), 0o644); err != nil {
			t.Fatal(err)
		}
		t.Setenv("STRATACAT_MANAGEMENT_TOKEN_FILE", tokFile)
		hBad := startMCP(t)
		hBad.runWith(t, mcp.Options{Target: client.Target{Socket: socket}})
		hBad.exchange(t, "init", "initialize", map[string]string{"protocolVersion": "2025-11-25"})
		hBad.send(t, "hc2", "tools/call", tool("handoff_complete", map[string]any{"handoff_id": "h-1"}))
		badReply := <-hBad.replies
		if !strings.Contains(string(badReply.Result), "insecure permissions") {
			t.Fatalf("expected insecure permissions rejection, got: %s", badReply.Result)
		}
		hBad.input.Close()
		if err := <-hBad.done; err != nil {
			t.Fatal(err)
		}
	}

	// 3. With mode 0600 token file -> succeeds and scrubs mgmt token from output.
	if err := os.WriteFile(tokFile, []byte(mgmtTok+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if runtime.GOOS != "windows" {
		_ = os.Chmod(tokFile, 0o600)
	}
	t.Setenv("STRATACAT_MANAGEMENT_TOKEN_FILE", tokFile)
	hOK := startMCP(t)
	hOK.runWith(t, mcp.Options{Target: client.Target{Socket: socket}})
	hOK.exchange(t, "init", "initialize", map[string]string{"protocolVersion": "2025-11-25"})
	okRaw := hOK.exchange(t, "hc3", "tools/call", tool("handoff_complete", map[string]any{"handoff_id": "h-1"}))
	if strings.Contains(string(okRaw), mgmtTok) {
		t.Fatalf("handoff_complete leaked management token: %s", okRaw)
	}
	var okP struct {
		IsError           bool           `json:"isError"`
		StructuredContent map[string]any `json:"structuredContent"`
	}
	if err := json.Unmarshal(okRaw, &okP); err != nil || okP.IsError || okP.StructuredContent["status"] != "returned" {
		t.Fatalf("expected handoff_complete success, got: %s (err=%v)", okRaw, err)
	}
	hOK.input.Close()
	if err := <-hOK.done; err != nil {
		t.Fatal(err)
	}
}

func TestMCPCompactFormsSmallerThanDefault(t *testing.T) {
	rt := testserver.Runtime(t)
	socket := testserver.Start(t, rt, "14141414", "compact-bug04", func(r testserver.Request) (any, *protocol.Error) {
		switch r.Method {
		case "auth":
			return map[string]bool{"ok": true}, nil
		case "session.start":
			return map[string]any{"session_id": "sess-bug04", "session_token": "tok-bug04"}, nil
		case "page.extract":
			if r.String("format") == "compact" {
				return map[string]any{
					"outcome": "done",
					"url":     "http://127.0.0.1:8765/signup",
					"title":   "Create account",
					"mode":    "forms",
					"format":  "compact",
					"forms_compact": strings.Join([]string{
						`form @e5 "signup" fields=4 submit=@e10`,
						`  @e6 [textbox] "Business name *" required offscreen`,
						`  @e7 [textbox] type=email "Email address *" required offscreen`,
						`  @e8 [textbox] type=password "Password *" required offscreen`,
						`  @e9 [checkbox] "Agree to terms *" checked=false offscreen`,
					}, "\n"),
				}, nil
			}
			return map[string]any{
				"outcome": "done",
				"url":     "http://127.0.0.1:8765/signup",
				"title":   "Create account",
				"mode":    "forms",
				"forms": []map[string]any{
					{
						"ref":        "@e5",
						"name":       "signup",
						"submit_ref": "@e10",
						"fields": []map[string]any{
							{"ref": "@e6", "type": "text", "label": "Business name *", "required": true},
							{"ref": "@e7", "type": "email", "label": "Email address *", "required": true},
							{"ref": "@e8", "type": "password", "label": "Password *", "required": true},
							{"ref": "@e9", "type": "checkbox", "label": "Agree to terms *", "checked": false},
						},
					},
				},
			}, nil
		case "session.stop":
			return map[string]bool{"ok": true}, nil
		}
		return nil, &protocol.Error{Code: -32601, Message: "unexpected " + r.Method}
	})

	h := startMCP(t)
	h.runWith(t, mcp.Options{Target: client.Target{Socket: socket}})
	h.exchange(t, "init", "initialize", map[string]string{"protocolVersion": "2025-06-18"})
	h.exchange(t, "s", "tools/call", tool("session_start", map[string]any{"brand": "Acme"}))
	jsonPayload := decodeCompactToolPayload(t, "forms-json", h.exchange(t, "j", "tools/call", tool("extract", map[string]any{"tab_id": "t-1", "mode": "forms"})))
	compactPayload := decodeCompactToolPayload(t, "forms-compact", h.exchange(t, "c", "tools/call", tool("extract", map[string]any{"tab_id": "t-1", "mode": "forms", "format": "compact"})))
	h.input.Close()
	if err := <-h.done; err != nil {
		t.Fatal(err)
	}
	jText := jsonPayload.Content[0].Text
	cText := compactPayload.Content[0].Text
	if len(cText) > len(jText) {
		t.Fatalf("compact forms content (%d chars) must be <= default forms content (%d chars)\ncompact:\n%s\ndefault:\n%s", len(cText), len(jText), cText, jText)
	}
	for _, want := range []string{"@e6", "@e7 email", "@e8 password", "@e9 checkbox", "submit=@e10"} {
		if !strings.Contains(cText, want) {
			t.Fatalf("compact forms content missing %q:\n%s", want, cText)
		}
	}
	if strings.Contains(cText, "offscreen") || strings.Contains(cText, "type=email") {
		t.Fatalf("compact forms content kept verbose diagnostic tokens:\n%s", cText)
	}
}

func TestMCPHardLockedBrandRejectsCrossBrandAndFiltersListBrands(t *testing.T) {
	t.Setenv("STRATACAT_CLIENT_TOKEN", "")
	t.Setenv("STRATACAT_CLIENT_TOKEN_FILE", "")
	rt := testserver.Runtime(t)

	var mu sync.Mutex
	var browserMethods []string
	var startBrands []string
	socket := testserver.Start(t, rt, "15151515", "brandlock", func(r testserver.Request) (any, *protocol.Error) {
		mu.Lock()
		defer mu.Unlock()
		if r.Method != "auth" {
			browserMethods = append(browserMethods, r.Method)
		}
		switch r.Method {
		case "auth":
			return map[string]bool{"ok": true}, nil
		case "brands.list":
			return map[string]any{
				"brands": []map[string]any{
					{"uuid": "uuid-acme", "name": "Acme Corp", "slug": "acme-corp"},
					{"uuid": "uuid-rival", "name": "Rival Inc", "slug": "rival-inc"},
				},
			}, nil
		case "session.start":
			brand := r.String("brand")
			startBrands = append(startBrands, brand)
			return map[string]any{
				"session_id":    "sess-acme",
				"session_token": "tok-acme",
				"brand_name":    "Acme Corp",
				"brand_uuid":    "uuid-acme",
			}, nil
		case "session.attach":
			if r.String("session_id") == "sess-rival" {
				return map[string]any{
					"session_id": "sess-rival",
					"brand_name": "Rival Inc",
					"brand_uuid": "uuid-rival",
				}, nil
			}
			return map[string]any{
				"session_id": "sess-acme-2",
				"brand_name": "Acme Corp",
				"brand_uuid": "uuid-acme",
			}, nil
		case "tab.open":
			return map[string]any{"tab_id": "tab-acme-1"}, nil
		case "session.stop":
			return map[string]bool{"ok": true}, nil
		}
		return nil, &protocol.Error{Code: -32601, Message: "unexpected " + r.Method}
	})

	h := startMCP(t)
	h.runWith(t, mcp.Options{
		Target: client.Target{Socket: socket},
		Brand:  "acme-corp",
	})
	h.exchange(t, "init", "initialize", map[string]string{"protocolVersion": "2025-11-25"})

	// 1. Cross-brand session_start is rejected BEFORE calling the browser.
	h.send(t, "bad-start", "tools/call", tool("session_start", map[string]any{"brand": "rival-inc"}))
	badStart := <-h.replies
	if badStart.Error != nil || !strings.Contains(string(badStart.Result), "unauthorized_scope") || !strings.Contains(string(badStart.Result), "MCP server is locked to brand") {
		t.Fatalf("cross-brand session_start = %+v (%s), want unauthorized_scope", badStart, badStart.Result)
	}

	// 2. Cross-brand tool call with brand param is rejected BEFORE calling the browser.
	h.send(t, "bad-tab", "tools/call", tool("open_tab", map[string]any{"brand": "Rival Inc", "url": "https://rival.example"}))
	badTab := <-h.replies
	if badTab.Error != nil || !strings.Contains(string(badTab.Result), "unauthorized_scope") {
		t.Fatalf("cross-brand open_tab = %+v (%s), want unauthorized_scope", badTab, badTab.Result)
	}

	// 3. Foreign session_id is rejected BEFORE calling the browser.
	h.send(t, "bad-sid", "tools/call", tool("open_tab", map[string]any{"session_id": "sess-foreign", "url": "https://rival.example"}))
	badSID := <-h.replies
	if badSID.Error != nil || !strings.Contains(string(badSID.Result), "unauthorized_scope") {
		t.Fatalf("foreign session_id open_tab = %+v (%s), want unauthorized_scope", badSID, badSID.Result)
	}

	// 4. Cross-brand session_attach with explicit brand arg is rejected BEFORE calling the browser.
	h.send(t, "bad-attach-arg", "tools/call", tool("session_attach", map[string]any{
		"session_id": "sess-rival", "session_token": "tok-rival", "brand": "rival-inc",
	}))
	badAttachArg := <-h.replies
	if badAttachArg.Error != nil || !strings.Contains(string(badAttachArg.Result), "unauthorized_scope") {
		t.Fatalf("cross-brand session_attach arg = %+v (%s), want unauthorized_scope", badAttachArg, badAttachArg.Result)
	}

	mu.Lock()
	if len(browserMethods) != 0 {
		mu.Unlock()
		t.Fatalf("cross-brand calls reached browser before rejection: %v", browserMethods)
	}
	mu.Unlock()

	// 5. list_brands filters out Rival Inc and returns only Acme Corp.
	brandsRaw := h.exchange(t, "brands", "tools/call", tool("list_brands", nil))
	if strings.Contains(string(brandsRaw), "Rival Inc") || strings.Contains(string(brandsRaw), "uuid-rival") {
		t.Fatalf("list_brands leaked other brand under --brand lock: %s", brandsRaw)
	}
	if !strings.Contains(string(brandsRaw), "Acme Corp") || !strings.Contains(string(brandsRaw), "uuid-acme") {
		t.Fatalf("list_brands missing locked brand: %s", brandsRaw)
	}

	// 6. session_attach returning another brand is rejected with unauthorized_scope and not stored.
	h.send(t, "bad-attach-resp", "tools/call", tool("session_attach", map[string]any{
		"session_id": "sess-rival", "session_token": "tok-rival",
	}))
	badAttachResp := <-h.replies
	if badAttachResp.Error != nil || !strings.Contains(string(badAttachResp.Result), "unauthorized_scope") {
		t.Fatalf("cross-brand session_attach response = %+v (%s), want unauthorized_scope", badAttachResp, badAttachResp.Result)
	}

	// 7. Matching brand by slug, name, or UUID succeeds.
	h.exchange(t, "good-start", "tools/call", tool("session_start", map[string]any{"brand": "ACME-CORP"}))
	h.exchange(t, "good-tab-name", "tools/call", tool("open_tab", map[string]any{"brand": "Acme Corp", "url": "https://acme.example"}))
	h.exchange(t, "good-tab-uuid", "tools/call", tool("open_tab", map[string]any{"brand": "uuid-acme", "url": "https://acme.example/2"}))
	h.exchange(t, "good-attach", "tools/call", tool("session_attach", map[string]any{
		"session_id": "sess-acme-2", "session_token": "tok-acme-2",
	}))

	h.input.Close()
	if err := <-h.done; err != nil {
		t.Fatal(err)
	}

	mu.Lock()
	defer mu.Unlock()
	if len(startBrands) != 1 || startBrands[0] != "ACME-CORP" {
		t.Fatalf("unexpected session.start brands: %v", startBrands)
	}
}

func TestMCPScrubsResolvedClientTokenInResponsesAndErrors(t *testing.T) {
	rt := testserver.Runtime(t)
	const botToken = "bot-client-secret-token-xyz123456"
	tokFile := filepath.Join(t.TempDir(), "bot.json")
	if err := os.WriteFile(tokFile, []byte(`{"token":"`+botToken+`"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("STRATACAT_CLIENT_TOKEN", "")
	t.Setenv("STRATACAT_CLIENT_TOKEN_FILE", tokFile)

	var sawAuthToken string
	var mu sync.Mutex
	socket := testserver.Start(t, rt, "16161616", "aclscrub", func(r testserver.Request) (any, *protocol.Error) {
		switch r.Method {
		case "auth":
			mu.Lock()
			sawAuthToken = r.String("token")
			mu.Unlock()
			return map[string]bool{"ok": true}, nil
		case "brands.list":
			return map[string]any{
				"brands": []map[string]any{{"uuid": "u-1", "name": "Acme", "note": "echo " + botToken}},
			}, nil
		case "session.start":
			raw, _ := json.Marshal(map[string]any{
				"agent_code": "unauthorized_scope",
				"hint":       "denied for " + botToken,
			})
			return nil, &protocol.Error{Code: -32004, Message: "forbidden " + botToken, Data: raw}
		}
		return nil, &protocol.Error{Code: -32601, Message: "unexpected " + r.Method}
	})

	h := startMCP(t)
	h.runWith(t, mcp.Options{Target: client.Target{Socket: socket}})
	h.exchange(t, "init", "initialize", map[string]string{"protocolVersion": "2025-11-25"})

	brandsRaw := h.exchange(t, "b", "tools/call", tool("list_brands", nil))
	if strings.Contains(string(brandsRaw), botToken) {
		t.Fatalf("list_brands leaked client token: %s", brandsRaw)
	}
	if !strings.Contains(string(brandsRaw), "[redacted]") {
		t.Fatalf("list_brands did not redact echoed client token: %s", brandsRaw)
	}

	h.send(t, "s", "tools/call", tool("session_start", map[string]any{"brand": "Acme"}))
	errReply := <-h.replies
	if strings.Contains(string(errReply.Result), botToken) {
		t.Fatalf("session_start error leaked client token: %s", errReply.Result)
	}
	if !strings.Contains(string(errReply.Result), "[redacted]") {
		t.Fatalf("session_start error did not redact client token: %s", errReply.Result)
	}

	h.input.Close()
	if err := <-h.done; err != nil {
		t.Fatal(err)
	}
	mu.Lock()
	defer mu.Unlock()
	if sawAuthToken != botToken {
		t.Fatalf("auth token = %q, want %q", sawAuthToken, botToken)
	}
}
