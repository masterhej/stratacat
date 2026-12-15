package cli

import (
	"bytes"
	"context"
	"encoding/json"
	"path/filepath"
	"strings"
	"testing"

	"brandbrowser-agent/internal/secrets"
)

func TestSecretListAndShowCLI(t *testing.T) {
	vaultPath := filepath.Join(t.TempDir(), "generated-secrets.json")
	t.Setenv("STRATACAT_GENERATED_SECRETS_FILE", vaultPath)

	broker := (&secrets.Broker{GeneratedVaultPath: vaultPath}).WithBrandContext("bench")
	pw, _, err := broker.ResolveGenerated(secrets.InlineSecret{
		Source:   "generate",
		Name:     "bench-signup",
		Username: "owner@example.com",
	}, "password", "http://127.0.0.1:8765")
	if err != nil {
		t.Fatalf("ResolveGenerated failed: %v", err)
	}

	// secret list must NEVER output the password.
	var listOut, listErr bytes.Buffer
	code := Run(context.Background(), []string{"secret", "list", "--json"}, strings.NewReader(""), &listOut, &listErr)
	if code != 0 {
		t.Fatalf("secret list exit=%d stderr=%s", code, listErr.String())
	}
	if strings.Contains(listOut.String(), pw) {
		t.Fatalf("secret list leaked password: %s", listOut.String())
	}
	if !strings.Contains(listOut.String(), "bench-signup") {
		t.Fatalf("secret list missing bench-signup: %s", listOut.String())
	}

	// secret show --json returns the entry including password.
	var showOut, showErr bytes.Buffer
	code = Run(context.Background(), []string{"secret", "show", "bench-signup", "--json"}, strings.NewReader(""), &showOut, &showErr)
	if code != 0 {
		t.Fatalf("secret show exit=%d stderr=%s", code, showErr.String())
	}
	var entry secrets.GeneratedEntry
	if err := json.Unmarshal(showOut.Bytes(), &entry); err != nil {
		t.Fatalf("unmarshal secret show json: %v (%s)", err, showOut.String())
	}
	if entry.Password != pw || entry.Username != "owner@example.com" || entry.Origin != "http://127.0.0.1:8765" {
		t.Fatalf("unexpected secret show entry: %+v", entry)
	}
}
