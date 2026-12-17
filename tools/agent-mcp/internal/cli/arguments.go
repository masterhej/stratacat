package cli

import (
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"strconv"
	"strings"

	"brandbrowser-agent/internal/browser"
)

type command struct {
	tool       string
	positional []string
}

var commands = map[string]command{
	"brands":             {"list_brands", nil},
	"info":               {"agent_info", nil},
	"health":             {"agent_health", nil},
	"status":             {"agent_health", nil},
	"session start":      {"session_start", []string{"brand"}},
	"session attach":     {"session_attach", []string{"session_id", "session_token"}},
	"session detach":     {"session_detach", nil},
	"session status":     {"session_status", nil},
	"session heartbeat":  {"session_heartbeat", nil},
	"session renew":      {"session_renew", nil},
	"session stop":       {"session_stop", nil},
	"session force-stop": {"session_force_stop", []string{"target_session_id"}},
	"events":             {"events_poll", nil},
	"lock":               {"brand_lock", []string{"name"}},
	"tabs":               {"list_tabs", nil},
	"open":               {"open_tab", []string{"url"}},
	"claim":              {"claim_tab", []string{"tab_id"}},
	"close":              {"close_tab", []string{"tab_id"}},
	"release":            {"release_tab", []string{"tab_id"}},
	"navigate":           {"navigate", []string{"tab_id", "url"}},
	"snapshot":           {"snapshot", []string{"tab_id"}},
	"observe":            {"observe", []string{"tab_id"}},
	"find":               {"find", []string{"tab_id"}},
	"extract":            {"extract", []string{"tab_id"}},
	"fetch":              {"brand_fetch", []string{"tab_id", "url"}},
	"screenshot":         {"screenshot", []string{"tab_id"}},
	"save-pdf":           {"save_pdf", []string{"tab_id", "path_in_download_root"}},
	"eval":               {"evaluate", []string{"tab_id", "expression"}},
	"downloads list":     {"downloads_list", nil},
	"downloads read":     {"downloads_read", []string{"id"}},
	"downloads history":  {"downloads_history", nil},
	"credential status":  {"credential_status", nil},
	"credential list":    {"credential_list", []string{"tab_id"}},
	"credential fill":    {"credential_fill", []string{"tab_id", "password_ref"}},
	"credential generate-password": {"credential_generate_password", []string{"tab_id", "password_ref", "request_id"}},
	"bookmarks list":     {"bookmarks_list", nil},
	"bookmarks add":      {"bookmarks_add", []string{"url"}},
	"bookmarks remove":   {"bookmarks_remove", []string{"id"}},
	"history search":     {"history_search", nil},
	"click":              {"click", []string{"tab_id", "ref"}},
	"hover":              {"hover", []string{"tab_id", "ref"}},
	"drag":               {"drag", []string{"tab_id", "from_ref", "to_ref"}},
	"scroll":             {"scroll", []string{"tab_id", "ref"}},
	"fill":               {"fill", []string{"tab_id", "ref", "text"}},
	"fill-secret":        {"fill_secret", []string{"tab_id", "ref", "secret_ref"}},
	"fill-http-auth":     {"fill_http_auth", []string{"tab_id"}},
	"insert":             {"insert_text", []string{"tab_id", "text"}},
	"press":              {"press_key", []string{"tab_id", "key"}},
	"select":             {"select_option", []string{"tab_id", "ref", "value"}},
	"batch":              {"batch_actions", []string{"tab_id", "steps"}},
	"upload":             {"upload_file", []string{"tab_id", "ref"}},
	"wait":               {"wait_for", []string{"tab_id"}},
	"dialog":             {"handle_dialog", []string{"tab_id"}},
	"network log":        {"network_log", []string{"tab_id"}},
	"network capture":    {"network_capture", []string{"tab_id"}},
	"network body":       {"network_body", []string{"tab_id", "id"}},
	"console":            {"console_log", []string{"tab_id"}},
	"handoff":            {"request_human_handoff", []string{"tab_id", "reason"}},
	"handoff request":    {"request_human_handoff", []string{"tab_id", "reason"}},
	"handoff status":     {"handoff_status", []string{"handoff_id"}},
	"handoff wait":       {"handoff_wait", []string{"handoff_id"}},
	"handoff complete":   {"handoff_complete", []string{"handoff_id"}},
}

type argument struct {
	property browser.Property
	value    json.RawMessage
	list     []string
	objects  []json.RawMessage
}

func (a *argument) String() string   { return string(a.value) }
func (a *argument) IsBoolFlag() bool { return a.property.Type == "boolean" }
func (a *argument) Set(s string) error {
	var value any
	var err error
	switch a.property.Type {
	case "string":
		if len(a.property.Enum) > 0 {
			valid := false
			for _, item := range a.property.Enum {
				valid = valid || item == s
			}
			if !valid {
				return fmt.Errorf("expected one of %s", strings.Join(a.property.Enum, ", "))
			}
		}
		value = s
	case "integer":
		value, err = strconv.ParseInt(s, 10, 64)
	case "number":
		value, err = strconv.ParseFloat(s, 64)
	case "boolean":
		value, err = strconv.ParseBool(s)
	case "array":
		if a.property.Items != nil && a.property.Items.Type == "object" {
			return a.appendObjectSpec(s)
		}
		var items []string
		if strings.HasPrefix(s, "[") && json.Unmarshal([]byte(s), &items) == nil {
			return a.appendItems(items...)
		}
		return a.appendItems(s)
	case "object":
		var object map[string]json.RawMessage
		if err := json.Unmarshal([]byte(s), &object); err != nil || object == nil {
			return errors.New("expected a JSON object")
		}
		for _, key := range a.property.Required {
			if object[key] == nil {
				return fmt.Errorf("missing %s", key)
			}
		}
		value = object
	}
	if err != nil {
		return err
	}
	a.value, err = json.Marshal(value)
	return err
}

func (a *argument) appendItems(items ...string) error {
	if a.list == nil {
		a.list = []string{}
	}
	a.list = append(a.list, items...)
	var err error
	a.value, err = json.Marshal(a.list)
	return err
}

func (a *argument) appendObjectSpec(s string) error {
	trimmed := strings.TrimSpace(s)
	if strings.HasPrefix(trimmed, "[") {
		var items []json.RawMessage
		if err := json.Unmarshal([]byte(trimmed), &items); err != nil {
			return errors.New("expected a JSON array of objects")
		}
		if len(items) == 0 {
			return errors.New("expected a non-empty JSON array of objects")
		}
		return a.appendObjects(items...)
	}
	var object map[string]json.RawMessage
	if err := json.Unmarshal([]byte(trimmed), &object); err != nil || object == nil {
		return errors.New("expected a JSON object or a JSON array of objects")
	}
	return a.appendObjects(json.RawMessage(trimmed))
}

func (a *argument) appendObjects(items ...json.RawMessage) error {
	if a.objects == nil {
		a.objects = []json.RawMessage{}
	}
	for _, item := range items {
		var object map[string]json.RawMessage
		if err := json.Unmarshal(item, &object); err != nil || object == nil {
			return errors.New("expected array items to be objects")
		}
		if err := validateObject(object, a.property.Items); err != nil {
			return err
		}
		a.objects = append(a.objects, item)
	}
	var err error
	a.value, err = json.Marshal(a.objects)
	return err
}

func validateObject(object map[string]json.RawMessage, schema *browser.Property) error {
	if schema == nil {
		return nil
	}
	for _, key := range schema.Required {
		if value := object[key]; value == nil || string(value) == "null" {
			return fmt.Errorf("missing %s", key)
		}
	}
	for key, property := range schema.Properties {
		raw := object[key]
		if raw == nil || len(property.Enum) == 0 {
			continue
		}
		var value string
		if err := json.Unmarshal(raw, &value); err != nil {
			return fmt.Errorf("%s must be a string", key)
		}
		valid := false
		for _, item := range property.Enum {
			valid = valid || item == value
		}
		if !valid {
			return fmt.Errorf("%s must be one of %s", key, strings.Join(property.Enum, ", "))
		}
	}
	return nil
}

func commandArgs(fs *flag.FlagSet, args []string, cmd command, tool browser.Tool, globalBrand *string, globalSession *browser.SessionHandle) (map[string]json.RawMessage, string, error) {
	fields := make(map[string]*argument)
	properties := make(map[string]browser.Property, len(tool.InputSchema.Properties))
	for key, property := range tool.InputSchema.Properties {
		properties[key] = property
	}
	_, hasPluralPaths := properties["paths"]
	for key, property := range properties {
		if (key == "session_id" && tool.Session) || (key == "path" && hasPluralPaths) {
			continue
		}
		name := strings.ReplaceAll(key, "_", "-")
		arg := &argument{property: property}
		fields[key] = arg
		if fs.Lookup(name) != nil {
			continue
		}
		description := property.Description
		if description == "" {
			description = property.Type
		}
		switch {
		case property.Type == "array" && property.Items != nil && property.Items.Type == "object":
			description = "Pass a JSON array of objects or repeat JSON objects"
		case property.Type == "array":
			description = "Repeat this flag or pass a JSON array"
		case property.Type == "object":
			description = "Pass a JSON object"
		}
		fs.Var(arg, name, description)
	}
	for alias, key := range map[string]string{"tab": "tab_id", "path": "paths", "asset-id": "asset_ids", "origin": "allowed_origins"} {
		if arg := fields[key]; arg != nil && fs.Lookup(alias) == nil {
			canonical := "--" + strings.ReplaceAll(key, "_", "-")
			if arg.property.Type == "array" {
				fs.Func(alias, "Append one item to "+canonical, func(item string) error {
					return arg.appendItems(item)
				})
			} else {
				fs.Var(arg, alias, "Alias for "+canonical)
			}
		}
	}
	var output string
	if tool.Name == "screenshot" {
		fs.StringVar(&output, "o", "", "Write the decoded image to this path")
	}
	if err := parseFlags(fs, args); err != nil {
		return nil, "", err
	}
	if globalBrand != nil && *globalBrand != "" {
		if arg := fields["brand"]; arg != nil && arg.value == nil {
			if err := arg.Set(*globalBrand); err != nil {
				return nil, "", fmt.Errorf("brand: %w", err)
			}
		}
	}
	positional := fs.Args()
	for _, key := range cmd.positional {
		if len(positional) == 0 {
			break
		}
		arg := fields[key]
		if arg == nil {
			continue
		}
		if arg.value == nil {
			if err := arg.Set(positional[0]); err != nil {
				return nil, "", fmt.Errorf("%s: %w", key, err)
			}
			positional = positional[1:]
		}
	}
	if len(positional) != 0 {
		return nil, "", fmt.Errorf("unexpected positional argument %q", positional[0])
	}
	if !tool.Session && globalSession != nil {
		if arg := fields["session_id"]; arg != nil && arg.value == nil && globalSession.ID != "" {
			if err := arg.Set(globalSession.ID); err != nil {
				return nil, "", fmt.Errorf("session_id: %w", err)
			}
		}
		if arg := fields["session_token"]; arg != nil && arg.value == nil && globalSession.Token != "" {
			if err := arg.Set(globalSession.Token); err != nil {
				return nil, "", fmt.Errorf("session_token: %w", err)
			}
		}
	}
	params := make(map[string]json.RawMessage)
	for key, arg := range fields {
		if arg.value != nil {
			params[key] = arg.value
		}
	}
	for _, key := range tool.InputSchema.Required {
		if params[key] == nil {
			return nil, "", fmt.Errorf("missing --%s", strings.ReplaceAll(key, "_", "-"))
		}
	}
	return params, output, nil
}
