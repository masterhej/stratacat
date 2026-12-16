package secrets

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func writeTestSecretsConfig(t *testing.T, cfg Config) string {
	t.Helper()
	dir := t.TempDir()
	p := filepath.Join(dir, "secrets.json")
	raw, err := json.Marshal(cfg)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(p, raw, 0o600); err != nil {
		t.Fatal(err)
	}
	return p
}

func TestBrandScopedBrokerGoldenParity(t *testing.T) {
	t.Setenv("ALPHA_PW", "alpha-secret-val")
	t.Setenv("BETA_PW", "beta-secret-val")
	t.Setenv("SHARED_PW", "shared-secret-val")

	cfgPath := writeTestSecretsConfig(t, Config{
		Version: 1,
		Aliases: map[string]AliasEntry{
			"alpha/login": {
				Source:         "env",
				PasswordEnv:    "ALPHA_PW",
				AllowedOrigins: []string{"https://app.example"},
			},
			"tagged-beta": {
				Source:         "env",
				Brand:          "beta",
				PasswordEnv:    "BETA_PW",
				AllowedOrigins: []string{"https://app.example"},
			},
			"multi-brand": {
				Source:         "env",
				Brands:         []string{"alpha", "gamma"},
				PasswordEnv:    "SHARED_PW",
				AllowedOrigins: []string{"https://app.example"},
			},
		},
	})
	t.Setenv("STRATACAT_SECRETS_FILE", cfgPath)

	cases := []struct {
		name      string
		brands    []string
		alias     string
		wantVal   string
		wantError string
	}{
		{"alpha owns prefixed alias", []string{"alpha", "uuid-a"}, "alpha/login", "alpha-secret-val", ""},
		{"beta denied alpha prefixed alias", []string{"beta", "uuid-b"}, "alpha/login", "", "secret_source_denied"},
		{"beta owns brand-tagged alias", []string{"beta", "uuid-b"}, "tagged-beta", "beta-secret-val", ""},
		{"alpha denied beta-tagged alias", []string{"alpha", "uuid-a"}, "tagged-beta", "", "secret_source_denied"},
		{"alpha owns multi-brand alias", []string{"alpha", "uuid-a"}, "multi-brand", "shared-secret-val", ""},
		{"beta denied multi-brand alias", []string{"beta", "uuid-b"}, "multi-brand", "", "secret_source_denied"},
		{"unscoped broker denied brand-tagged alias", nil, "tagged-beta", "", "secret_source_denied"},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			b := BrandScopedBroker(tc.brands...)
			got, err := b.Resolve(context.Background(), tc.alias, "password", "https://app.example")
			if tc.wantError != "" {
				if err == nil {
					t.Fatalf("expected error %q, got value %q", tc.wantError, got)
				}
				var se *Error
				if !errors.As(err, &se) || se.Code != tc.wantError {
					t.Fatalf("expected error code %q, got %v", tc.wantError, err)
				}
				return
			}
			if err != nil {
				t.Fatalf("unexpected error: %v", err)
			}
			if got != tc.wantVal {
				t.Fatalf("got %q, want %q", got, tc.wantVal)
			}
		})
	}
}

func TestExecuteBatchActionsResumableContinuationAndCancellation(t *testing.T) {
	t.Setenv("BATCH_PW", "CanaryBatchSecret!42")
	cfgPath := writeTestSecretsConfig(t, Config{
		Version: 1,
		Aliases: map[string]AliasEntry{
			"alpha/site": {
				Source:         "env",
				Brand:          "alpha",
				PasswordEnv:    "BATCH_PW",
				AllowedOrigins: []string{"https://login.example"},
			},
		},
	})
	t.Setenv("STRATACAT_SECRETS_FILE", cfgPath)
	broker := BrandScopedBroker("alpha")

	// 1. Happy path: Go strips secret_ref from input.batch, verifies origin on continuation, sends input.batch_continue.
	var methods []string
	var sentSecret string
	var recorded []string
	call := func(_ context.Context, method string, params map[string]json.RawMessage) (json.RawMessage, error) {
		methods = append(methods, method)
		switch method {
		case "input.batch":
			raw, _ := json.Marshal(params)
			if strings.Contains(string(raw), "alpha/site") || strings.Contains(string(raw), "CanaryBatchSecret") {
				t.Fatalf("secret descriptor or plaintext leaked into input.batch: %s", raw)
			}
			return json.RawMessage(`{"outcome":"batch_continue","continuation":{"batch_id":"b-1","step_index":0,"slot":"slot-0","origin":"https://login.example","input_type":"password","is_sensitive":true,"target_nonce":"nonce-1"}}`), nil
		case "input.batch_continue":
			sentSecret = jsonString(params["secret_value"])
			if jsonString(params["target_nonce"]) != "nonce-1" || jsonString(params["batch_id"]) != "b-1" {
				t.Fatalf("unexpected continuation params: %v", params)
			}
			return json.RawMessage(`{"outcome":"done","completed":2,"total_steps":2}`), nil
		default:
			t.Fatalf("unexpected method %q", method)
			return nil, nil
		}
	}

	args := map[string]json.RawMessage{
		"session_id": marshalParam("s-1"),
		"tab_id":     marshalParam("t-1"),
		"steps": marshalParam([]map[string]any{
			{"action": "fill_secret", "ref": "@f0e2", "field": "password", "secret_ref": "alpha/site"},
			{"action": "click", "ref": "@f0e3"},
		}),
	}
	res, err := ExecuteBatchActions(context.Background(), broker, call, func(v string) { recorded = append(recorded, v) }, args)
	if err != nil {
		t.Fatalf("ExecuteBatchActions failed: %v", err)
	}
	if len(methods) != 2 || methods[0] != "input.batch" || methods[1] != "input.batch_continue" {
		t.Fatalf("unexpected call sequence: %v", methods)
	}
	if sentSecret != "CanaryBatchSecret!42" {
		t.Fatalf("unexpected filled secret: %q", sentSecret)
	}
	if len(recorded) != 1 || recorded[0] != "CanaryBatchSecret!42" {
		t.Fatalf("secret recorder not notified: %v", recorded)
	}
	if !strings.Contains(string(res), `"outcome":"done"`) {
		t.Fatalf("unexpected final response: %s", res)
	}

	// 2. Origin mismatch on continuation: Go rejects BEFORE resolving secret and sends cancel=true!
	var cancelled bool
	callMismatch := func(_ context.Context, method string, params map[string]json.RawMessage) (json.RawMessage, error) {
		switch method {
		case "input.batch":
			return json.RawMessage(`{"outcome":"batch_continue","continuation":{"batch_id":"b-2","step_index":0,"slot":"slot-0","origin":"https://evil.example","input_type":"password","is_sensitive":true,"target_nonce":"nonce-2"}}`), nil
		case "input.batch_continue":
			if string(params["cancel"]) == "true" && jsonString(params["batch_id"]) == "b-2" {
				cancelled = true
				return json.RawMessage(`{"outcome":"cancelled"}`), nil
			}
			t.Fatalf("expected cancel=true on origin mismatch, got %v", params)
		}
		return nil, nil
	}
	_, err = ExecuteBatchActions(context.Background(), broker, callMismatch, nil, args)
	if err == nil {
		t.Fatal("expected origin mismatch error")
	}
	var se *Error
	if !errors.As(err, &se) || se.Code != "secret_origin_mismatch" {
		t.Fatalf("expected secret_origin_mismatch, got %v", err)
	}
	if !cancelled {
		t.Fatal("expected batch continuation to be cancelled cleanly on origin mismatch")
	}
}
