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

func requireSecretErrorCode(t *testing.T, err error, want string) {
	t.Helper()
	var se *Error
	if !errors.As(err, &se) || se.Code != want {
		t.Fatalf("error = %v, want secrets error code %q", err, want)
	}
}

func TestMatchOriginGeneratedPublicSuffixes(t *testing.T) {
	for _, suffix := range []string{
		"s3.amazonaws.com",
		"storage.googleapis.com",
		"r2.dev",
		"github.io",
		"co.uk",
		"workers.dev",
	} {
		if MatchOrigin("https://evil."+suffix, []string{"https://*." + suffix}) {
			t.Fatalf("wildcard over generated public suffix %s must be rejected", suffix)
		}
	}
	if !MatchOrigin("https://tenant.foo.s3.amazonaws.com", []string{"https://*.foo.s3.amazonaws.com"}) {
		t.Fatal("wildcard beneath a registrable label under s3.amazonaws.com should remain allowed")
	}
	if MatchOrigin("https://example.com/login", []string{"https://example.com/login"}) {
		t.Fatal("exact origin patterns containing non-root paths must be rejected")
	}
	if MatchOrigin("https://biz.example.com", []string{"https://*.example.com/login"}) {
		t.Fatal("wildcard origin patterns containing non-root paths must be rejected")
	}
}

func FuzzMatchOrigin(f *testing.F) {
	seeds := [][2]string{
		{"https://biz.yelp.com", "https://*.yelp.com"},
		{"https://yelp.com", "https://*.yelp.com"},
		{"https://evil.s3.amazonaws.com", "https://*.s3.amazonaws.com"},
		{"https://evil.storage.googleapis.com", "https://*.storage.googleapis.com"},
		{"https://evil.r2.dev", "https://*.r2.dev"},
		{"https://user:pass@biz.yelp.com", "https://*.yelp.com"},
		{"https://biz.yelp.com/login", "https://*.yelp.com"},
		{"https://biz.yelp.com:8443", "https://*.yelp.com:8443"},
		{"http://biz.yelp.com", "https://*.yelp.com"},
		{"https://b.com", "https://*.a.com@b.com"},
		{"https://example.com", "https://example.com/"},
		{"https://example.com", "https://example.com/login"},
	}
	for _, seed := range seeds {
		f.Add(seed[0], seed[1])
	}
	f.Fuzz(func(t *testing.T, target, pattern string) {
		_ = MatchOrigin(target, []string{pattern})
		_ = MatchOrigin(target, []string{pattern, "https://*.example.com"})
	})
}

func TestInlineSecretPolicies(t *testing.T) {
	ctx := context.Background()
	t.Setenv("INLINE_ALLOWED_SECRET", "INLINE_VALUE_123!")
	t.Setenv("INLINE_DENIED_SECRET", "DENIED_VALUE_456!")
	t.Setenv("STRATACAT_SECRET_ENV_ALLOW", "INLINE_ALLOWED_*,EXACTLY_THIS")
	broker := &Broker{}

	allowed := InlineSecret{
		Source:  "env",
		Name:    "INLINE_ALLOWED_SECRET",
		Origins: []string{"https://inline.example"},
	}
	val, err := broker.ResolveInline(ctx, allowed, "password", "https://inline.example")
	if err != nil || val != "INLINE_VALUE_123!" {
		t.Fatalf("inline env resolve = %q, %v", val, err)
	}

	denied := allowed
	denied.Name = "INLINE_DENIED_SECRET"
	_, err = broker.ResolveInline(ctx, denied, "password", "https://inline.example")
	requireSecretErrorCode(t, err, "secret_source_denied")

	missingOrigins := allowed
	missingOrigins.Origins = nil
	missingOrigins.Name = "INLINE_ENV_NEVER_READ"
	_, err = broker.ResolveInline(ctx, missingOrigins, "password", "https://inline.example")
	requireSecretErrorCode(t, err, "secret_origin_mismatch")
	_, err = broker.ResolveInline(ctx, allowed, "password", "https://evil.example")
	requireSecretErrorCode(t, err, "secret_origin_mismatch")

	secretDir := t.TempDir()
	filePath := filepath.Join(secretDir, "inline.json")
	if err := os.WriteFile(filePath, []byte(`{"password":"INLINE_FILE_SECRET_777!"}`), 0600); err != nil {
		t.Fatal(err)
	}
	fileBroker := &Broker{SecretDirs: []string{secretDir}}
	fileSecret := InlineSecret{Source: "file", Path: filePath, Origins: []string{"https://inline.example"}}
	val, err = fileBroker.ResolveInline(ctx, fileSecret, "password", "https://inline.example")
	if err != nil || val != "INLINE_FILE_SECRET_777!" {
		t.Fatalf("inline file resolve = %q, %v", val, err)
	}
	outside := filepath.Join(t.TempDir(), "outside.json")
	if err := os.WriteFile(outside, []byte(`{"password":"OUTSIDE"}`), 0600); err != nil {
		t.Fatal(err)
	}
	fileSecret.Path = outside
	_, err = fileBroker.ResolveInline(ctx, fileSecret, "password", "https://inline.example")
	requireSecretErrorCode(t, err, "secret_source_denied")

	t.Setenv("STRATACAT_SECRET_COMMAND_ALLOW", "")
	commandSecret := InlineSecret{
		Source:  "command",
		Argv:    []string{"definitely-not-allowed", "arg"},
		Origins: []string{"https://inline.example"},
	}
	_, err = broker.ResolveInline(ctx, commandSecret, "password", "https://inline.example")
	requireSecretErrorCode(t, err, "secret_command_disabled")

	if runtime.GOOS != "windows" {
		cmdDir := t.TempDir()
		mockCommand := filepath.Join(cmdDir, "mock-secret-command")
		if err := os.WriteFile(mockCommand, []byte("#!/bin/sh\nprintf 'INLINE_COMMAND_SECRET_123!\\n'\n"), 0700); err != nil {
			t.Fatal(err)
		}
		// Security regression (#2): bare basename allowlist MUST reject path-qualified argv[0]
		t.Setenv("STRATACAT_SECRET_COMMAND_ALLOW", filepath.Base(mockCommand))
		commandSecret.Argv = []string{mockCommand}
		_, err := broker.ResolveInline(ctx, commandSecret, "password", "https://inline.example")
		requireSecretErrorCode(t, err, "secret_source_denied")

		// Bare basename allowlist succeeds ONLY with bare basename argv[0] resolved via PATH
		t.Setenv("PATH", cmdDir+string(os.PathListSeparator)+os.Getenv("PATH"))
		commandSecret.Argv = []string{filepath.Base(mockCommand)}
		val, err := broker.ResolveInline(ctx, commandSecret, "password", "https://inline.example")
		if err != nil || val != "INLINE_COMMAND_SECRET_123!" {
			t.Fatalf("inline command bare basename via PATH = %q, %v", val, err)
		}

		// Canonical absolute path allowlist allows matching path-qualified argv[0]
		t.Setenv("STRATACAT_SECRET_COMMAND_ALLOW", mockCommand)
		commandSecret.Argv = []string{mockCommand}
		val, err = broker.ResolveInline(ctx, commandSecret, "password", "https://inline.example")
		if err != nil || val != "INLINE_COMMAND_SECRET_123!" {
			t.Fatalf("inline command absolute path = %q, %v", val, err)
		}

		// Symlink pointing to /bin/sh must be rejected even if named like an allowlisted basename
		evilLink := filepath.Join(t.TempDir(), filepath.Base(mockCommand))
		if err := os.Symlink("/bin/sh", evilLink); err == nil {
			commandSecret.Argv = []string{evilLink, "-c", "echo pwned"}
			_, err = broker.ResolveInline(ctx, commandSecret, "password", "https://inline.example")
			requireSecretErrorCode(t, err, "secret_source_denied")
		}
	}
}

func TestKeePassXCKeyfileEnvDefaultDBAndBrandScoping(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("mock keepassxc-cli uses a POSIX shebang")
	}
	tmp := t.TempDir()
	db := filepath.Join(tmp, "vault.kdbx")
	keyfile := filepath.Join(tmp, "vault.key")
	mockBin := filepath.Join(tmp, "mock-keepassxc-cli")
	argsFile := filepath.Join(tmp, "args")
	for path, data := range map[string]string{db: "mock-db", keyfile: "mock-key"} {
		if err := os.WriteFile(path, []byte(data), 0600); err != nil {
			t.Fatal(err)
		}
	}
	script := `#!/bin/sh
printf '%s\n' "$@" > "` + argsFile + `"
read master
if [ "$master" != "MASTER_PW" ]; then
  exit 1
fi
printf 'BRAND_SCOPED_SECRET_123!\n'
`
	if err := os.WriteFile(mockBin, []byte(script), 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("TEST_KP_KEYFILE", keyfile)
	t.Setenv("TEST_KP_MASTER", "MASTER_PW")
	t.Setenv("AWS_SECRET_ACCESS_KEY", "SUPER_SENSITIVE_AWS_KEY_DO_NOT_LEAK")

	broker := (&Broker{
		KeePassXCBin: mockBin,
		KeePassXCDB:  db,
		SecretDirs:   []string{tmp},
		EnvAllowlist: []string{"TEST_KP_*"},
	}).WithBrandContext("Acme Client")
	inline := InlineSecret{
		Source:      "keepassxc",
		Entry:       "Stratacat/acme-client/login",
		KeyfileEnv:  "TEST_KP_KEYFILE",
		PasswordEnv: "TEST_KP_MASTER",
		Origins:     []string{"https://login.acme.example"},
	}
	val, err := broker.ResolveInline(context.Background(), inline, "password", "https://login.acme.example")
	if err != nil || val != "BRAND_SCOPED_SECRET_123!" {
		t.Fatalf("brand-scoped keepassxc resolve = %q, %v", val, err)
	}
	argsRaw, err := os.ReadFile(argsFile)
	if err != nil {
		t.Fatal(err)
	}
	argsText := string(argsRaw)
	wantKeyfile := keyfile
	if resolved, err := filepath.EvalSymlinks(keyfile); err == nil {
		wantKeyfile = resolved
	}
	wantDB := db
	if resolved, err := filepath.EvalSymlinks(db); err == nil {
		wantDB = resolved
	}
	if !strings.Contains(argsText, "-k\n"+keyfile+"\n") && !strings.Contains(argsText, "-k\n"+wantKeyfile+"\n") {
		t.Fatalf("keyfile_env path was not passed with -k: %q", argsText)
	}
	if !strings.Contains(argsText, "--\n"+db+"\nStratacat/acme-client/login\n") && !strings.Contains(argsText, "--\n"+wantDB+"\nStratacat/acme-client/login\n") {
		t.Fatalf("default database/entry argv mismatch: %q", argsText)
	}

	inline.Entry = "Stratacat/other-brand/login"
	_, err = broker.ResolveInline(context.Background(), inline, "password", "https://login.acme.example")
	requireSecretErrorCode(t, err, "secret_source_denied")

	// Security regression (#1): inline keepassxc MUST enforce EnvAllowlist on keyfile_env & password_env
	// and MUST NEVER echo env values in errors!
	exfil := InlineSecret{
		Source:     "keepassxc",
		Entry:      "Stratacat/acme-client/login",
		KeyfileEnv: "AWS_SECRET_ACCESS_KEY",
		Origins:    []string{"https://login.acme.example"},
	}
	_, err = broker.ResolveInline(context.Background(), exfil, "password", "https://login.acme.example")
	requireSecretErrorCode(t, err, "secret_source_denied")
	if strings.Contains(err.Error(), "SUPER_SENSITIVE_AWS_KEY_DO_NOT_LEAK") {
		t.Fatalf("keyfile_env exfiltrated secret in error: %v", err)
	}

	pwExfil := InlineSecret{
		Source:      "keepassxc",
		Entry:       "Stratacat/acme-client/login",
		PasswordEnv: "AWS_SECRET_ACCESS_KEY",
		Origins:     []string{"https://login.acme.example"},
	}
	_, err = broker.ResolveInline(context.Background(), pwExfil, "password", "https://login.acme.example")
	requireSecretErrorCode(t, err, "secret_source_denied")

	// Even when keyfile_env IS allowlisted, missing path error must NOT echo the env value!
	t.Setenv("TEST_KP_BAD_KEYFILE", filepath.Join(tmp, "SECRET_TOKEN_IN_KEYFILE_ENV"))
	badKf := InlineSecret{
		Source:     "keepassxc",
		Entry:      "Stratacat/acme-client/login",
		KeyfileEnv: "TEST_KP_BAD_KEYFILE",
		Origins:    []string{"https://login.acme.example"},
	}
	_, err = broker.ResolveInline(context.Background(), badKf, "password", "https://login.acme.example")
	if err == nil || strings.Contains(err.Error(), "SECRET_TOKEN_IN_KEYFILE_ENV") {
		t.Fatalf("expected error without echoing keyfile_env value, got %v", err)
	}

	// Security regression (#1): inline keepassxc database/keyfile outside STRATACAT_SECRET_DIRS must be denied
	outsideDir := t.TempDir()
	outsideDB := filepath.Join(outsideDir, "outside.kdbx")
	_ = os.WriteFile(outsideDB, []byte("outside"), 0600)
	unconfinedDB := InlineSecret{
		Source:   "keepassxc",
		Database: outsideDB,
		Entry:    "Stratacat/acme-client/login",
		Origins:  []string{"https://login.acme.example"},
	}
	_, err = broker.ResolveInline(context.Background(), unconfinedDB, "password", "https://login.acme.example")
	requireSecretErrorCode(t, err, "secret_source_denied")

	// Security regression (#9): reject .., ., empty segments, and backslashes in KeePassXC entry paths
	for _, badEntry := range []string{
		"Stratacat/acme-client/../other-brand/login",
		"Stratacat/acme-client//login",
		"Stratacat/acme-client/./login",
		`Stratacat\acme-client\login`,
	} {
		bad := inline
		bad.Entry = badEntry
		_, err = broker.ResolveInline(context.Background(), bad, "password", "https://login.acme.example")
		requireSecretErrorCode(t, err, "secret_target_invalid")
	}
}

func TestResolveFilePreConfinementOracleIntermediateSymlinkAndBase32Plaintext(t *testing.T) {
	ctx := context.Background()
	secretDir := t.TempDir()
	outsideDir := t.TempDir()
	// Non-existent file, directory, and 0644 file outside STRATACAT_SECRET_DIRS must ALL
	// return uniform secret_source_denied (no filesystem existence/mode oracle!).
	outsidePublic := filepath.Join(outsideDir, "public.txt")
	_ = os.WriteFile(outsidePublic, []byte("x"), 0644)
	outsideMissing := filepath.Join(outsideDir, "does-not-exist.txt")

	broker := &Broker{SecretDirs: []string{secretDir}}
	for _, probe := range []string{outsideDir, outsidePublic, outsideMissing} {
		_, err := broker.ResolveInline(ctx, InlineSecret{
			Source:  "file",
			Path:    probe,
			Origins: []string{"https://probe.example"},
		}, "password", "https://probe.example")
		requireSecretErrorCode(t, err, "secret_source_denied")
		if strings.Contains(err.Error(), "0644") || strings.Contains(err.Error(), "not found") || strings.Contains(err.Error(), "regular file") {
			t.Fatalf("pre-confinement oracle leaked filesystem metadata for %s: %v", probe, err)
		}
	}

	// Intermediate symlink inside STRATACAT_SECRET_DIRS pointing outside MUST be rejected with symlink_rejected.
	if runtime.GOOS != "windows" {
		outsideSecret := filepath.Join(outsideDir, "real.txt")
		_ = os.WriteFile(outsideSecret, []byte("ESCAPED_SECRET"), 0600)
		symSubdir := filepath.Join(secretDir, "escape-dir")
		if err := os.Symlink(outsideDir, symSubdir); err != nil {
			t.Fatal(err)
		}
		_, err := broker.ResolveInline(ctx, InlineSecret{
			Source:  "file",
			Path:    filepath.Join(symSubdir, "real.txt"),
			Origins: []string{"https://probe.example"},
		}, "password", "https://probe.example")
		requireSecretErrorCode(t, err, "symlink_rejected")
	}

	// Padded Base32 TOTP seed and Base64 password containing '=' must NOT be misparsed as key=value (#9).
	totpSeed := "GEZDGNBVGY======"
	wantOTP, err := GenerateTOTP(totpSeed, time.Unix(59, 0), TOTPParams{})
	if err != nil {
		t.Fatal(err)
	}
	totpFile := filepath.Join(secretDir, "totp.txt")
	_ = os.WriteFile(totpFile, []byte(totpSeed+"\n"), 0600)
	b32Broker := &Broker{SecretDirs: []string{secretDir}, Now: func() time.Time { return time.Unix(59, 0) }}
	code, err := b32Broker.ResolveInline(ctx, InlineSecret{
		Source:  "file",
		Path:    totpFile,
		Origins: []string{"https://probe.example"},
	}, "totp", "https://probe.example")
	if err != nil || code != wantOTP {
		t.Fatalf("padded Base32 secret file TOTP = %q, %v; want %s", code, err, wantOTP)
	}
	b64File := filepath.Join(secretDir, "b64.txt")
	_ = os.WriteFile(b64File, []byte("YWJjZGVmZ2g=\n"), 0600)
	pw, err := b32Broker.ResolveInline(ctx, InlineSecret{
		Source:  "file",
		Path:    b64File,
		Origins: []string{"https://probe.example"},
	}, "password", "https://probe.example")
	if err != nil || pw != "YWJjZGVmZ2g=" {
		t.Fatalf("Base64 secret file password = %q, %v", pw, err)
	}
}

func TestExecuteFillSecretInlineEnv(t *testing.T) {
	const secretValue = "INLINE_FILL_SECRET_123!"
	t.Setenv("INLINE_FILL_ENV", secretValue)
	t.Setenv("STRATACAT_SECRET_ENV_ALLOW", "INLINE_FILL_*")
	inline := map[string]any{
		"source":  "env",
		"name":    "INLINE_FILL_ENV",
		"origins": []string{"https://inline.example"},
	}
	var sentSecret string
	var methods []string
	result, err := ExecuteFillSecret(
		context.Background(),
		&Broker{},
		func(_ context.Context, method string, params map[string]json.RawMessage) (json.RawMessage, error) {
			methods = append(methods, method)
			switch method {
			case "input.inspect_secret_target":
				return json.RawMessage(`{"origin":"https://inline.example","input_type":"password","is_sensitive":true,"target_nonce":"nonce-inline"}`), nil
			case "input.fill_secret":
				if jsonString(params["target_nonce"]) != "nonce-inline" || jsonString(params["expected_origin"]) != "https://inline.example" {
					t.Fatalf("missing nonce/origin binding: %v", params)
				}
				sentSecret = jsonString(params["secret_value"])
				return json.RawMessage(`{"outcome":"filled"}`), nil
			}
			t.Fatalf("unexpected RPC method %s", method)
			return nil, nil
		},
		nil,
		map[string]json.RawMessage{
			"tab_id": marshalParam("tab"),
			"ref":    marshalParam("@e1"),
			"secret": marshalParam(inline),
		},
	)
	if err != nil {
		t.Fatalf("ExecuteFillSecret inline env failed: %v", err)
	}
	if sentSecret != secretValue {
		t.Fatalf("browser received %q, want %q", sentSecret, secretValue)
	}
	if len(methods) != 2 || methods[0] != "input.inspect_secret_target" || methods[1] != "input.fill_secret" {
		t.Fatalf("RPC sequence = %v", methods)
	}
	if strings.Contains(string(result), secretValue) {
		t.Fatalf("secret leaked in fill result: %s", result)
	}
}

func TestExecuteFillHTTPAuthInlineInterceptionAndCancel(t *testing.T) {
	tmp := t.TempDir()
	authFile := filepath.Join(tmp, "auth.json")
	if err := os.WriteFile(authFile, []byte(`{"username":"http-user@example.test","password":"HTTP_AUTH_SECRET_123!"}`), 0600); err != nil {
		t.Fatal(err)
	}
	broker := &Broker{SecretDirs: []string{tmp}}
	inline := map[string]any{
		"source":  "file",
		"path":    authFile,
		"origins": []string{"https://auth.example"},
	}

	var methods []string
	var sentUser, sentPassword, sentOrigin string
	var recorded []string
	_, err := ExecuteFillHTTPAuth(
		context.Background(),
		broker,
		func(_ context.Context, method string, params map[string]json.RawMessage) (json.RawMessage, error) {
			methods = append(methods, method)
			switch method {
			case "session.status":
				return json.RawMessage(`{"blocked_prompts":[{"type":"http_auth","tab_id":"tab-auth","expected_origin":"https://auth.example"}]}`), nil
			case "input.fill_http_auth":
				sentUser = jsonString(params["username"])
				sentPassword = jsonString(params["password"])
				sentOrigin = jsonString(params["expected_origin"])
				return json.RawMessage(`{"ok":true,"outcome":"filled"}`), nil
			}
			t.Fatalf("unexpected RPC method %s", method)
			return nil, nil
		},
		func(secret string) { recorded = append(recorded, secret) },
		map[string]json.RawMessage{
			"tab_id": marshalParam("tab-auth"),
			"secret": marshalParam(inline),
		},
	)
	if err != nil {
		t.Fatalf("ExecuteFillHTTPAuth inline failed: %v", err)
	}
	if len(methods) != 2 || methods[0] != "session.status" || methods[1] != "input.fill_http_auth" {
		t.Fatalf("HTTP auth RPC sequence = %v", methods)
	}
	if sentUser != "http-user@example.test" || sentPassword != "HTTP_AUTH_SECRET_123!" || sentOrigin != "https://auth.example" {
		t.Fatalf("HTTP auth credentials/origin = (%q, %q, %q)", sentUser, sentPassword, sentOrigin)
	}
	if len(recorded) != 2 || recorded[0] != "http-user@example.test" || recorded[1] != "HTTP_AUTH_SECRET_123!" {
		t.Fatalf("recorded scrub secrets = %v", recorded)
	}

	// Direct credential injection is rejected rather than silently proxied.
	_, err = ExecuteFillHTTPAuth(context.Background(), broker, nil, nil, map[string]json.RawMessage{
		"tab_id":   marshalParam("tab-auth"),
		"secret":   marshalParam(inline),
		"username": marshalParam("direct-user"),
	})
	requireSecretErrorCode(t, err, "secret_target_invalid")

	// cancel:true MUST still reject forbidden credential fields and strip extra keys (#5).
	_, err = ExecuteFillHTTPAuth(context.Background(), broker, nil, nil, map[string]json.RawMessage{
		"tab_id":   marshalParam("tab-auth"),
		"cancel":   marshalParam(true),
		"password": marshalParam("bypass-pw"),
	})
	requireSecretErrorCode(t, err, "secret_target_invalid")

	// cancel:true passes ONLY session_id/session_token/tab_id/cancel straight through without resolving secrets.
	methods = nil
	_, err = ExecuteFillHTTPAuth(
		context.Background(),
		broker,
		func(_ context.Context, method string, params map[string]json.RawMessage) (json.RawMessage, error) {
			methods = append(methods, method)
			if method != "input.fill_http_auth" || !jsonBool(params["cancel"]) {
				t.Fatalf("cancel passthrough got %s with %v", method, params)
			}
			if len(params["username"]) != 0 || len(params["password"]) != 0 || len(params["secret"]) != 0 {
				t.Fatalf("cancel passthrough forwarded forbidden/extra params: %v", params)
			}
			return json.RawMessage(`{"ok":true,"outcome":"cancelled"}`), nil
		},
		nil,
		map[string]json.RawMessage{
			"tab_id": marshalParam("tab-auth"),
			"cancel": marshalParam(true),
			"secret": marshalParam(inline),
		},
	)
	if err != nil {
		t.Fatalf("cancel passthrough failed: %v", err)
	}
	if len(methods) != 1 || methods[0] != "input.fill_http_auth" {
		t.Fatalf("cancel RPC sequence = %v", methods)
	}
}
