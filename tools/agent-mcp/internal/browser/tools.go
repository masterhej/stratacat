// Package browser defines the tool and parameter names shared by MCP and the CLI.
package browser

import (
	"context"
	"encoding/json"
	"time"
)

type Property struct {
	Type        string              `json:"type"`
	Description string              `json:"description,omitempty"`
	Enum        []string            `json:"enum,omitempty"`
	Default     any                 `json:"default,omitempty"`
	Examples    []any               `json:"examples,omitempty"`
	Items       *Property           `json:"items,omitempty"`
	Properties  map[string]Property `json:"properties,omitempty"`
	Required    []string            `json:"required,omitempty"`
}

type Schema struct {
	Type                 string              `json:"type"`
	Properties           map[string]Property `json:"properties"`
	Required             []string            `json:"required,omitempty"`
	AdditionalProperties bool                `json:"additionalProperties,omitempty"`
}

type Tool struct {
	Name            string           `json:"name"`
	Description     string           `json:"description"`
	InputSchema     Schema           `json:"inputSchema"`
	Annotations     *ToolAnnotations `json:"annotations,omitempty"`
	OutputSchema    json.RawMessage  `json:"outputSchema,omitempty"`
	Method          string           `json:"-"`
	Session         bool             `json:"-"`
	Lane            string           `json:"-"`
	AuthTier        string           `json:"-"`
	SensitiveFields []string         `json:"-"`
	SelectorParams  []string         `json:"-"`
}

// Tools is the single generated MCP surface described by schemas/v1.
var Tools = GeneratedTools

var coreToolSet = map[string]bool{
	"list_brands":           true,
	"session_start":         true,
	"session_stop":          true,
	"open_tab":              true,
	"list_tabs":             true,
	"close_tab":             true,
	"navigate":              true,
	"observe":               true,
	"extract":               true,
	"snapshot":              true,
	"find":                  true,
	"click":                 true,
	"batch_actions":         true,
	"fill_secret":           true,
	"upload_file":           true,
	"wait_for":              true,
	"handle_dialog":         true,
	"request_human_handoff": true,
	"handoff_wait":          true,
	"screenshot":            true,
}

var browseToolSet = map[string]bool{
	"session_start":         true,
	"session_stop":          true,
	"open_tab":              true,
	"list_tabs":             true,
	"close_tab":             true,
	"navigate":              true,
	"observe":               true,
	"find":                  true,
	"extract":               true,
	"batch_actions":         true,
	"request_human_handoff": true,
	"handoff_wait":          true,
}

// ToolsForToolset returns the exposed tool list for "all" (default), "core", or "browse".
func ToolsForToolset(toolset string) []Tool {
	var allowed map[string]bool
	switch toolset {
	case "core":
		allowed = coreToolSet
	case "browse":
		allowed = browseToolSet
	default:
		return Tools
	}
	out := make([]Tool, 0, len(allowed))
	for _, t := range Tools {
		if allowed[t.Name] {
			out = append(out, t)
		}
	}
	return out
}

// IsToolAllowedInToolset reports whether toolName (or its legacy alias) is enabled
// in the active MCP toolset.
func IsToolAllowedInToolset(toolset, toolName string) bool {
	if toolset == "" || toolset == "all" {
		return true
	}
	canonical := toolName
	if mapped, ok := legacyToolAliases[toolName]; ok {
		canonical = mapped
	}
	switch toolset {
	case "core":
		return coreToolSet[canonical]
	case "browse":
		return browseToolSet[canonical]
	default:
		return true
	}
}

// Short aliases keep callers using either canonical or abbreviated names working
// while tools/list exposes only the canonical generated names.
var legacyToolAliases = map[string]string{
	"fetch":           "brand_fetch",
	"input_batch":     "batch_actions",
	"request_handoff": "request_human_handoff",
}

func lookupCanonical(name string) (Tool, bool) {
	for _, tool := range Tools {
		if tool.Name == name {
			return tool, true
		}
	}
	return Tool{}, false
}

func Lookup(name string) (Tool, bool) {
	if tool, ok := lookupCanonical(name); ok {
		return tool, true
	}
	canonical, aliased := legacyToolAliases[name]
	if !aliased {
		return Tool{}, false
	}
	tool, ok := lookupCanonical(canonical)
	if ok {
		tool.Name = name
	}
	return tool, ok
}

// PrepareCall gives Gecko an absolute batch deadline that includes time spent
// queued, and leaves the transport time to receive the terminal result.
func PrepareCall(ctx context.Context, method string, args map[string]json.RawMessage) (context.Context, context.CancelFunc) {
	if method == "input.batch" {
		ms := int64(60000)
		if raw := args["timeout_ms"]; raw != nil {
			var requested int64
			if json.Unmarshal(raw, &requested) == nil && requested > 0 && requested <= 120000 {
				ms = requested
			}
		}
		deadline := time.Now().Add(time.Duration(ms) * time.Millisecond)
		buffer := 5 * time.Second
		if parent, ok := ctx.Deadline(); ok {
			remaining := time.Until(parent)
			buffer = min(buffer, max(remaining, 0)/4)
			if limit := parent.Add(-buffer); limit.Before(deadline) {
				deadline = limit
			}
		}
		args["deadline_ms"], _ = json.Marshal(deadline.UnixMilli())
		return context.WithDeadline(ctx, deadline.Add(buffer))
	}
	timeout := callTimeout(args)
	if method == "handoff.wait" {
		var secs int64
		if raw := args["timeout_s"]; raw == nil || json.Unmarshal(raw, &secs) != nil || secs <= 0 {
			timeout = max(timeout, 315*time.Second)
		}
	}
	return context.WithTimeout(ctx, timeout)
}

func callTimeout(args map[string]json.RawMessage) time.Duration {
	const defaultTimeout = 60 * time.Second
	const maxTimeout = 3600 * time.Second
	resolved := defaultTimeout

	var ms int64
	if json.Unmarshal(args["timeout_ms"], &ms) == nil &&
		ms > 0 && ms < (1<<63-1)/int64(time.Millisecond)-5000 {
		candidate := time.Duration(ms)*time.Millisecond + 5*time.Second
		if candidate > resolved {
			resolved = candidate
		}
	}
	for _, key := range []string{"timeout_s", "wait_timeout_s"} {
		var secs int64
		if json.Unmarshal(args[key], &secs) == nil && secs > 0 && secs <= 3600 {
			candidate := time.Duration(secs)*time.Second + 15*time.Second
			if candidate > resolved {
				resolved = candidate
			}
		}
	}
	if resolved > maxTimeout {
		return maxTimeout
	}
	return resolved
}

type SessionHandle struct {
	ID        string `json:"session_id"`
	Token     string `json:"session_token"`
	BrandName string `json:"brand_name,omitempty"`
	BrandUUID string `json:"brand_uuid,omitempty"`
	Durable   bool   `json:"durable,omitempty"`
}

type Screenshot struct {
	MIMEType string `json:"mime_type"`
	Base64   string `json:"data_base64"`
	Path     string `json:"path"`
}

func IsSupportedImageMIME(mime string) bool {
	return mime == "image/png" || mime == "image/webp" || mime == "image/jpeg"
}
