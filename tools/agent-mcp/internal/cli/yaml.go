package cli

import (
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"
)

// This file implements the deliberately small YAML subset used by
// brands.yaml. It is not a general YAML 1.2 implementation: it supports block
// mappings and sequences, quoted and plain scalars, booleans, numbers, nulls,
// comments, and JSON-compatible flow collections. Keeping the grammar small
// preserves the zero-dependency CLI while covering declarative brand files.
type yamlLine struct {
	indent int
	text   string
	number int
}

func parseYAMLDocument(raw []byte) (any, error) {
	trimmed := strings.TrimSpace(string(raw))
	if trimmed == "" {
		return nil, errors.New("empty YAML document")
	}
	if strings.HasPrefix(trimmed, "{") || strings.HasPrefix(trimmed, "[") {
		var value any
		if err := json.Unmarshal([]byte(trimmed), &value); err == nil {
			return value, nil
		}
	}
	lines, err := scanYAMLLines(string(raw))
	if err != nil {
		return nil, err
	}
	if len(lines) == 0 {
		return nil, errors.New("empty YAML document")
	}
	idx := 0
	value, err := parseYAMLNode(lines, &idx, lines[0].indent)
	if err != nil {
		return nil, err
	}
	if idx != len(lines) {
		return nil, fmt.Errorf("line %d: unexpected content %q", lines[idx].number, lines[idx].text)
	}
	return value, nil
}

func scanYAMLLines(input string) ([]yamlLine, error) {
	var lines []yamlLine
	for number, raw := range strings.Split(input, "\n") {
		raw = strings.TrimSuffix(raw, "\r")
		indent := 0
		for indent < len(raw) && raw[indent] == ' ' {
			indent++
		}
		if indent < len(raw) && raw[indent] == '\t' {
			return nil, fmt.Errorf("line %d: tabs are not valid indentation in brands.yaml", number+1)
		}
		text := stripYAMLComment(raw[indent:])
		text = strings.TrimRightFunc(text, unicode.IsSpace)
		if strings.TrimSpace(text) == "" || text == "---" || text == "..." {
			continue
		}
		lines = append(lines, yamlLine{indent: indent, text: text, number: number + 1})
	}
	return lines, nil
}

func stripYAMLComment(s string) string {
	inSingle, inDouble, escaped := false, false, false
	for i, r := range s {
		if escaped {
			escaped = false
			continue
		}
		if inDouble && r == '\\' {
			escaped = true
			continue
		}
		switch r {
		case '\'':
			if !inDouble {
				inSingle = !inSingle
			}
		case '"':
			if !inSingle {
				inDouble = !inDouble
			}
		case '#':
			if !inSingle && !inDouble && (i == 0 || unicode.IsSpace(rune(s[i-1]))) {
				return s[:i]
			}
		}
	}
	return s
}

func parseYAMLNode(lines []yamlLine, idx *int, indent int) (any, error) {
	if *idx >= len(lines) {
		return nil, errors.New("unexpected end of YAML document")
	}
	line := lines[*idx]
	if line.indent != indent {
		return nil, fmt.Errorf("line %d: inconsistent indentation", line.number)
	}
	if rest, ok := yamlSequenceRest(line.text); ok {
		return parseYAMLSequence(lines, idx, indent, rest)
	}
	return parseYAMLMapping(lines, idx, indent, nil)
}

func yamlSequenceRestOffset(text string) (string, int, bool) {
	if text == "-" {
		return "", 1, true
	}
	if strings.HasPrefix(text, "- ") {
		offset := 1
		for offset < len(text) && text[offset] == ' ' {
			offset++
		}
		return strings.TrimSpace(text[offset:]), offset, true
	}
	return "", 0, false
}

func yamlSequenceRest(text string) (string, bool) {
	rest, _, ok := yamlSequenceRestOffset(text)
	return rest, ok
}

func parseYAMLSequence(lines []yamlLine, idx *int, indent int, firstRest string) (any, error) {
	out := make([]any, 0)
	for *idx < len(lines) {
		line := lines[*idx]
		if line.indent < indent {
			break
		}
		if line.indent != indent {
			return nil, fmt.Errorf("line %d: inconsistent sequence indentation", line.number)
		}
		rest, restOffset, ok := yamlSequenceRestOffset(line.text)
		if !ok {
			break
		}
		(*idx)++
		end := *idx
		for end < len(lines) && lines[end].indent > indent {
			end++
		}
		block := lines[*idx:end]
		var item any
		var err error
		switch {
		case rest == "":
			if len(block) == 0 {
				item = nil
			} else {
				subIdx := 0
				item, err = parseYAMLNode(block, &subIdx, block[0].indent)
				if err == nil && subIdx != len(block) {
					err = fmt.Errorf("line %d: unexpected nested sequence content", block[subIdx].number)
				}
			}
		case isYAMLMappingText(rest):
			keyIndent := indent + restOffset
			synthetic := make([]yamlLine, 0, len(block)+1)
			synthetic = append(synthetic, yamlLine{indent: keyIndent, text: rest, number: line.number})
			synthetic = append(synthetic, block...)
			subIdx := 0
			item, err = parseYAMLMapping(synthetic, &subIdx, keyIndent, nil)
			if err == nil && subIdx != len(synthetic) {
				err = fmt.Errorf("line %d: unexpected mapping content in sequence item", synthetic[subIdx].number)
			}
		default:
			if len(block) != 0 {
				err = fmt.Errorf("line %d: scalar sequence item cannot have nested content", line.number)
			} else {
				item, err = parseYAMLScalar(rest)
			}
		}
		if err != nil {
			return nil, err
		}
		out = append(out, item)
		*idx = end
	}
	return out, nil
}

func parseYAMLMapping(lines []yamlLine, idx *int, indent int, initial map[string]any) (any, error) {
	out := initial
	if out == nil {
		out = make(map[string]any)
	}
	for *idx < len(lines) {
		line := lines[*idx]
		if line.indent < indent {
			break
		}
		if line.indent > indent {
			return nil, fmt.Errorf("line %d: unexpected indentation", line.number)
		}
		if _, isSeq := yamlSequenceRest(line.text); isSeq {
			break
		}
		key, rest, ok := splitYAMLMappingText(line.text)
		if !ok {
			return nil, fmt.Errorf("line %d: expected 'key: value' mapping entry", line.number)
		}
		keyValue, err := parseYAMLKey(key)
		if err != nil {
			return nil, fmt.Errorf("line %d: %w", line.number, err)
		}
		(*idx)++
		var value any
		if rest != "" {
			value, err = parseYAMLScalar(rest)
			if err != nil {
				return nil, fmt.Errorf("line %d: %w", line.number, err)
			}
		} else if *idx < len(lines) && lines[*idx].indent > indent {
			nestedIndent := lines[*idx].indent
			value, err = parseYAMLNode(lines, idx, nestedIndent)
			if err != nil {
				return nil, err
			}
		} else if *idx < len(lines) && lines[*idx].indent == indent {
			if _, sequence := yamlSequenceRest(lines[*idx].text); sequence {
				value, err = parseYAMLNode(lines, idx, indent)
				if err != nil {
					return nil, err
				}
			} else {
				value = nil
			}
		} else {
			value = nil
		}
		out[keyValue] = value
	}
	return out, nil
}

func isYAMLMappingText(text string) bool {
	_, _, ok := splitYAMLMappingText(text)
	return ok
}

func splitYAMLMappingText(text string) (key, rest string, ok bool) {
	inSingle, inDouble, escaped := false, false, false
	depth := 0
	for i, r := range text {
		if escaped {
			escaped = false
			continue
		}
		if inDouble && r == '\\' {
			escaped = true
			continue
		}
		switch r {
		case '\'':
			if !inDouble {
				inSingle = !inSingle
			}
		case '"':
			if !inSingle {
				inDouble = !inDouble
			}
		case '[', '{':
			if !inSingle && !inDouble {
				depth++
			}
		case ']', '}':
			if !inSingle && !inDouble && depth > 0 {
				depth--
			}
		case ':':
			if inSingle || inDouble || depth != 0 {
				continue
			}
			if i+1 == len(text) || unicode.IsSpace(rune(text[i+1])) {
				return strings.TrimSpace(text[:i]), strings.TrimSpace(text[i+1:]), true
			}
		}
	}
	return "", "", false
}

func parseYAMLKey(raw string) (string, error) {
	if raw == "" {
		return "", errors.New("mapping key cannot be empty")
	}
	value, err := parseYAMLScalar(raw)
	if err != nil {
		return "", err
	}
	key, ok := value.(string)
	if !ok || key == "" {
		return "", errors.New("mapping key must be a non-empty string")
	}
	return key, nil
}

func parseYAMLScalar(raw string) (any, error) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return nil, nil
	}
	if strings.HasPrefix(s, "\"") {
		if len(s) < 2 || !strings.HasSuffix(s, "\"") {
			return nil, errors.New("unterminated double-quoted string")
		}
		var jsonValue string
		if err := json.Unmarshal([]byte(s), &jsonValue); err == nil {
			return jsonValue, nil
		}
		value, err := strconv.Unquote(s)
		if err != nil {
			return nil, fmt.Errorf("invalid double-quoted string: %w", err)
		}
		return value, nil
	}
	if strings.HasPrefix(s, "'") {
		if len(s) < 2 || !strings.HasSuffix(s, "'") {
			return nil, errors.New("unterminated single-quoted string")
		}
		return strings.ReplaceAll(s[1:len(s)-1], "''", "'"), nil
	}
	if strings.HasPrefix(s, "[") {
		if !strings.HasSuffix(s, "]") {
			return nil, errors.New("unterminated flow sequence")
		}
		parts, err := splitYAMLFlow(s[1:len(s)-1], ',')
		if err != nil {
			return nil, err
		}
		out := make([]any, 0, len(parts))
		for _, part := range parts {
			if strings.TrimSpace(part) == "" {
				continue
			}
			value, err := parseYAMLScalar(part)
			if err != nil {
				return nil, err
			}
			out = append(out, value)
		}
		return out, nil
	}
	if strings.HasPrefix(s, "{") {
		if !strings.HasSuffix(s, "}") {
			return nil, errors.New("unterminated flow mapping")
		}
		parts, err := splitYAMLFlow(s[1:len(s)-1], ',')
		if err != nil {
			return nil, err
		}
		out := make(map[string]any, len(parts))
		for _, part := range parts {
			if strings.TrimSpace(part) == "" {
				continue
			}
			key, valueRaw, ok := splitYAMLFlowPair(part)
			if !ok {
				return nil, fmt.Errorf("invalid flow mapping entry %q", part)
			}
			keyValue, err := parseYAMLKey(strings.TrimSpace(key))
			if err != nil {
				return nil, err
			}
			value, err := parseYAMLScalar(valueRaw)
			if err != nil {
				return nil, err
			}
			out[keyValue] = value
		}
		return out, nil
	}

	lower := strings.ToLower(s)
	switch lower {
	case "true":
		return true, nil
	case "false":
		return false, nil
	case "null", "~":
		return nil, nil
	}
	if value, err := strconv.ParseInt(s, 10, 64); err == nil {
		return value, nil
	}
	if value, err := strconv.ParseFloat(s, 64); err == nil && strings.ContainsAny(s, ".eE") {
		return value, nil
	}
	if !utf8.ValidString(s) {
		return nil, errors.New("plain scalar is not valid UTF-8")
	}
	return s, nil
}

func splitYAMLFlow(s string, separator rune) ([]string, error) {
	var parts []string
	inSingle, inDouble, escaped := false, false, false
	depth := 0
	start := 0
	for i, r := range s {
		if escaped {
			escaped = false
			continue
		}
		if inDouble && r == '\\' {
			escaped = true
			continue
		}
		switch r {
		case '\'':
			if !inDouble {
				inSingle = !inSingle
			}
		case '"':
			if !inSingle {
				inDouble = !inDouble
			}
		case '[', '{':
			if !inSingle && !inDouble {
				depth++
			}
		case ']', '}':
			if !inSingle && !inDouble {
				depth--
				if depth < 0 {
					return nil, errors.New("unbalanced flow collection")
				}
			}
		default:
			if r == separator && !inSingle && !inDouble && depth == 0 {
				parts = append(parts, strings.TrimSpace(s[start:i]))
				start = i + len(string(r))
			}
		}
	}
	if inSingle || inDouble || depth != 0 {
		return nil, errors.New("unbalanced quoted string or flow collection")
	}
	parts = append(parts, strings.TrimSpace(s[start:]))
	return parts, nil
}

func splitYAMLFlowPair(s string) (key, value string, ok bool) {
	inSingle, inDouble, escaped := false, false, false
	depth := 0
	for i, r := range s {
		if escaped {
			escaped = false
			continue
		}
		if inDouble && r == '\\' {
			escaped = true
			continue
		}
		switch r {
		case '\'':
			if !inDouble {
				inSingle = !inSingle
			}
		case '"':
			if !inSingle {
				inDouble = !inDouble
			}
		case '[', '{':
			if !inSingle && !inDouble {
				depth++
			}
		case ']', '}':
			if !inSingle && !inDouble && depth > 0 {
				depth--
			}
		case ':':
			if !inSingle && !inDouble && depth == 0 {
				return strings.TrimSpace(s[:i]), strings.TrimSpace(s[i+1:]), true
			}
		}
	}
	return "", "", false
}
