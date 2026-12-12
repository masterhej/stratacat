package secrets

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

func TestRFC6238TOTPVectors(t *testing.T) {
	// Official RFC 6238 Appendix B test vectors.
	sha1Key := []byte("12345678901234567890")
	sha256Key := []byte("12345678901234567890123456789012")
	sha512Key := []byte("1234567890123456789012345678901234567890123456789012345678901234")

	cases := []struct {
		ts   int64
		key  []byte
		algo string
		want string
	}{
		{59, sha1Key, "SHA1", "94287082"},
		{59, sha256Key, "SHA256", "46119246"},
		{59, sha512Key, "SHA512", "90693936"},
		{1111111109, sha1Key, "SHA1", "07081804"},
		{1111111109, sha256Key, "SHA256", "68084774"},
		{1111111109, sha512Key, "SHA512", "25091201"},
		{1234567890, sha1Key, "SHA1", "89005924"},
	}
	for _, tc := range cases {
		got, err := GenerateTOTPRaw(tc.key, time.Unix(tc.ts, 0), TOTPParams{
			Period:    30,
			Digits:    8,
			Algorithm: tc.algo,
		})
		if err != nil {
			t.Fatalf("GenerateTOTPRaw(%s, %d): %v", tc.algo, tc.ts, err)
		}
		if got != tc.want {
			t.Fatalf("TOTP(%s, %d) = %s, want %s", tc.algo, tc.ts, got, tc.want)
		}
	}
	// Base32 unpadded/spaced test ("GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ" = "12345678901234567890").
	code, err := GenerateTOTP("gezd gnbv-gy3t qojq gezd gnbv gy3t qojq", time.Unix(59, 0), TOTPParams{Digits: 6})
	if err != nil || code != "287082" {
		t.Fatalf("GenerateTOTP(base32) = %q, %v; want 287082", code, err)
	}
}

func TestMatchOriginSecurity(t *testing.T) {
	if MatchOrigin("https://biz.yelp.com", nil) {
		t.Fatal("empty allowed_origins must fail closed")
	}
	if !MatchOrigin("https://biz.yelp.com", []string{"https://*.yelp.com"}) {
		t.Fatal("expected subdomain wildcard match")
	}
	if MatchOrigin("http://biz.yelp.com", []string{"https://*.yelp.com"}) {
		t.Fatal("scheme downgrade http must not match https")
	}
	if MatchOrigin("https://evil.com", []string{"https://*.com"}) {
		t.Fatal("single-label public suffix wildcard *.com must be rejected")
	}
	if MatchOrigin("https://evil.co.uk", []string{"https://*.co.uk"}) {
		t.Fatal("multi-part public suffix wildcard *.co.uk must be rejected")
	}
	if MatchOrigin("https://biz.yelp.com:8443", []string{"https://*.yelp.com"}) {
		t.Fatal("non-default port must not match default-port pattern")
	}
	// Wave 8 review regressions (#7): strict subdomain, userinfo, path, multi-tenant PSL
	if MatchOrigin("https://yelp.com", []string{"https://*.yelp.com"}) {
		t.Fatal("wildcard *.yelp.com must NOT match apex yelp.com")
	}
	if MatchOrigin("https://user:pass@biz.yelp.com", []string{"https://*.yelp.com"}) {
		t.Fatal("targetOrigin containing userinfo must be rejected")
	}
	if MatchOrigin("https://biz.yelp.com/login", []string{"https://*.yelp.com"}) {
		t.Fatal("targetOrigin with non-root path must be rejected")
	}
	if MatchOrigin("https://evil.github.io", []string{"https://*.github.io"}) {
		t.Fatal("multi-tenant public suffix *.github.io must be rejected")
	}
	if MatchOrigin("https://b.com", []string{"https://*.a.com@b.com"}) {
		t.Fatal("malformed wildcard containing @ must be rejected")
	}
}

func TestBrokerPermissionsConfinementOriginAndKeePassXC(t *testing.T) {
	tmp := t.TempDir()
	secretDir := filepath.Join(tmp, "secrets")
	outsideDir := filepath.Join(tmp, "outside")
	if err := os.MkdirAll(secretDir, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(outsideDir, 0700); err != nil {
		t.Fatal(err)
	}

	// 1. Confined JSON secret file (0600) & outside file
	confinedFile := filepath.Join(secretDir, "acme.json")
	os.WriteFile(confinedFile, []byte(`{"username":"owner@acme.test","password":"FILE_SECRET_PASS_99!"}`), 0600)
	outsideFile := filepath.Join(outsideDir, "escape.json")
	os.WriteFile(outsideFile, []byte(`{"password":"OUTSIDE_SECRET"}`), 0600)

	// 2. Mock keepassxc-cli binary verifying argv array + stdin password passing (zero shell)
	var mockBin string
	kdbx := filepath.Join(tmp, "vault.kdbx")
	os.WriteFile(kdbx, []byte("mock-kdbx"), 0600)
	keyfile := filepath.Join(tmp, "vault.key")
	os.WriteFile(keyfile, []byte("mock-key"), 0600)
	invokedMarker := filepath.Join(tmp, "kp-invoked")
	if runtime.GOOS != "windows" {
		mockBin = filepath.Join(tmp, "mock-keepassxc-cli")
		script := `#!/bin/sh
touch "` + invokedMarker + `"
read master
if [ "$master" != "MASTER_VAULT_PW" ]; then
  echo "bad master" >&2
  exit 1
fi
for arg in "$@"; do
  if [ "$arg" = "-t" ]; then
    echo "654321"
    exit 0
  fi
  if [ "$arg" = "UserName" ]; then
    echo "kp-user@acme.test"
    exit 0
  fi
done
echo "KP_SUPER_SECRET_77!"
`
		if err := os.WriteFile(mockBin, []byte(script), 0700); err != nil {
			t.Fatal(err)
		}
	}

	t.Setenv("TEST_ENV_PASS", "ENV_SECRET_42!")
	t.Setenv("TEST_ENV_USER", "env-user@acme.test")
	t.Setenv("TEST_KP_MASTER", "MASTER_VAULT_PW")

	cfgPath := filepath.Join(tmp, "secrets.json")
	cfg := Config{
		Version: 1,
		Aliases: map[string]AliasEntry{
			"acme/env": {
				Source:         "env",
				AllowedOrigins: []string{"https://biz.yelp.com"},
				Env:            "TEST_ENV_PASS",
				UsernameEnv:    "TEST_ENV_USER",
			},
			"acme/file": {
				Source:         "file",
				AllowedOrigins: []string{"https://*.acme.test"},
				File:           confinedFile,
			},
			"acme/outside": {
				Source:         "file",
				AllowedOrigins: []string{"https://*.acme.test"},
				File:           outsideFile,
			},
			"acme/kp": {
				Source:         "keepassxc",
				AllowedOrigins: []string{"https://login.acme.test"},
				Database:       kdbx,
				Keyfile:        keyfile,
				Entry:          "Stratacat/acme/login",
				PasswordEnv:    "TEST_KP_MASTER",
			},
			"acme/kp-flag-inject": {
				Source:         "keepassxc",
				AllowedOrigins: []string{"https://login.acme.test"},
				Database:       kdbx,
				Entry:          "--evil-flag",
				PasswordEnv:    "TEST_KP_MASTER",
			},
			"acme/totp": {
				Source:         "totp",
				AllowedOrigins: []string{"https://login.acme.test"},
				TOTPSecret:     "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ",
				TOTPDigits:     6,
			},
		},
	}
	rawCfg, _ := json.Marshal(cfg)
	os.WriteFile(cfgPath, rawCfg, 0600)

	broker := &Broker{
		ConfigPath:   cfgPath,
		SecretDirs:   []string{secretDir},
		KeePassXCBin: mockBin,
		Now:          func() time.Time { return time.Unix(59, 0) },
	}

	// Reject world-readable secrets.json on Unix
	if runtime.GOOS != "windows" {
		os.Chmod(cfgPath, 0644)
		_, err := broker.Resolve(context.Background(), "acme/env", "password", "https://biz.yelp.com")
		if err == nil {
			t.Fatal("expected 0644 secrets.json to be rejected")
		}
		os.Chmod(cfgPath, 0600)

		// Reject symlink secrets.json
		symCfg := filepath.Join(tmp, "secrets-link.json")
		os.Symlink(cfgPath, symCfg)
		symBroker := &Broker{ConfigPath: symCfg}
		_, err = symBroker.Resolve(context.Background(), "acme/env", "password", "https://biz.yelp.com")
		var se *Error
		if !errors.As(err, &se) || se.Code != "symlink_rejected" {
			t.Fatalf("expected symlink_rejected for symlink secrets.json, got %v", err)
		}
	}

	// Env source happy path
	val, err := broker.Resolve(context.Background(), "acme/env", "password", "https://biz.yelp.com")
	if err != nil || val != "ENV_SECRET_42!" {
		t.Fatalf("env resolve = %q, %v", val, err)
	}

	// File source confined vs outside STRATACAT_SECRET_DIRS
	val, err = broker.Resolve(context.Background(), "acme/file", "password", "https://app.acme.test")
	if err != nil || val != "FILE_SECRET_PASS_99!" {
		t.Fatalf("file resolve = %q, %v", val, err)
	}
	_, err = broker.Resolve(context.Background(), "acme/outside", "password", "https://app.acme.test")
	if err == nil {
		t.Fatal("expected file outside STRATACAT_SECRET_DIRS to be rejected")
	}

	// TOTP source
	otp, err := broker.Resolve(context.Background(), "acme/totp", "totp", "https://login.acme.test")
	if err != nil || otp != "287082" {
		t.Fatalf("totp resolve = %q, %v", otp, err)
	}

	// KeePassXC: origin mismatch MUST fail BEFORE invoking keepassxc-cli!
	if runtime.GOOS != "windows" {
		_, err = broker.Resolve(context.Background(), "acme/kp", "password", "https://phishing.evil")
		var se *Error
		if !errors.As(err, &se) || se.Code != "secret_origin_mismatch" {
			t.Fatalf("expected secret_origin_mismatch, got %v", err)
		}
		if _, statErr := os.Stat(invokedMarker); statErr == nil {
			t.Fatal("keepassxc-cli must NOT be invoked when origin does not match allowed_origins!")
		}

		// Reject leading '-' flag injection on entry
		_, err = broker.Resolve(context.Background(), "acme/kp-flag-inject", "password", "https://login.acme.test")
		if err == nil {
			t.Fatal("expected leading '-' entry to be rejected")
		}

		// Happy paths: password, username, totp
		pw, err := broker.Resolve(context.Background(), "acme/kp", "password", "https://login.acme.test")
		if err != nil || pw != "KP_SUPER_SECRET_77!" {
			t.Fatalf("keepassxc password = %q, %v", pw, err)
		}
		u, err := broker.Resolve(context.Background(), "acme/kp", "username", "https://login.acme.test")
		if err != nil || u != "kp-user@acme.test" {
			t.Fatalf("keepassxc username = %q, %v", u, err)
		}
		kpTotp, err := broker.Resolve(context.Background(), "acme/kp", "totp", "https://login.acme.test")
		if err != nil || kpTotp != "654321" {
			t.Fatalf("keepassxc totp = %q, %v", kpTotp, err)
		}
	}
}

func TestExecuteFillSecretTwoPhaseAndZeroLeak(t *testing.T) {
	tmp := t.TempDir()
	t.Setenv("TWO_PHASE_PASS", "ULTRA_PRIVATE_PW_888!")
	cfgPath := filepath.Join(tmp, "secrets.json")
	cfg := Config{
		Version: 1,
		Aliases: map[string]AliasEntry{
			"acme/login": {
				Source:         "env",
				AllowedOrigins: []string{"https://acme.example"},
				Env:            "TWO_PHASE_PASS",
			},
		},
	}
	rawCfg, _ := json.Marshal(cfg)
	os.WriteFile(cfgPath, rawCfg, 0600)
	broker := &Broker{ConfigPath: cfgPath}

	// Reject caller-supplied secret_value / target_nonce / expected_origin
	_, err := ExecuteFillSecret(context.Background(), broker, nil, nil, map[string]json.RawMessage{
		"tab_id":       marshalParam("t1"),
		"ref":          marshalParam("@e1"),
		"secret_ref":   marshalParam("acme/login"),
		"secret_value": marshalParam("bypass"),
	})
	if err == nil {
		t.Fatal("expected caller-supplied secret_value to be rejected")
	}

	var sawMethods []string
	var recorded []string
	var sentSecret string
	res, err := ExecuteFillSecret(
		context.Background(),
		broker,
		func(_ context.Context, method string, p map[string]json.RawMessage) (json.RawMessage, error) {
			sawMethods = append(sawMethods, method)
			switch method {
			case "input.inspect_secret_target":
				if jsonString(p["ref"]) == "@e99" {
					return json.RawMessage(`{"origin":"https://acme.example","input_type":"text","is_sensitive":false,"target_nonce":"nonce-plain"}`), nil
				}
				return json.RawMessage(`{"origin":"https://acme.example","input_type":"password","is_sensitive":true,"target_nonce":"nonce-12345"}`), nil
			case "input.fill_secret":
				if jsonString(p["target_nonce"]) != "nonce-12345" || jsonString(p["expected_origin"]) != "https://acme.example" {
					t.Fatalf("missing phase-1 bindings: %v", p)
				}
				sentSecret = jsonString(p["secret_value"])
				return json.RawMessage(`{"outcome":"filled","length":21,"field_type":"password"}`), nil
			}
			t.Fatalf("unexpected method %s", method)
			return nil, nil
		},
		func(s string) { recorded = append(recorded, s) },
		map[string]json.RawMessage{
			"session_id": marshalParam("s1"),
			"tab_id":     marshalParam("t1"),
			"ref":        marshalParam("@e1"),
			"secret_ref": marshalParam("acme/login"),
			"submit":     marshalParam(true),
		},
	)
	if err != nil {
		t.Fatalf("ExecuteFillSecret failed: %v", err)
	}
	if len(sawMethods) != 2 || sawMethods[0] != "input.inspect_secret_target" || sawMethods[1] != "input.fill_secret" {
		t.Fatalf("unexpected RPC sequence: %v", sawMethods)
	}
	if sentSecret != "ULTRA_PRIVATE_PW_888!" {
		t.Fatalf("sent secret = %q", sentSecret)
	}
	if len(recorded) != 1 || recorded[0] != "ULTRA_PRIVATE_PW_888!" {
		t.Fatalf("expected secret to be registered with scrubber, got %v", recorded)
	}
	if strings.Contains(string(res), "ULTRA_PRIVATE_PW_888!") {
		t.Fatalf("secret leaked in response: %s", res)
	}

	// Reject field="password" on non-sensitive text field BEFORE transmitting secret (#3)
	sentSecret = ""
	_, err = ExecuteFillSecret(
		context.Background(),
		broker,
		func(_ context.Context, method string, _ map[string]json.RawMessage) (json.RawMessage, error) {
			if method == "input.inspect_secret_target" {
				return json.RawMessage(`{"origin":"https://acme.example","input_type":"text","is_sensitive":false,"target_nonce":"nonce-plain"}`), nil
			}
			t.Fatalf("input.fill_secret must NOT be called for non-sensitive target on field=password")
			return nil, nil
		},
		nil,
		map[string]json.RawMessage{
			"session_id": marshalParam("s1"),
			"tab_id":     marshalParam("t1"),
			"ref":        marshalParam("@e99"),
			"secret_ref": marshalParam("acme/login"),
			"field":      marshalParam("password"),
		},
	)
	var se *Error
	if !errors.As(err, &se) || se.Code != "secret_target_invalid" {
		t.Fatalf("expected secret_target_invalid for non-sensitive field=password, got %v", err)
	}
}
