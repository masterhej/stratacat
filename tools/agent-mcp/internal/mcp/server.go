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
	"sort"
	"strconv"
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

func decodeToolObject(payload []byte) map[string]any {
	dec := json.NewDecoder(bytes.NewReader(payload))
	dec.UseNumber()
	var obj map[string]any
	if err := dec.Decode(&obj); err != nil || obj == nil {
		return nil
	}
	return obj
}

func canonicalToolName(toolName string) string {
	switch toolName {
	case "fetch":
		return "brand_fetch"
	case "input_batch":
		return "batch_actions"
	case "request_handoff":
		return "request_human_handoff"
	default:
		return toolName
	}
}

func asObject(v any) map[string]any {
	m, _ := v.(map[string]any)
	return m
}

func asList(v any) []any {
	a, _ := v.([]any)
	return a
}

func scalarString(v any) string {
	switch x := v.(type) {
	case nil:
		return ""
	case string:
		return x
	case json.Number:
		return x.String()
	case bool:
		return strconv.FormatBool(x)
	case float64:
		return strconv.FormatFloat(x, 'f', -1, 64)
	case float32:
		return strconv.FormatFloat(float64(x), 'f', -1, 32)
	case int:
		return strconv.Itoa(x)
	case int64:
		return strconv.FormatInt(x, 10)
	case uint64:
		return strconv.FormatUint(x, 10)
	default:
		return ""
	}
}

func firstString(obj map[string]any, keys ...string) string {
	for _, key := range keys {
		if s := scalarString(obj[key]); s != "" {
			return s
		}
	}
	return ""
}

func boolValue(v any) (bool, bool) {
	b, ok := v.(bool)
	return b, ok
}

func boolTrue(obj map[string]any, key string) bool {
	b, ok := boolValue(obj[key])
	return ok && b
}

func quoteText(s string) string {
	return strconv.Quote(s)
}

func clipRunes(s string, max int) string {
	if max <= 0 {
		return ""
	}
	runes := []rune(s)
	if len(runes) <= max {
		return s
	}
	if max <= 3 {
		return string(runes[:max])
	}
	return string(runes[:max-3]) + "..."
}

func compactJSONValue(v any, max int) string {
	if s := scalarString(v); s != "" {
		return clipRunes(s, max)
	}
	raw, err := json.Marshal(v)
	if err != nil {
		return ""
	}
	return clipRunes(string(raw), max)
}

func pageHeaderLines(obj map[string]any) []string {
	title := firstString(obj, "title")
	url := firstString(obj, "url")
	if title != "" {
		if url != "" {
			return []string{"# " + title, url}
		}
		return []string{"# " + title}
	}
	if url != "" {
		return []string{"Page " + url}
	}
	return nil
}

func paginationLine(obj map[string]any) string {
	var parts []string
	if boolTrue(obj, "truncated") {
		parts = append(parts, "truncated=true")
	}
	for _, key := range []string{"next_cursor", "next_offset"} {
		if v := scalarString(obj[key]); v != "" && v != "0" {
			parts = append(parts, key+"="+v)
		}
	}
	if continuation := obj["continuation"]; continuation != nil {
		if s := scalarString(continuation); s != "" {
			parts = append(parts, "continuation="+s)
		} else if m := asObject(continuation); m != nil {
			if cursor := firstString(m, "cursor", "next_cursor", "token"); cursor != "" {
				parts = append(parts, "continuation="+cursor)
			}
		}
	}
	return strings.Join(parts, " ")
}

func appendPagination(lines []string, obj map[string]any) []string {
	if line := paginationLine(obj); line != "" {
		lines = append(lines, line)
	}
	return lines
}

func sensitiveOutputKey(key string) bool {
	lower := strings.ToLower(key)
	for _, needle := range []string{"password", "passwd", "secret", "token", "nonce", "csrf", "authorization", "cookie"} {
		if strings.Contains(lower, needle) {
			return true
		}
	}
	return false
}

type formGroup struct {
	form   map[string]any
	fields []any
}

func formsList(v any) []any {
	if direct := asList(v); direct != nil {
		return direct
	}
	if obj := asObject(v); obj != nil {
		return asList(obj["forms"])
	}
	return nil
}

func normalizeFormGroups(forms []any) []formGroup {
	grouped := false
	for _, raw := range forms {
		form := asObject(raw)
		if len(asList(form["fields"])) != 0 || len(asList(form["controls"])) != 0 {
			grouped = true
			break
		}
	}
	if grouped {
		groups := make([]formGroup, 0, len(forms))
		for _, raw := range forms {
			form := asObject(raw)
			fields := asList(form["fields"])
			if fields == nil {
				fields = asList(form["controls"])
			}
			groups = append(groups, formGroup{form: form, fields: fields})
		}
		return groups
	}

	groups := make([]formGroup, 0, 1)
	indexByKey := make(map[string]int)
	for _, raw := range forms {
		field := asObject(raw)
		if field == nil {
			continue
		}
		formValue := field["form"]
		if formValue == nil {
			formValue = field["form_ref"]
		}
		if formValue == nil {
			formValue = field["formRef"]
		}
		if formValue == nil {
			formValue = field["form_index"]
		}
		key := scalarString(formValue)
		formObj := asObject(formValue)
		if key == "" && formObj != nil {
			key = firstString(formObj, "ref", "name", "id")
		}
		if key == "" {
			key = "default"
		}
		groupIndex, exists := indexByKey[key]
		if !exists {
			if formObj == nil && strings.HasPrefix(key, "@") {
				formObj = map[string]any{"ref": key}
			}
			groups = append(groups, formGroup{form: formObj})
			groupIndex = len(groups) - 1
			indexByKey[key] = groupIndex
		}
		groups[groupIndex].fields = append(groups[groupIndex].fields, raw)
	}
	return groups
}

func optionListString(v any) string {
	options := asList(v)
	if len(options) == 0 {
		return ""
	}
	vals := make([]string, 0, min(len(options), 6))
	for _, raw := range options {
		if len(vals) == 6 {
			break
		}
		if obj := asObject(raw); obj != nil {
			if s := firstString(obj, "label", "value", "text", "name"); s != "" {
				vals = append(vals, s)
			}
			continue
		}
		if s := scalarString(raw); s != "" {
			vals = append(vals, s)
		}
	}
	if len(options) > len(vals) {
		vals = append(vals, "...")
	}
	return "[" + strings.Join(vals, ",") + "]"
}

func formFieldLine(field map[string]any) string {
	ref := firstString(field, "ref")
	role := firstString(field, "role", "input_type", "type", "tag")
	if role == "" {
		role = "control"
	}
	label := firstString(field, "label", "name", "placeholder", "aria_label")
	parts := []string{}
	if ref != "" {
		parts = append(parts, ref)
	} else {
		parts = append(parts, "-")
	}
	parts = append(parts, role, quoteText(label))
	if boolTrue(field, "required") {
		parts = append(parts, "required")
	}
	if checked, exists := boolValue(field["checked"]); exists {
		if checked {
			parts = append(parts, "checked")
		} else {
			parts = append(parts, "checked=false")
		}
	}
	if boolTrue(field, "disabled") {
		parts = append(parts, "disabled")
	}
	if boolTrue(field, "invalid") {
		parts = append(parts, "invalid")
	}
	inputType := strings.ToLower(firstString(field, "input_type", "type"))
	sensitive := boolTrue(field, "sensitive") || boolTrue(field, "value_redacted") || inputType == "password"
	if value := scalarString(field["value"]); value != "" {
		if sensitive {
			parts = append(parts, "value=[redacted]")
		} else {
			parts = append(parts, "value="+quoteText(value))
		}
	}
	if options := optionListString(field["options"]); options != "" {
		parts = append(parts, "options="+options)
	} else if count := scalarString(field["options_count"]); count != "" {
		parts = append(parts, "options="+count)
	}
	return strings.Join(parts, " ")
}

func formHeadLine(index int, form map[string]any, fieldCount int, observeStyle bool) string {
	parts := []string{fmt.Sprintf("Form %d", index)}
	if ref := firstString(form, "ref", "form_ref", "formRef"); ref != "" {
		parts = append(parts, ref)
	}
	if name := firstString(form, "name", "label", "id"); name != "" {
		parts = append(parts, quoteText(name))
	}
	if observeStyle {
		count := firstString(form, "fields_count", "field_count")
		if count == "" {
			count = strconv.Itoa(fieldCount)
		}
		parts = append(parts, "fields="+count)
	}
	if submit := firstString(form, "submit_ref", "submitRef", "submit"); submit != "" {
		parts = append(parts, "submit="+submit)
	}
	if boolTrue(form, "submit_disabled") || boolTrue(form, "submitDisabled") {
		parts = append(parts, "submit_disabled")
	}
	return strings.Join(parts, " ")
}

func renderFormGroups(forms []any) []string {
	groups := normalizeFormGroups(forms)
	lines := make([]string, 0, len(groups)*4)
	for i, group := range groups {
		lines = append(lines, formHeadLine(i+1, group.form, len(group.fields), false))
		for _, raw := range group.fields {
			if field := asObject(raw); field != nil {
				lines = append(lines, "  "+formFieldLine(field))
			}
		}
	}
	return lines
}

func firstQuoted(text string) string {
	start := strings.IndexByte(text, '"')
	if start < 0 {
		return ""
	}
	end := strings.IndexByte(text[start+1:], '"')
	if end < 0 {
		return ""
	}
	return text[start+1 : start+1+end]
}

func compactFormHeading(line string, fallback int) string {
	number := fallback
	if hash := strings.IndexByte(line, '#'); hash >= 0 {
		value := 0
		seen := false
		for _, r := range line[hash+1:] {
			if r < '0' || r > '9' {
				break
			}
			seen = true
			value = value*10 + int(r-'0')
		}
		if seen {
			number = value
		}
	}
	parts := []string{fmt.Sprintf("Form %d", number)}
	tokens := strings.Fields(line)
	for _, token := range tokens[1:] {
		if strings.HasPrefix(token, "@") {
			parts = append(parts, token)
			break
		}
	}
	if name := firstQuoted(line); name != "" {
		parts = append(parts, quoteText(name))
	}
	for _, token := range tokens {
		if strings.HasPrefix(token, "submit=") {
			parts = append(parts, token)
		}
	}
	return strings.Join(parts, " ")
}

func formFlagToken(token string) bool {
	if strings.Contains(token, "=") {
		return true
	}
	switch strings.ToLower(token) {
	case "required", "checked", "checked=false", "unchecked", "disabled", "invalid", "readonly", "selected", "pressed", "expanded", "collapsed", "mixed", "offscreen", "submit_disabled":
		return true
	default:
		return false
	}
}

func splitCompactTokens(line string) []string {
	var tokens []string
	var cur strings.Builder
	inQuote := false
	escaped := false
	for _, r := range line {
		if escaped {
			cur.WriteRune(r)
			escaped = false
			continue
		}
		if r == '\\' && inQuote {
			cur.WriteRune(r)
			escaped = true
			continue
		}
		if r == '"' {
			cur.WriteRune(r)
			inQuote = !inQuote
			continue
		}
		if !inQuote && (r == ' ' || r == '\t') {
			if cur.Len() > 0 {
				tokens = append(tokens, cur.String())
				cur.Reset()
			}
			continue
		}
		cur.WriteRune(r)
	}
	if cur.Len() > 0 {
		tokens = append(tokens, cur.String())
	}
	return tokens
}

func compactFieldFlagAllowed(token string) bool {
	lower := strings.ToLower(token)
	switch lower {
	case "required", "checked", "disabled", "invalid", "readonly", "selected", "mixed", "submit_disabled":
		return true
	case "checked=false", "unchecked", "offscreen":
		return false
	}
	if strings.HasPrefix(lower, "options=") || strings.HasPrefix(lower, "value=") {
		return lower != "value=\"\"" && lower != "value="
	}
	return false
}

func normalizeCompactFieldLine(line string) string {
	tokens := splitCompactTokens(line)
	if len(tokens) == 0 || !strings.HasPrefix(tokens[0], "@") {
		return line
	}
	ref := tokens[0]
	role := ""
	idx := 1
	if idx < len(tokens) && !strings.HasPrefix(tokens[idx], "\"") && !strings.Contains(tokens[idx], "=") && !formFlagToken(tokens[idx]) {
		role = strings.Trim(tokens[idx], "[]")
		idx++
	}
	var labelTokens []string
	var quotedLabel string
	var flags []string
	for ; idx < len(tokens); idx++ {
		tok := tokens[idx]
		lower := strings.ToLower(tok)
		if strings.HasPrefix(lower, "type=") {
			if t := strings.TrimSpace(tok[5:]); t != "" {
				role = t
			}
			continue
		}
		if strings.HasPrefix(tok, "\"") {
			if quotedLabel == "" {
				quotedLabel = tok
			}
			continue
		}
		if strings.HasPrefix(tok, "@[") || formFlagToken(tok) {
			if compactFieldFlagAllowed(tok) {
				flags = append(flags, tok)
			}
			continue
		}
		if quotedLabel == "" && len(flags) == 0 {
			labelTokens = append(labelTokens, tok)
		}
	}
	parts := []string{ref}
	if role != "" {
		parts = append(parts, role)
	}
	if quotedLabel != "" {
		parts = append(parts, quotedLabel)
	} else if len(labelTokens) != 0 {
		parts = append(parts, quoteText(strings.Join(labelTokens, " ")))
	}
	parts = append(parts, flags...)
	return strings.Join(parts, " ")
}

func parseCompactForms(compact string) []string {
	var lines []string
	formNumber := 0
	for _, raw := range strings.Split(compact, "\n") {
		trimmed := strings.TrimSpace(raw)
		if trimmed == "" {
			continue
		}
		lower := strings.ToLower(trimmed)
		if strings.HasPrefix(lower, "form") {
			formNumber++
			lines = append(lines, compactFormHeading(trimmed, formNumber))
			continue
		}
		if strings.HasPrefix(trimmed, "@") {
			lines = append(lines, normalizeCompactFieldLine(trimmed))
			continue
		}
		lines = append(lines, trimmed)
	}
	return lines
}

func renderExtractForms(lines []string, obj map[string]any) []string {
	if forms := formsList(obj["forms"]); len(forms) != 0 {
		return append(lines, renderFormGroups(forms)...)
	}
	if compact := scalarString(obj["forms_compact"]); compact != "" {
		return append(lines, parseCompactForms(compact)...)
	}
	return lines
}

func renderExtractLinks(lines []string, links []any) []string {
	for _, raw := range links {
		link := asObject(raw)
		if link == nil {
			if s := scalarString(raw); s != "" {
				lines = append(lines, s)
			}
			continue
		}
		ref := firstString(link, "ref")
		label := firstString(link, "text", "label", "name")
		href := firstString(link, "href", "url")
		parts := []string{}
		if ref != "" {
			parts = append(parts, ref)
		} else {
			parts = append(parts, "-")
		}
		parts = append(parts, quoteText(label))
		if href != "" {
			parts = append(parts, href)
		}
		lines = append(lines, strings.Join(parts, " "))
	}
	return lines
}

func tableCellString(cell any) string {
	if obj := asObject(cell); obj != nil {
		return firstString(obj, "text", "value", "name", "label")
	}
	return scalarString(cell)
}

func renderTableCells(lines []string, cells []any) []string {
	if len(cells) == 0 {
		return lines
	}
	values := make([]string, 0, len(cells))
	for _, cell := range cells {
		values = append(values, tableCellString(cell))
	}
	return append(lines, strings.Join(values, " | "))
}

func renderExtractTables(lines []string, tables []any) []string {
	for i, rawTable := range tables {
		var rows, headers []any
		if direct := asList(rawTable); direct != nil {
			rows = direct
		} else if table := asObject(rawTable); table != nil {
			rows = asList(table["rows"])
			headers = asList(table["headers"])
			if name := firstString(table, "name", "caption", "label"); name != "" {
				lines = append(lines, fmt.Sprintf("Table %d %s", i+1, quoteText(name)))
			}
		}
		lines = renderTableCells(lines, headers)
		for _, rawRow := range rows {
			var cells []any
			if direct := asList(rawRow); direct != nil {
				cells = direct
			} else if row := asObject(rawRow); row != nil {
				cells = asList(row["cells"])
			}
			lines = renderTableCells(lines, cells)
		}
	}
	return lines
}

func renderStructuredValue(lines []string, key string, value any, depth int) []string {
	indent := strings.Repeat("  ", depth)
	if sensitiveOutputKey(key) {
		return append(lines, indent+key+": [redacted]")
	}
	if scalar := scalarString(value); scalar != "" {
		return append(lines, indent+key+": "+clipRunes(scalar, 240))
	}
	if obj := asObject(value); obj != nil {
		if depth >= 3 {
			return append(lines, indent+key+": "+compactJSONValue(obj, 240))
		}
		lines = append(lines, indent+key+":")
		keys := make([]string, 0, len(obj))
		for k := range obj {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		for _, k := range keys {
			lines = renderStructuredValue(lines, k, obj[k], depth+1)
		}
		return lines
	}
	if list := asList(value); list != nil {
		if len(list) == 0 {
			return append(lines, indent+key+": []")
		}
		scalars := true
		for _, item := range list {
			if scalarString(item) == "" {
				scalars = false
				break
			}
		}
		if scalars {
			values := make([]string, 0, len(list))
			for _, item := range list {
				values = append(values, scalarString(item))
			}
			return append(lines, indent+key+": ["+strings.Join(values, ", ")+"]")
		}
		return append(lines, indent+key+": "+fmt.Sprintf("[%d items]", len(list)))
	}
	return lines
}

func renderExtractStructured(lines []string, structured any) []string {
	obj := asObject(structured)
	if obj == nil {
		if s := scalarString(structured); s != "" {
			return append(lines, s)
		}
		return lines
	}
	keys := make([]string, 0, len(obj))
	for key := range obj {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	for _, key := range keys {
		lines = renderStructuredValue(lines, key, obj[key], 0)
		if len(lines) > 100 {
			return append(lines, "truncated=true")
		}
	}
	return lines
}

func markdownWithPageTitle(markdown string, obj map[string]any) string {
	title := firstString(obj, "title")
	if title == "" {
		return markdown
	}
	firstLine := ""
	for _, line := range strings.Split(markdown, "\n") {
		if strings.TrimSpace(line) != "" {
			firstLine = line
			break
		}
	}
	if strings.Contains(firstLine, title) {
		return markdown
	}
	var out strings.Builder
	out.WriteString("# ")
	out.WriteString(title)
	out.WriteByte('\n')
	if url := firstString(obj, "url"); url != "" {
		out.WriteString(url)
		out.WriteByte('\n')
	}
	out.WriteByte('\n')
	out.WriteString(markdown)
	return out.String()
}

func summarizeExtract(obj map[string]any) string {
	mode := firstString(obj, "mode")
	if markdown := scalarString(obj["markdown"]); markdown != "" && mode != "all" {
		text := markdownWithPageTitle(markdown, obj)
		if page := paginationLine(obj); page != "" {
			text += "\n\n" + page
		}
		return text
	}
	lines := pageHeaderLines(obj)
	if mode == "" {
		for _, candidate := range []string{"text", "forms", "links", "tables", "structured"} {
			if obj[candidate] != nil || obj[candidate+"_compact"] != nil {
				mode = candidate
				break
			}
		}
	}
	renderedMarkdown := false
	renderOne := func(which string) {
		switch which {
		case "text":
			if text := scalarString(obj["text"]); text != "" && !(mode == "all" && renderedMarkdown) {
				lines = append(lines, text)
			}
		case "forms":
			lines = renderExtractForms(lines, obj)
		case "links":
			lines = renderExtractLinks(lines, asList(obj["links"]))
		case "tables":
			lines = renderExtractTables(lines, asList(obj["tables"]))
		case "structured":
			lines = renderExtractStructured(lines, obj["structured"])
		}
	}
	if mode == "all" {
		if markdown := scalarString(obj["markdown"]); markdown != "" {
			lines = append(lines, markdown)
			renderedMarkdown = true
		}
		for _, which := range []string{"text", "forms", "links", "tables", "structured"} {
			renderOne(which)
		}
	} else {
		renderOne(mode)
	}
	if len(lines) == 0 {
		lines = append(lines, "No extracted content")
	}
	return strings.Join(appendPagination(lines, obj), "\n")
}

func actionFlags(action map[string]any) []string {
	var flags []string
	for _, raw := range asList(action["flags"]) {
		if s := scalarString(raw); s != "" {
			flags = append(flags, s)
		}
	}
	for _, key := range []string{"required", "checked", "disabled", "invalid", "selected", "pressed", "expanded"} {
		if boolTrue(action, key) {
			flags = append(flags, key)
		}
	}
	if value := scalarString(action["value"]); value != "" {
		inputType := strings.ToLower(firstString(action, "input_type", "type"))
		if boolTrue(action, "sensitive") || boolTrue(action, "value_redacted") || inputType == "password" {
			flags = append(flags, "value=[redacted]")
		} else {
			flags = append(flags, "value="+quoteText(value))
		}
	}
	if href := firstString(action, "href", "url"); href != "" {
		flags = append(flags, "href="+href)
	}
	for _, key := range []string{"cov", "upload", "native"} {
		if v := scalarString(action[key]); v != "" {
			flags = append(flags, key+"="+v)
		}
	}
	return flags
}

func actionLine(action map[string]any) string {
	ref := firstString(action, "ref")
	role := firstString(action, "role", "type")
	if role == "" {
		role = "control"
	}
	name := firstString(action, "name", "label", "text")
	parts := []string{}
	if ref != "" {
		parts = append(parts, ref)
	} else {
		parts = append(parts, "-")
	}
	parts = append(parts, role, quoteText(name))
	parts = append(parts, actionFlags(action)...)
	return strings.Join(parts, " ")
}

func actionRefSet(actions []any) map[string]bool {
	refs := make(map[string]bool)
	for _, raw := range actions {
		if action := asObject(raw); action != nil {
			if ref := firstString(action, "ref"); ref != "" {
				refs[ref] = true
			}
		}
	}
	return refs
}

func renderObservationForms(forms []any, actionRefs map[string]bool) []string {
	var lines []string
	for i, raw := range forms {
		form := asObject(raw)
		if form == nil {
			continue
		}
		fields := asList(form["fields"])
		if fields == nil {
			fields = asList(form["controls"])
		}
		line := formHeadLine(i+1, form, len(fields), true)
		var missing []string
		for _, rawField := range fields {
			field := asObject(rawField)
			if field == nil {
				if ref := scalarString(rawField); strings.HasPrefix(ref, "@") && !actionRefs[ref] {
					missing = append(missing, ref)
				}
				continue
			}
			if ref := firstString(field, "ref"); ref != "" && !actionRefs[ref] {
				missing = append(missing, ref)
			}
		}
		if len(missing) != 0 {
			line += " field_refs=" + strings.Join(missing, ",")
		}
		lines = append(lines, line)
	}
	return lines
}

func renderSimpleObjects(lines []string, label string, items []any) []string {
	for _, raw := range items {
		obj := asObject(raw)
		if obj == nil {
			if s := scalarString(raw); s != "" {
				lines = append(lines, label+" "+s)
			}
			continue
		}
		kind := firstString(obj, "kind", "type", "level")
		id := firstString(obj, "id", "dialog_id", "ref")
		text := firstString(obj, "text", "message", "name", "title", "reason")
		parts := []string{label}
		if kind != "" {
			parts = append(parts, kind)
		}
		if id != "" {
			parts = append(parts, id)
		}
		if text != "" {
			parts = append(parts, quoteText(clipRunes(text, 160)))
		}
		lines = append(lines, strings.Join(parts, " "))
	}
	return lines
}

func renderBlockers(lines []string, blockers []any) []string {
	for _, raw := range blockers {
		blocker := asObject(raw)
		if blocker == nil {
			continue
		}
		parts := []string{"Blocker"}
		if kind := firstString(blocker, "kind", "type"); kind != "" {
			parts = append(parts, kind)
		}
		if ref := firstString(blocker, "ref"); ref != "" {
			parts = append(parts, ref)
		}
		for _, key := range []string{"accept_ref", "dismiss_ref", "reject_ref"} {
			if ref := scalarString(blocker[key]); ref != "" {
				parts = append(parts, key+"="+ref)
			}
		}
		if text := firstString(blocker, "text", "name", "label", "message"); text != "" {
			parts = append(parts, quoteText(clipRunes(text, 160)))
		}
		lines = append(lines, strings.Join(parts, " "))
	}
	return lines
}

func renderBlockedFrames(lines []string, frames []any) []string {
	for _, raw := range frames {
		frame := asObject(raw)
		if frame == nil {
			continue
		}
		parts := []string{"BlockedFrame"}
		for _, key := range []string{"ref", "origin", "reason"} {
			if v := scalarString(frame[key]); v != "" {
				parts = append(parts, v)
			}
		}
		lines = append(lines, strings.Join(parts, " "))
	}
	return lines
}

func renderObserveDelta(lines []string, obj map[string]any) []string {
	if boolTrue(obj, "unchanged") {
		lines = append(lines, "unchanged=true")
	}
	for _, key := range []string{"added", "updated", "removed"} {
		items := asList(obj[key])
		if len(items) == 0 {
			continue
		}
		for _, raw := range items {
			if item := asObject(raw); item != nil {
				if line := firstString(item, "line"); line != "" {
					lines = append(lines, key+" "+line)
				} else {
					lines = append(lines, key+" "+actionLine(item))
				}
			} else if s := scalarString(raw); s != "" {
				lines = append(lines, key+" "+s)
			}
		}
	}
	return lines
}

func summarizeObserve(obj map[string]any) string {
	lines := pageHeaderLines(obj)
	meta := []string{}
	if kind := firstString(obj, "kind", "page_kind"); kind != "" {
		meta = append(meta, "kind="+kind)
	}
	if rev := firstString(obj, "rev"); rev != "" {
		meta = append(meta, "rev="+rev)
	}
	if gen := firstString(obj, "snapshot_gen"); gen != "" {
		meta = append(meta, "gen="+gen)
	}
	if boolTrue(obj, "needs_human") {
		reason := firstString(obj, "human_reason")
		if reason == "" {
			reason = "true"
		}
		meta = append(meta, "needs_human="+reason)
	}
	if len(meta) != 0 {
		lines = append(lines, strings.Join(meta, " "))
	}
	lines = renderObserveDelta(lines, obj)
	lines = renderBlockers(lines, asList(obj["blockers"]))
	actions := asList(obj["actions"])
	lines = append(lines, renderObservationForms(asList(obj["forms"]), actionRefSet(actions))...)
	for _, raw := range actions {
		if action := asObject(raw); action != nil {
			lines = append(lines, actionLine(action))
		}
	}
	lines = renderSimpleObjects(lines, "Message", asList(obj["messages"]))
	lines = renderSimpleObjects(lines, "Dialog", asList(obj["pending_dialogs"]))
	blocked := asList(obj["blocked_frames"])
	if len(blocked) == 0 {
		if frames := asObject(obj["frames"]); frames != nil {
			blocked = asList(frames["blocked"])
		}
	}
	lines = renderBlockedFrames(lines, blocked)
	if len(lines) == 0 {
		lines = append(lines, "No page observation")
	}
	return strings.Join(lines, "\n")
}

func snapshotNodeLine(node map[string]any) string {
	ref := firstString(node, "ref")
	role := firstString(node, "role", "type")
	if role == "" {
		role = "node"
	}
	name := firstString(node, "name", "text", "label")
	parts := []string{}
	if ref != "" {
		parts = append(parts, ref)
	} else {
		parts = append(parts, "-")
	}
	parts = append(parts, role, quoteText(name))
	parts = append(parts, actionFlags(node)...)
	return strings.Join(parts, " ")
}

func appendSnapshotTree(lines []string, node map[string]any, depth, maxDepth int, limit *int) []string {
	if node == nil || depth > maxDepth || *limit <= 0 {
		return lines
	}
	lines = append(lines, strings.Repeat("  ", depth)+snapshotNodeLine(node))
	*limit = *limit - 1
	for _, raw := range asList(node["children"]) {
		if *limit <= 0 {
			break
		}
		lines = appendSnapshotTree(lines, asObject(raw), depth+1, maxDepth, limit)
	}
	return lines
}

func summarizeSnapshot(obj map[string]any) string {
	gen := firstString(obj, "snapshot_gen")
	if boolTrue(obj, "unchanged") && len(asList(obj["changes"])) == 0 {
		return "Unchanged gen=" + gen
	}
	lines := pageHeaderLines(obj)
	if changes := asList(obj["changes"]); len(changes) != 0 {
		diff := "Diff"
		if gen != "" {
			diff += " gen=" + gen
		}
		if from := firstString(obj, "diff_from_gen", "from_gen", "base_gen"); from != "" {
			diff += " from=" + from
		}
		lines = append(lines, diff)
		for _, raw := range changes {
			change := asObject(raw)
			if change == nil {
				continue
			}
			op := firstString(change, "op")
			if op == "" {
				op = "change"
			}
			line := firstString(change, "line")
			if line == "" {
				line = actionLine(change)
			}
			lines = append(lines, op+" "+line)
		}
		return strings.Join(appendPagination(lines, obj), "\n")
	}
	header := []string{}
	if gen != "" {
		header = append(header, "gen="+gen)
	}
	if refs := firstString(obj, "refs_count"); refs != "" {
		header = append(header, "refs="+refs)
	}
	if len(header) != 0 {
		lines = append(lines, strings.Join(header, " "))
	}
	if compact := scalarString(obj["compact_tree"]); compact != "" {
		lines = append(lines, strings.Split(strings.TrimRight(compact, "\n"), "\n")...)
	} else {
		limit := 220
		before := len(lines)
		root := asObject(obj["tree"])
		if root == nil && (firstString(obj, "role") != "" || len(asList(obj["children"])) != 0) {
			root = obj
		}
		if root != nil {
			lines = appendSnapshotTree(lines, root, 0, 10, &limit)
		} else if nodes := asList(obj["nodes"]); len(nodes) != 0 {
			for _, raw := range nodes {
				if limit <= 0 {
					break
				}
				lines = appendSnapshotTree(lines, asObject(raw), 0, 10, &limit)
			}
		}
		if limit <= 0 && len(lines) > before {
			lines = append(lines, "truncated=true")
		}
	}
	if len(lines) == 0 {
		lines = append(lines, "Empty snapshot")
	}
	return strings.Join(appendPagination(lines, obj), "\n")
}

func summarizeFind(obj map[string]any) string {
	matches := asList(obj["matches"])
	lines := []string{fmt.Sprintf("Matches %d", len(matches))}
	for _, raw := range matches {
		if match := asObject(raw); match != nil {
			lines = append(lines, actionLine(match))
		}
	}
	return strings.Join(lines, "\n")
}

func summarizeListTabs(obj map[string]any) string {
	tabs := asList(obj["tabs"])
	lines := []string{fmt.Sprintf("Tabs %d", len(tabs))}
	for _, raw := range tabs {
		tab := asObject(raw)
		if tab == nil {
			continue
		}
		parts := []string{}
		if id := firstString(tab, "tab_id", "id"); id != "" {
			parts = append(parts, id)
		}
		if title := firstString(tab, "title"); title != "" {
			parts = append(parts, quoteText(title))
		}
		if url := firstString(tab, "url"); url != "" {
			parts = append(parts, url)
		}
		if state := firstString(tab, "state", "status"); state != "" {
			parts = append(parts, state)
		}
		lines = append(lines, strings.Join(parts, " "))
	}
	return strings.Join(lines, "\n")
}

func summarizeListBrands(obj map[string]any) string {
	brands := asList(obj["brands"])
	lines := []string{fmt.Sprintf("Brands %d", len(brands))}
	for _, raw := range brands {
		brand := asObject(raw)
		if brand == nil {
			if s := scalarString(raw); s != "" {
				lines = append(lines, s)
			}
			continue
		}
		parts := []string{}
		if name := firstString(brand, "name"); name != "" {
			parts = append(parts, name)
		}
		if uuid := firstString(brand, "uuid", "brand_uuid", "id"); uuid != "" {
			parts = append(parts, uuid)
		}
		lines = append(lines, strings.Join(parts, " "))
	}
	return strings.Join(lines, "\n")
}

func inlineMapSummary(obj map[string]any, maxKeys int) string {
	keys := make([]string, 0, len(obj))
	for key := range obj {
		if !sensitiveOutputKey(key) {
			keys = append(keys, key)
		}
	}
	sort.Strings(keys)
	parts := []string{}
	for _, key := range keys {
		if len(parts) >= maxKeys {
			break
		}
		value := obj[key]
		if scalar := scalarString(value); scalar != "" {
			parts = append(parts, key+"="+clipRunes(scalar, 80))
		} else if list := asList(value); list != nil {
			parts = append(parts, fmt.Sprintf("%s=%d", key, len(list)))
		}
	}
	return strings.Join(parts, " ")
}

func renderEffects(obj map[string]any) []string {
	effects := asObject(obj["effects"])
	if effects == nil {
		return nil
	}
	parts := []string{"effects"}
	for _, key := range []string{"verdict", "kind", "url", "title"} {
		if v := scalarString(effects[key]); v != "" {
			parts = append(parts, key+"="+clipRunes(v, 160))
		}
	}
	for _, key := range []string{"errors", "notices"} {
		if list := asList(effects[key]); list != nil {
			parts = append(parts, fmt.Sprintf("%s=%d", key, len(list)))
		} else if v := scalarString(effects[key]); v != "" {
			parts = append(parts, key+"="+clipRunes(v, 120))
		}
	}
	if net := asObject(effects["net"]); net != nil {
		if summary := inlineMapSummary(net, 6); summary != "" {
			parts = append(parts, "net("+summary+")")
		}
	} else if v := scalarString(effects["net"]); v != "" {
		parts = append(parts, "net="+v)
	}
	return []string{strings.Join(parts, " ")}
}

func renderNestedObservation(label string, value any) []string {
	obj := asObject(value)
	if obj == nil {
		return nil
	}
	observeDelta := false
	for _, key := range []string{"added", "updated", "removed"} {
		if obj[key] != nil {
			observeDelta = true
			break
		}
	}
	unchangedOnly := boolTrue(obj, "unchanged") && obj["snapshot_gen"] == nil && obj["tree"] == nil && obj["compact_tree"] == nil && obj["changes"] == nil
	var rendered string
	if observeDelta || unchangedOnly || obj["actions"] != nil || obj["forms"] != nil || obj["kind"] != nil || obj["rev"] != nil {
		rendered = summarizeObserve(obj)
	} else if obj["snapshot_gen"] != nil || obj["tree"] != nil || obj["changes"] != nil || obj["unchanged"] != nil || obj["compact_tree"] != nil {
		rendered = summarizeSnapshot(obj)
	} else {
		return nil
	}
	lines := []string{label + ":"}
	return append(lines, strings.Split(rendered, "\n")...)
}

func isActionResultTool(name string) bool {
	switch name {
	case "click", "hover", "drag", "scroll", "fill", "insert_text", "press_key", "select_option", "upload_file", "batch_actions", "open_tab", "navigate", "wait_for", "handle_dialog", "close_tab", "claim_tab", "release_tab", "credential_fill", "credential_generate_password":
		return true
	default:
		return false
	}
}

func summarizeActionResult(name string, obj map[string]any) string {
	parts := []string{name}
	for _, key := range []string{"outcome", "status", "tab_id", "url", "title", "action", "ref", "cred", "created", "matched_index"} {
		if v := scalarString(obj[key]); v != "" {
			parts = append(parts, key+"="+clipRunes(v, 180))
		}
	}
	completed := scalarString(obj["completed"])
	if completed == "" {
		completed = scalarString(obj["completed_steps"])
	}
	if completed != "" {
		if total := scalarString(obj["total_steps"]); total != "" {
			parts = append(parts, "completed="+completed+"/"+total)
		} else {
			parts = append(parts, "completed="+completed)
		}
	}
	lines := []string{strings.Join(parts, " ")}
	lines = append(lines, renderEffects(obj)...)
	if results := asList(obj["results"]); len(results) != 0 {
		shown := min(len(results), 8)
		for i := 0; i < shown; i++ {
			result := asObject(results[i])
			if result == nil {
				continue
			}
			row := []string{fmt.Sprintf("step %d", i+1)}
			for _, key := range []string{"action", "outcome", "ref", "error"} {
				if v := scalarString(result[key]); v != "" {
					row = append(row, key+"="+clipRunes(v, 120))
				}
			}
			lines = append(lines, strings.Join(row, " "))
		}
		if len(results) > shown {
			lines = append(lines, fmt.Sprintf("results_omitted=%d", len(results)-shown))
		}
	}
	for _, nested := range []struct {
		key   string
		label string
	}{
		{"after", "after"},
		{"observation", "observation"},
		{"snapshot", "snapshot"},
	} {
		lines = append(lines, renderNestedObservation(nested.label, obj[nested.key])...)
	}
	return strings.Join(lines, "\n")
}

func isHandoffTool(name string) bool {
	switch name {
	case "request_human_handoff", "handoff_status", "handoff_wait", "handoff_complete":
		return true
	default:
		return false
	}
}

func summarizeHandoff(name string, obj map[string]any) string {
	parts := []string{name}
	for _, key := range []string{"handoff_id", "status", "reason", "message", "lease_epoch", "tab_id", "surface"} {
		if v := scalarString(obj[key]); v != "" {
			parts = append(parts, key+"="+clipRunes(v, 180))
		}
	}
	lines := []string{strings.Join(parts, " ")}
	lines = append(lines, renderNestedObservation("observation", obj["observation"])...)
	return strings.Join(lines, "\n")
}

func renderCredentialRows(lines []string, credentials []any) []string {
	for _, raw := range credentials {
		cred := asObject(raw)
		if cred == nil {
			continue
		}
		parts := []string{}
		if handle := firstString(cred, "cred", "handle", "id"); handle != "" {
			parts = append(parts, handle)
		}
		if username := firstString(cred, "username", "user", "name"); username != "" {
			parts = append(parts, quoteText(username))
		}
		if origin := firstString(cred, "origin", "realm"); origin != "" {
			parts = append(parts, origin)
		}
		lines = append(lines, strings.Join(parts, " "))
	}
	return lines
}

func renderDownloadRows(lines []string, downloads []any) []string {
	for _, raw := range downloads {
		download := asObject(raw)
		if download == nil {
			continue
		}
		parts := []string{}
		if id := firstString(download, "id", "download_id"); id != "" {
			parts = append(parts, id)
		}
		if filename := firstString(download, "filename", "name", "path"); filename != "" {
			parts = append(parts, quoteText(filename))
		}
		for _, key := range []string{"state", "status", "bytes", "total_bytes"} {
			if v := scalarString(download[key]); v != "" {
				parts = append(parts, key+"="+v)
			}
		}
		lines = append(lines, strings.Join(parts, " "))
	}
	return lines
}

func renderNetworkRows(lines []string, entries []any) []string {
	limit := min(len(entries), 20)
	for i := 0; i < limit; i++ {
		entry := asObject(entries[i])
		if entry == nil {
			continue
		}
		parts := []string{}
		for _, key := range []string{"id", "method", "status", "resource_type"} {
			if v := scalarString(entry[key]); v != "" {
				parts = append(parts, v)
			}
		}
		if url := firstString(entry, "url"); url != "" {
			parts = append(parts, clipRunes(url, 180))
		}
		lines = append(lines, strings.Join(parts, " "))
	}
	if len(entries) > limit {
		lines = append(lines, fmt.Sprintf("entries_omitted=%d", len(entries)-limit))
	}
	return lines
}

func renderConsoleRows(lines []string, entries []any) []string {
	limit := min(len(entries), 20)
	for i := 0; i < limit; i++ {
		entry := asObject(entries[i])
		if entry == nil {
			continue
		}
		parts := []string{}
		if level := firstString(entry, "level", "type"); level != "" {
			parts = append(parts, level)
		}
		if text := firstString(entry, "text", "message"); text != "" {
			parts = append(parts, quoteText(clipRunes(text, 200)))
		}
		lines = append(lines, strings.Join(parts, " "))
	}
	if len(entries) > limit {
		lines = append(lines, fmt.Sprintf("entries_omitted=%d", len(entries)-limit))
	}
	return lines
}

func summarizeDataTool(name string, obj map[string]any) string {
	switch name {
	case "bookmarks_list":
		rows := asList(obj["bookmarks"])
		lines := []string{fmt.Sprintf("Bookmarks %d", len(rows))}
		for _, raw := range rows {
			bookmark := asObject(raw)
			if bookmark == nil {
				continue
			}
			parts := []string{}
			if id := firstString(bookmark, "id", "guid"); id != "" {
				parts = append(parts, id)
			}
			if title := firstString(bookmark, "title", "name"); title != "" {
				parts = append(parts, quoteText(title))
			}
			if url := firstString(bookmark, "url"); url != "" {
				parts = append(parts, clipRunes(url, 180))
			}
			lines = append(lines, strings.Join(parts, " "))
		}
		return strings.Join(appendPagination(lines, obj), "\n")
	case "history_search":
		rows := asList(obj["history"])
		lines := []string{fmt.Sprintf("History %d", len(rows))}
		for _, raw := range rows {
			entry := asObject(raw)
			if entry == nil {
				continue
			}
			parts := []string{}
			if title := firstString(entry, "title"); title != "" {
				parts = append(parts, quoteText(title))
			}
			if url := firstString(entry, "url"); url != "" {
				parts = append(parts, clipRunes(url, 180))
			}
			if ts := firstString(entry, "time", "last_visit", "visit_time"); ts != "" {
				parts = append(parts, ts)
			}
			lines = append(lines, strings.Join(parts, " "))
		}
		return strings.Join(appendPagination(lines, obj), "\n")
	case "downloads_list", "downloads_history":
		rows := asList(obj["downloads"])
		lines := renderDownloadRows([]string{fmt.Sprintf("Downloads %d", len(rows))}, rows)
		return strings.Join(appendPagination(lines, obj), "\n")
	case "credential_list":
		rows := asList(obj["credentials"])
		header := fmt.Sprintf("Credentials %d", len(rows))
		if origin := firstString(obj, "origin"); origin != "" {
			header += " origin=" + origin
		}
		if vault := firstString(obj, "vault"); vault != "" {
			header += " vault=" + vault
		}
		return strings.Join(renderCredentialRows([]string{header}, rows), "\n")
	case "network_log":
		rows := asList(obj["entries"])
		header := fmt.Sprintf("Network entries %d", len(rows))
		if gen := firstString(obj, "gen"); gen != "" {
			header += " gen=" + gen
		}
		return strings.Join(renderNetworkRows([]string{header}, rows), "\n")
	case "console_log":
		rows := asList(obj["entries"])
		header := fmt.Sprintf("Console entries %d", len(rows))
		if gen := firstString(obj, "gen"); gen != "" {
			header += " gen=" + gen
		}
		return strings.Join(renderConsoleRows([]string{header}, rows), "\n")
	case "events_poll":
		rows := asList(obj["events"])
		header := fmt.Sprintf("Events %d", len(rows))
		if next := firstString(obj, "next_seq"); next != "" {
			header += " next_seq=" + next
		}
		lines := []string{header}
		for _, raw := range rows {
			event := asObject(raw)
			if event == nil {
				continue
			}
			parts := []string{}
			for _, key := range []string{"seq", "method"} {
				if v := scalarString(event[key]); v != "" {
					parts = append(parts, v)
				}
			}
			if params := event["params"]; params != nil {
				parts = append(parts, compactJSONValue(params, 180))
			}
			lines = append(lines, strings.Join(parts, " "))
		}
		return strings.Join(lines, "\n")
	case "brand_fetch":
		parts := []string{"fetch"}
		for _, key := range []string{"outcome", "status", "content_type", "url"} {
			if v := scalarString(obj[key]); v != "" {
				parts = append(parts, key+"="+clipRunes(v, 180))
			}
		}
		lines := []string{strings.Join(parts, " ")}
		if body := scalarString(obj["body"]); body != "" {
			lines = append(lines, clipRunes(body, 4000))
		} else if text := scalarString(obj["text"]); text != "" {
			lines = append(lines, clipRunes(text, 4000))
		} else if markdown := scalarString(obj["markdown"]); markdown != "" {
			lines = append(lines, clipRunes(markdown, 4000))
		}
		return strings.Join(appendPagination(lines, obj), "\n")
	case "downloads_read":
		parts := []string{"download"}
		for _, key := range []string{"id", "filename", "mime", "bytes", "total_bytes"} {
			if v := scalarString(obj[key]); v != "" {
				parts = append(parts, key+"="+clipRunes(v, 120))
			}
		}
		lines := []string{strings.Join(parts, " ")}
		if text := scalarString(obj["text"]); text != "" {
			lines = append(lines, clipRunes(text, 4000))
		}
		return strings.Join(appendPagination(lines, obj), "\n")
	case "network_body":
		parts := []string{"network_body"}
		for _, key := range []string{"id", "mime", "capture_status"} {
			if v := scalarString(obj[key]); v != "" {
				parts = append(parts, key+"="+v)
			}
		}
		lines := []string{strings.Join(parts, " ")}
		if body := scalarString(obj["body"]); body != "" {
			lines = append(lines, clipRunes(body, 4000))
		}
		return strings.Join(appendPagination(lines, obj), "\n")
	case "evaluate":
		line := "value=" + compactJSONValue(obj["value"], 2000)
		return strings.Join(appendPagination([]string{line}, obj), "\n")
	}

	parts := []string{name}
	used := make(map[string]bool)
	for _, key := range []string{"ok", "outcome", "status", "session_id", "tab_id", "handoff_id", "brand_name", "brand_uuid", "url", "path", "asset_id", "name", "lease_epoch"} {
		if sensitiveOutputKey(key) {
			continue
		}
		if v := scalarString(obj[key]); v != "" {
			parts = append(parts, key+"="+clipRunes(v, 160))
			used[key] = true
		}
	}
	keys := make([]string, 0, len(obj))
	for key := range obj {
		if !used[key] && !sensitiveOutputKey(key) {
			keys = append(keys, key)
		}
	}
	sort.Strings(keys)
	scalarCount := len(parts)
	for _, key := range keys {
		if len(parts) >= 14 {
			break
		}
		value := obj[key]
		if scalar := scalarString(value); scalar != "" {
			parts = append(parts, key+"="+clipRunes(scalar, 100))
		} else if list := asList(value); list != nil {
			parts = append(parts, fmt.Sprintf("%s=%d", key, len(list)))
		}
	}
	if len(parts) == scalarCount && len(parts) == 1 {
		parts = append(parts, "ok")
	}
	return strings.Join(parts, " ")
}

func summarizeToolOutput(toolName string, payload []byte) string {
	obj := decodeToolObject(payload)
	if obj == nil {
		return string(payload)
	}
	name := canonicalToolName(toolName)
	switch name {
	case "extract":
		return summarizeExtract(obj)
	case "observe":
		return summarizeObserve(obj)
	case "snapshot":
		return summarizeSnapshot(obj)
	case "find":
		return summarizeFind(obj)
	case "list_tabs":
		return summarizeListTabs(obj)
	case "list_brands":
		return summarizeListBrands(obj)
	}
	if isActionResultTool(name) {
		return summarizeActionResult(name, obj)
	}
	if isHandoffTool(name) {
		return summarizeHandoff(name, obj)
	}
	return summarizeDataTool(name, obj)
}

func stripDuplicateFields(payload []byte, fields ...string) any {
	var obj map[string]json.RawMessage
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
	defaultBrand := strings.TrimSpace(opts.Brand)
	var s *session
	s = &session{
		target:          opts.Target,
		active:          opts.Session,
		protocolVersion: latestVersion,
		toolset:         opts.Toolset,
		defaultBrand:    defaultBrand,
		brandLocked:     defaultBrand != "",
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
	s.rememberResolvedClientToken()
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
		switch params.Version {
		case "2024-11-05", "2025-06-18", "2025-11-25":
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
		return success(req.ID, map[string]any{"tools": browser.ToolsForToolset(toolset)})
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
