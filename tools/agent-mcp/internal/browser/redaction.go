package browser

import (
	"bytes"
	"encoding/json"
	"strings"
)

const redactedSecret = "[redacted]"

// RedactTokenFieldsJSON removes every object member whose key contains
// "token" (case insensitive) from a JSON payload. Numbers are decoded with
// json.Number so redaction does not lose precision on large integer fields.
func RedactTokenFieldsJSON(raw json.RawMessage) json.RawMessage {
	if len(bytes.TrimSpace(raw)) == 0 {
		return raw
	}
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.UseNumber()
	var value any
	if err := decoder.Decode(&value); err != nil {
		return raw
	}
	redacted, changed := stripTokenFields(value)
	if !changed {
		return raw
	}
	out, err := json.Marshal(redacted)
	if err != nil {
		return raw
	}
	return json.RawMessage(out)
}

func stripTokenFields(value any) (any, bool) {
	switch typed := value.(type) {
	case map[string]any:
		changed := false
		for key, child := range typed {
			if strings.Contains(strings.ToLower(key), "token") {
				delete(typed, key)
				changed = true
				continue
			}
			var childChanged bool
			typed[key], childChanged = stripTokenFields(child)
			changed = changed || childChanged
		}
		return typed, changed
	case []any:
		changed := false
		for index, child := range typed {
			var childChanged bool
			typed[index], childChanged = stripTokenFields(child)
			changed = changed || childChanged
		}
		return typed, changed
	default:
		return value, false
	}
}

// ScrubSensitiveText replaces exact secret values embedded in a text payload.
func ScrubSensitiveText(text string, secrets ...string) string {
	for _, secret := range secrets {
		if secret != "" {
			text = strings.ReplaceAll(text, secret, redactedSecret)
		}
	}
	return text
}
