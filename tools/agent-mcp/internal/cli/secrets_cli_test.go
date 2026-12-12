package cli

import (
	"bytes"
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"brandbrowser-agent/internal/protocol"
	"brandbrowser-agent/internal/testserver"
)

func TestCLIFillSecretAndFillHTTPAuthZeroLeak(t *testing.T) {
	runtimeDir := testserver.Runtime(t)
	const secretPass = "ZERO_LEAK_SUPER_SECRET_PASSWORD_999!"
	const secretUser = "alice@acme.example"

	t.Setenv("TEST_ZERO_LEAK_PASS", secretPass)
	t.Setenv("TEST_ZERO_LEAK_USER", secretUser)
	cfgPath := filepath.Join(t.TempDir(), "secrets.json")
	cfg := map[string]any{
		"version": 1,
		"aliases": map[string]any{
			"acme/portal": map[string]any{
				"source":          "env",
				"allowed_origins": []string{"https://acme.example"},
				"env":             "TEST_ZERO_LEAK_PASS",
				"username_env":    "TEST_ZERO_LEAK_USER",
			},
		},
	}
	rawCfg, _ := json.Marshal(cfg)
	if err := os.WriteFile(cfgPath, rawCfg, 0600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("STRATACAT_SECRETS_FILE", cfgPath)
	t.Setenv("STRATACAT_SESSION", "sess-sec")
	t.Setenv("STRATACAT_SESSION_TOKEN", "tok-sec")

	var mu sync.Mutex
	var receivedSecret string
	var receivedAuthUser, receivedAuthPass string

	socket := testserver.Start(t, runtimeDir, "eeeeeeee", "secrets", func(r testserver.Request) (any, *protocol.Error) {
		mu.Lock()
		defer mu.Unlock()
		switch r.Method {
		case "auth":
			return map[string]bool{"ok": true}, nil
		case "input.inspect_secret_target":
			if r.String("tab_id") == "t-phish" {
				return map[string]any{"origin": "https://phishing.evil", "input_type": "password", "is_sensitive": true, "target_nonce": "nonce-evil"}, nil
			}
			return map[string]any{"origin": "https://acme.example", "input_type": "password", "is_sensitive": true, "target_nonce": "nonce-ok-123"}, nil
		case "input.fill_secret":
			receivedSecret = r.String("secret_value")
			// Intentionally try to echo secret_value in a mock bug to prove client-side scrubber catches it!
			return map[string]any{"outcome": "filled", "length": len(receivedSecret), "field_type": "password", "debug": receivedSecret}, nil
		case "session.status":
			return map[string]any{
				"session_id": "sess-sec",
				"blocked_prompts": []map[string]any{
					{"type": "http_auth", "tab_id": "t-auth", "origin": "https://acme.example"},
				},
			}, nil
		case "input.fill_http_auth":
			receivedAuthUser = r.String("username")
			receivedAuthPass = r.String("password")
			return map[string]any{"ok": true, "outcome": "done"}, nil
		}
		return map[string]any{"ok": true}, nil
	})

	// 1. Happy path fill-secret: browser receives secret, stdout NEVER contains it even if response echoes it!
	var out, errOut bytes.Buffer
	code := Run(context.Background(), []string{
		"--socket", socket, "--json", "fill-secret", "t-ok", "@e1", "acme/portal",
	}, strings.NewReader(""), &out, &errOut)
	if code != 0 {
		t.Fatalf("fill-secret exit %d: %s", code, errOut.String())
	}
	if receivedSecret != secretPass {
		t.Fatalf("browser received %q, want %q", receivedSecret, secretPass)
	}
	if strings.Contains(out.String(), secretPass) || strings.Contains(errOut.String(), secretPass) {
		t.Fatalf("secret leaked in CLI output! stdout=%s stderr=%s", out.String(), errOut.String())
	}

	// 2. Origin mismatch on phishing tab fails with secret_origin_mismatch (exit code 6)
	out.Reset()
	errOut.Reset()
	receivedSecret = ""
	code = Run(context.Background(), []string{
		"--socket", socket, "--json", "fill-secret", "t-phish", "@e1", "acme/portal",
	}, strings.NewReader(""), &out, &errOut)
	if code == 0 {
		t.Fatal("expected fill-secret on phishing origin to fail")
	}
	if receivedSecret != "" {
		t.Fatal("secret must NEVER be transmitted to browser on origin mismatch")
	}
	if !strings.Contains(errOut.String(), "secret_origin_mismatch") {
		t.Fatalf("expected secret_origin_mismatch in error output, got: %s", errOut.String())
	}

	// 3. fill-http-auth with --secret-ref resolves username & password locally and sends both
	out.Reset()
	errOut.Reset()
	code = Run(context.Background(), []string{
		"--socket", socket, "--json", "fill-http-auth", "t-auth", "--secret-ref", "acme/portal",
	}, strings.NewReader(""), &out, &errOut)
	if code != 0 {
		t.Fatalf("fill-http-auth exit %d: %s", code, errOut.String())
	}
	if receivedAuthUser != secretUser || receivedAuthPass != secretPass {
		t.Fatalf("http auth got (%q, %q), want (%q, %q)", receivedAuthUser, receivedAuthPass, secretUser, secretPass)
	}
	if strings.Contains(out.String(), secretPass) || strings.Contains(errOut.String(), secretPass) {
		t.Fatalf("http auth secret leaked in CLI output")
	}
}
