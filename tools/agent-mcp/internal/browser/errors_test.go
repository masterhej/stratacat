package browser

import (
	"encoding/json"
	"strings"
	"testing"

	"brandbrowser-agent/internal/protocol"
)

func TestErrorCatalogDescribeErrorExhaustive(t *testing.T) {
	if len(ErrorCatalog) == 0 {
		t.Fatal("ErrorCatalog is empty")
	}
	seen := 0
	for code, meta := range ErrorCatalog {
		t.Run(code, func(t *testing.T) {
			seen++
			if meta.Code != code {
				t.Fatalf("catalog key %q has mismatched metadata code %q", code, meta.Code)
			}
			if meta.Hint == "" {
				t.Fatalf("catalog code %q has an empty hint", code)
			}
			data, err := json.Marshal(map[string]string{"agent_code": code})
			if err != nil {
				t.Fatal(err)
			}
			described := DescribeError(&protocol.Error{
				Code:    meta.RPCCode,
				Message: "catalog probe",
				Data:    data,
			})
			if described.Code != code {
				t.Fatalf("DescribeError code = %q, want %q", described.Code, code)
			}
			if described.Retryable != meta.Retryable {
				t.Fatalf("DescribeError retryable = %v, want %v", described.Retryable, meta.Retryable)
			}
			if described.Hint != meta.Hint {
				t.Fatalf("DescribeError hint = %q, want catalog hint %q", described.Hint, meta.Hint)
			}
			// StructuredError intentionally does not serialize process exit metadata;
			// resolve the described canonical code back through the same generated
			// catalog used by the CLI and require the exact exit mapping to remain stable.
			if exit := LookupErrorMeta(described.Code).CLIExit; exit != meta.CLIExit {
				t.Fatalf("CLI exit for %q = %d, want %d", code, exit, meta.CLIExit)
			}
		})
	}
	if seen != len(ErrorCatalog) {
		t.Fatalf("covered %d catalog entries, want %d", seen, len(ErrorCatalog))
	}
}

func TestRedactSensitiveJSONUsesGeneratedKeys(t *testing.T) {
	raw := json.RawMessage(`{
		"username":"alice",
		"password":"super-secret",
		"nested":{"api_key":"key-value","cookie":"session-cookie","count":3},
		"items":[{"authorization":"Bearer value"},{"safe":"kept"}],
		"large":9007199254740993
	}`)
	redacted := RedactSensitiveJSON(raw)
	text := string(redacted)
	for _, leaked := range []string{"super-secret", "key-value", "session-cookie", "Bearer value", "password", "api_key", "cookie", "authorization"} {
		if strings.Contains(text, leaked) {
			t.Fatalf("RedactSensitiveJSON leaked %q in %s", leaked, text)
		}
	}
	var decoded map[string]any
	if err := json.Unmarshal(redacted, &decoded); err != nil {
		t.Fatalf("redacted payload is invalid JSON: %v", err)
	}
	if decoded["username"] != "alice" {
		t.Fatalf("non-sensitive username was stripped: %s", text)
	}
	if !strings.Contains(text, `"large":9007199254740993`) {
		t.Fatalf("large number lost precision during redaction: %s", text)
	}
}

func TestScrubSensitiveJSONEscapedPrefixAndValidStructure(t *testing.T) {
	// 1. Longest-first replacement prevents prefix secret ("acme") from leaking longer suffix ("-secret-99").
	text := ScrubSensitiveText("user=acme pass=acme-secret-99", "acme", "acme-secret-99")
	if strings.Contains(text, "-secret-99") || strings.Contains(text, "acme") {
		t.Fatalf("ScrubSensitiveText leaked prefix suffix: %q", text)
	}

	// 2. JSON-escaped secrets (quotes, backslashes, newlines, < > &) MUST be scrubbed inside JSON strings,
	//    while numeric TOTP ("123456") and boolean/null strings ("true", "null") MUST NOT corrupt JSON syntax!
	escapedSecret := `p"a\s<s&w>d` + "\n99"
	payload, err := json.Marshal(map[string]any{
		"msg":        "echo " + escapedSecret + " and acme-secret-99",
		"elapsed_ms": 123456,
		"ok":         true,
		"none":       nil,
		"large":      json.Number("9007199254740993"),
		"totp_text":  "code is 123456",
	})
	if err != nil {
		t.Fatal(err)
	}
	scrubbed := ScrubSensitiveJSON(payload, "acme", "acme-secret-99", escapedSecret, "123456", "true", "null")
	if !json.Valid(scrubbed) {
		t.Fatalf("ScrubSensitiveJSON produced invalid JSON: %s", scrubbed)
	}
	if strings.Contains(string(scrubbed), "-secret-99") || strings.Contains(string(scrubbed), `p\"a`) || strings.Contains(string(scrubbed), `\u003c`) {
		t.Fatalf("ScrubSensitiveJSON leaked escaped or suffix secret: %s", scrubbed)
	}
	var decoded map[string]any
	dec := json.NewDecoder(strings.NewReader(string(scrubbed)))
	dec.UseNumber()
	if err := dec.Decode(&decoded); err != nil {
		t.Fatalf("failed to decode scrubbed JSON: %v (%s)", err, scrubbed)
	}
	if decoded["elapsed_ms"] != json.Number("123456") || decoded["ok"] != true || decoded["none"] != nil {
		t.Fatalf("ScrubSensitiveJSON corrupted non-string primitives: %+v", decoded)
	}
	if decoded["large"] != json.Number("9007199254740993") {
		t.Fatalf("ScrubSensitiveJSON lost large int precision: %v", decoded["large"])
	}
	if decoded["totp_text"] != "code is [redacted]" {
		t.Fatalf("ScrubSensitiveJSON failed to scrub string TOTP: %v", decoded["totp_text"])
	}
}

func TestScrubSensitiveShortSecretsExactMatchOnly(t *testing.T) {
	secrets := []string{"a", "ab", "abc", "acme"}
	payload, err := json.Marshal(map[string]any{
		"outcome":     "done",
		"tab_id":      "tab-1",
		"url":         "https://example.test/a/ab/abc?x=a",
		"filled":      "value a ab abc",
		"error":       "problem a ab abc",
		"message":     "message with abc and acme-secret",
		"exact_one":   "a",
		"exact_two":   "ab",
		"exact_three": "abc",
		"acme_key":    "key acme_key",
		"nested": map[string]any{
			"a":   "a",
			"key": "abc acme",
		},
	})
	if err != nil {
		t.Fatal(err)
	}

	scrubbed := ScrubSensitiveJSON(payload, secrets...)
	if !json.Valid(scrubbed) {
		t.Fatalf("ScrubSensitiveJSON produced invalid JSON: %s", scrubbed)
	}
	var decoded map[string]any
	if err := json.Unmarshal(scrubbed, &decoded); err != nil {
		t.Fatalf("decode scrubbed JSON: %v", err)
	}
	for _, key := range []string{"outcome", "tab_id", "url", "filled", "error", "message", "acme_key"} {
		if _, ok := decoded[key]; !ok {
			t.Fatalf("JSON object key %q was not preserved: %s", key, scrubbed)
		}
	}
	if decoded["url"] != "https://example.test/a/ab/abc?x=a" {
		t.Fatalf("short secrets garbled URL: %v", decoded["url"])
	}
	if decoded["filled"] != "value a ab abc" {
		t.Fatalf("short secrets garbled filled value: %v", decoded["filled"])
	}
	if decoded["error"] != "problem a ab abc" {
		t.Fatalf("short secrets garbled error value: %v", decoded["error"])
	}
	if decoded["exact_one"] != "[redacted]" || decoded["exact_two"] != "[redacted]" || decoded["exact_three"] != "[redacted]" {
		t.Fatalf("exact short secret values were not redacted: %+v", decoded)
	}
	if decoded["message"] != "message with abc and [redacted]-secret" {
		t.Fatalf("long secret was not substring scrubbed: %v", decoded["message"])
	}
	if decoded["acme_key"] != "key [redacted]_key" {
		t.Fatalf("long secret substring inside a string value was not scrubbed: %v", decoded["acme_key"])
	}
	nested, ok := decoded["nested"].(map[string]any)
	if !ok {
		t.Fatalf("nested object missing or invalid: %+v", decoded["nested"])
	}
	if nested["a"] != "[redacted]" {
		t.Fatalf("exact nested short secret was not redacted: %+v", nested)
	}
	if nested["key"] != "abc [redacted]" {
		t.Fatalf("nested long secret was not substring scrubbed: %+v", nested)
	}

	for _, secret := range []string{"a", "ab", "abc"} {
		if got := ScrubSensitiveText(secret, secret); got != "[redacted]" {
			t.Fatalf("exact text for %q = %q, want [redacted]", secret, got)
		}
		embedded := "value " + secret + " suffix"
		if got := ScrubSensitiveText(embedded, secret); got != embedded {
			t.Fatalf("short secret %q garbled embedded text: %q", secret, got)
		}
	}
	if got := ScrubSensitiveText("value acme suffix", "acme"); got != "value [redacted] suffix" {
		t.Fatalf("long secret text was not substring scrubbed: %q", got)
	}
	malformed := ScrubSensitiveJSON(json.RawMessage(`{"ok":true} trailing-secret-99`), "trailing-secret-99")
	if !json.Valid(malformed) || strings.Contains(string(malformed), "trailing-secret-99") || string(malformed) != `"[redacted]"` {
		t.Fatalf("ScrubSensitiveJSON leaked trailing secret or emitted invalid JSON: %s", malformed)
	}
	malformedShort := ScrubSensitiveJSON(json.RawMessage(`{"msg":"abc"} junk`), "abc")
	if !json.Valid(malformedShort) || strings.Contains(string(malformedShort), "abc") || string(malformedShort) != `"[redacted]"` {
		t.Fatalf("ScrubSensitiveJSON leaked short secret in malformed JSON: %s", malformedShort)
	}
	malformedEscaped := ScrubSensitiveJSON(json.RawMessage(`{"msg":"a\"b\\c\nd"} junk`), "a\"b\\c\nd")
	if !json.Valid(malformedEscaped) || strings.Contains(string(malformedEscaped), `a\"b`) || string(malformedEscaped) != `"[redacted]"` {
		t.Fatalf("ScrubSensitiveJSON leaked JSON-escaped secret in malformed JSON: %s", malformedEscaped)
	}
}
