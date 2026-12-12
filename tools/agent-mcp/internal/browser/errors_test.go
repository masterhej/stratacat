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
