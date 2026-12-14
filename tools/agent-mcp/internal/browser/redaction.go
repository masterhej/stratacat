package browser

import (
	"bytes"
	"encoding/json"
	"sort"
	"strings"
)

const redactedSecret = "[redacted]"
const minSubstringSecretLen = 4

// RedactTokenFieldsJSON removes every object member whose key contains
// "token" (case insensitive) from a JSON payload. Numbers are decoded with
// json.Number so redaction does not lose precision on large integer fields.
func RedactTokenFieldsJSON(raw json.RawMessage) json.RawMessage {
	return redactKeyFieldsJSON(raw, []string{"token"})
}

// RedactSensitiveJSON removes every object member whose key contains one of
// the generated SensitiveKeySubstrings (case insensitive) from a JSON payload.
// It is intended for audit and diagnostic output where credential-shaped fields
// must not be emitted even when their exact values are unknown. Numbers are
// decoded with json.Number so redaction does not lose precision on large
// integer fields.
func RedactSensitiveJSON(raw json.RawMessage) json.RawMessage {
	return redactKeyFieldsJSON(raw, SensitiveKeySubstrings)
}

func redactKeyFieldsJSON(raw json.RawMessage, substrings []string) json.RawMessage {
	if len(bytes.TrimSpace(raw)) == 0 {
		return raw
	}
	needles := make([]string, 0, len(substrings))
	for _, substring := range substrings {
		if needle := strings.ToLower(strings.TrimSpace(substring)); needle != "" {
			needles = append(needles, needle)
		}
	}
	if len(needles) == 0 {
		return raw
	}
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.UseNumber()
	var value any
	if err := decoder.Decode(&value); err != nil {
		return raw
	}
	redacted, changed := stripKeyFields(value, needles)
	if !changed {
		return raw
	}
	out, err := json.Marshal(redacted)
	if err != nil {
		return raw
	}
	return json.RawMessage(out)
}

func stripKeyFields(value any, needles []string) (any, bool) {
	switch typed := value.(type) {
	case map[string]any:
		changed := false
		for key, child := range typed {
			lowerKey := strings.ToLower(key)
			sensitive := false
			for _, needle := range needles {
				if strings.Contains(lowerKey, needle) {
					sensitive = true
					break
				}
			}
			if sensitive {
				delete(typed, key)
				changed = true
				continue
			}
			var childChanged bool
			typed[key], childChanged = stripKeyFields(child, needles)
			changed = changed || childChanged
		}
		return typed, changed
	case []any:
		changed := false
		for index, child := range typed {
			var childChanged bool
			typed[index], childChanged = stripKeyFields(child, needles)
			changed = changed || childChanged
		}
		return typed, changed
	default:
		return value, false
	}
}

func sortedSecrets(secrets []string) []string {
	if len(secrets) == 0 {
		return nil
	}
	seen := make(map[string]struct{}, len(secrets))
	ordered := make([]string, 0, len(secrets))
	for _, secret := range secrets {
		if secret == "" {
			continue
		}
		if _, dup := seen[secret]; dup {
			continue
		}
		seen[secret] = struct{}{}
		ordered = append(ordered, secret)
	}
	sort.Slice(ordered, func(i, j int) bool {
		if len(ordered[i]) != len(ordered[j]) {
			return len(ordered[i]) > len(ordered[j])
		}
		return ordered[i] < ordered[j]
	})
	return ordered
}

// ScrubSensitiveText replaces exact secret values embedded in a text payload,
// longest secrets first so shorter substrings cannot leak longer suffixes.
// Secrets shorter than minSubstringSecretLen redact only exact whole-payload matches.
func ScrubSensitiveText(text string, secrets ...string) string {
	return scrubWithOrdered(text, sortedSecrets(secrets))
}

// ScrubSensitiveJSON scrubs exact secret values inside decoded JSON string
// values while preserving object keys, json.Number, booleans, and nulls so
// numeric TOTP codes or short usernames cannot corrupt JSON structure or miss
// JSON-escaped characters such as quotes, backslashes, newlines, or < > &).
func ScrubSensitiveJSON(raw json.RawMessage, secrets ...string) json.RawMessage {
	if len(bytes.TrimSpace(raw)) == 0 {
		return raw
	}
	ordered := sortedSecrets(secrets)
	if len(ordered) == 0 {
		return raw
	}
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.UseNumber()
	var value any
	if !json.Valid(raw) || decoder.Decode(&value) != nil {
		// Fail closed on malformed JSON so trailing bytes, JSON-escaped secrets,
		// or exact short secret values cannot bypass structured redaction.
		return json.RawMessage(`"` + redactedSecret + `"`)
	}
	scrubbed, changed := scrubJSONValue(value, ordered)
	if !changed {
		return raw
	}
	out, err := json.Marshal(scrubbed)
	if err != nil {
		return raw
	}
	return json.RawMessage(out)
}

func scrubWithOrdered(text string, ordered []string) string {
	for _, secret := range ordered {
		if len(secret) < minSubstringSecretLen {
			if text == secret {
				text = redactedSecret
			}
			continue
		}
		text = strings.ReplaceAll(text, secret, redactedSecret)
	}
	return text
}

func scrubJSONValue(value any, ordered []string) (any, bool) {
	switch typed := value.(type) {
	case string:
		next := scrubWithOrdered(typed, ordered)
		return next, next != typed
	case map[string]any:
		changed := false
		out := make(map[string]any, len(typed))
		for key, child := range typed {
			nextChild, childChanged := scrubJSONValue(child, ordered)
			if childChanged {
				changed = true
			}
			out[key] = nextChild
		}
		if !changed {
			return typed, false
		}
		return out, true
	case []any:
		changed := false
		for i, child := range typed {
			nextChild, childChanged := scrubJSONValue(child, ordered)
			if childChanged {
				typed[i] = nextChild
				changed = true
			}
		}
		return typed, changed
	default:
		return value, false
	}
}
