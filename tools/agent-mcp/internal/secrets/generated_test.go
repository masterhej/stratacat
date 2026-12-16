package secrets

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"unicode"
)

func TestGenerateStrongPasswordProperties(t *testing.T) {
	seen := make(map[string]bool)
	for i := 0; i < 20; i++ {
		pw, err := generateStrongPassword(0)
		if err != nil {
			t.Fatalf("generateStrongPassword failed: %v", err)
		}
		if len(pw) != defaultGeneratedPasswordLength {
			t.Fatalf("len = %d, want %d", len(pw), defaultGeneratedPasswordLength)
		}
		var hasUpper, hasLower, hasDigit, hasSym bool
		for _, r := range pw {
			switch {
			case unicode.IsUpper(r):
				hasUpper = true
			case unicode.IsLower(r):
				hasLower = true
			case unicode.IsDigit(r):
				hasDigit = true
			default:
				hasSym = true
			}
		}
		if !hasUpper || !hasLower || !hasDigit || !hasSym {
			t.Fatalf("password %q missing required character class", pw)
		}
		if seen[pw] {
			t.Fatalf("duplicate generated password %q", pw)
		}
		seen[pw] = true
	}
}

func TestBrokerResolveGeneratedPersistenceReuseRotateAndIsolation(t *testing.T) {
	dir := t.TempDir()
	vaultPath := filepath.Join(dir, "vault", "generated-secrets.json")

	b1 := &Broker{
		GeneratedVaultPath: vaultPath,
		brandContext:       []string{"bench"},
	}

	// First call creates a new strong password and persists it with mode 0600.
	pw1, meta1, err := b1.ResolveGenerated(InlineSecret{
		Source:   "generate",
		Name:     "signup-main",
		Username: "owner@example.com",
	}, "password", "http://127.0.0.1:8765")
	if err != nil {
		t.Fatalf("first ResolveGenerated failed: %v", err)
	}
	if !meta1.Created || meta1.Name != "signup-main" || meta1.Origin != "http://127.0.0.1:8765" || meta1.Brand != "bench" {
		t.Fatalf("unexpected meta1: %+v", meta1)
	}
	if runtime.GOOS != "windows" {
		info, err := os.Stat(vaultPath)
		if err != nil {
			t.Fatalf("stat vault: %v", err)
		}
		if info.Mode().Perm() != 0o600 {
			t.Fatalf("vault mode = %04o, want 0600", info.Mode().Perm())
		}
	}

	// Repeat call for Confirm password reuses the exact same password.
	pw2, meta2, err := b1.ResolveGenerated(InlineSecret{
		Source: "generate",
		Name:   "signup-main",
	}, "password", "http://127.0.0.1:8765/")
	if err != nil {
		t.Fatalf("second ResolveGenerated failed: %v", err)
	}
	if meta2.Created {
		t.Fatalf("expected Created=false on reuse, got %+v", meta2)
	}
	if pw2 != pw1 {
		t.Fatalf("expected reused password to match first password")
	}

	// Different origin gets a distinct password (origin isolation).
	pwOtherOrigin, metaOtherOrigin, err := b1.ResolveGenerated(InlineSecret{
		Source: "generate",
		Name:   "signup-main",
	}, "password", "https://other.example.com")
	if err != nil {
		t.Fatalf("other origin ResolveGenerated failed: %v", err)
	}
	if !metaOtherOrigin.Created || pwOtherOrigin == pw1 {
		t.Fatalf("expected distinct password for different origin")
	}

	// Different brand gets a distinct password (brand isolation).
	b2 := &Broker{
		GeneratedVaultPath: vaultPath,
		brandContext:       []string{"other-brand"},
	}
	pwOtherBrand, metaOtherBrand, err := b2.ResolveGenerated(InlineSecret{
		Source: "generate",
		Name:   "signup-main",
	}, "password", "http://127.0.0.1:8765")
	if err != nil {
		t.Fatalf("other brand ResolveGenerated failed: %v", err)
	}
	if !metaOtherBrand.Created || pwOtherBrand == pw1 {
		t.Fatalf("expected distinct password for different brand")
	}

	// Rotate replaces the password while keeping entry metadata.
	pwRotated, metaRot, err := b1.ResolveGenerated(InlineSecret{
		Source: "generate",
		Name:   "signup-main",
		Rotate: true,
		Length: 32,
	}, "password", "http://127.0.0.1:8765")
	if err != nil {
		t.Fatalf("rotate ResolveGenerated failed: %v", err)
	}
	if !metaRot.Created || len(pwRotated) != 32 || pwRotated == pw1 {
		t.Fatalf("expected rotated 32-char password, got len=%d created=%v", len(pwRotated), metaRot.Created)
	}

	// ListGenerated never exposes password values.
	listed, err := ListGenerated(vaultPath, "", "")
	if err != nil {
		t.Fatalf("ListGenerated failed: %v", err)
	}
	if len(listed) != 3 {
		t.Fatalf("listed len = %d, want 3", len(listed))
	}
	for _, entry := range listed {
		if entry.Password != "" {
			t.Fatalf("ListGenerated leaked password for %+v", entry)
		}
	}

	// GetGenerated requires disambiguation when multiple entries share a name, and returns exact password when scoped.
	if _, err := GetGenerated(vaultPath, "signup-main", "", ""); err == nil {
		t.Fatal("expected ambiguous GetGenerated to fail without brand/origin filter")
	}
	got, err := GetGenerated(vaultPath, "signup-main", "bench", "http://127.0.0.1:8765")
	if err != nil {
		t.Fatalf("scoped GetGenerated failed: %v", err)
	}
	if got.Password != pwRotated || got.Username != "owner@example.com" {
		t.Fatalf("GetGenerated mismatch: got=%+v", got)
	}
}

func TestBrokerResolveGeneratedValidationAndSecurity(t *testing.T) {
	dir := t.TempDir()
	vaultPath := filepath.Join(dir, "generated-secrets.json")
	b := &Broker{GeneratedVaultPath: vaultPath, brandContext: []string{"bench"}}

	// Non-password field rejected.
	if _, _, err := b.ResolveGenerated(InlineSecret{Source: "generate", Name: "x"}, "username", "https://example.com"); err == nil {
		t.Fatal("expected non-password field to fail")
	}

	// Inline origins mismatch rejected.
	if _, _, err := b.ResolveGenerated(InlineSecret{
		Source:  "generate",
		Name:    "x",
		Origins: []string{"https://allowed.example.com"},
	}, "password", "https://evil.example.com"); err == nil {
		t.Fatal("expected origin mismatch to fail")
	}

	// Length out of bounds rejected.
	if _, _, err := b.ResolveGenerated(InlineSecret{Source: "generate", Name: "x", Length: 8}, "password", "https://example.com"); err == nil {
		t.Fatal("expected short length to fail")
	}

	if runtime.GOOS != "windows" {
		// Insecure permissions rejected.
		if err := os.WriteFile(vaultPath, []byte(`{"version":1,"entries":{}}`), 0o644); err != nil {
			t.Fatal(err)
		}
		if _, _, err := b.ResolveGenerated(InlineSecret{Source: "generate", Name: "x"}, "password", "https://example.com"); err == nil {
			t.Fatal("expected mode 0644 vault to be rejected")
		}
		_ = os.Remove(vaultPath)

		// Symlink vault rejected.
		target := filepath.Join(dir, "real.json")
		if err := os.WriteFile(target, []byte(`{"version":1,"entries":{}}`), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(target, vaultPath); err != nil {
			t.Fatal(err)
		}
		if _, _, err := b.ResolveGenerated(InlineSecret{Source: "generate", Name: "x"}, "password", "https://example.com"); err == nil {
			t.Fatal("expected symlink vault to be rejected")
		}
	}
}

func TestResolveGeneratedVaultPathPrecedenceAndConnectedValidation(t *testing.T) {
	dir := t.TempDir()
	profileDir := filepath.Join(dir, "profile")
	explicitPath := filepath.Join(dir, "explicit.json")
	envPath := filepath.Join(dir, "env.json")
	stateHome := filepath.Join(dir, "state")
	t.Setenv("XDG_STATE_HOME", stateHome)

	t.Setenv("STRATACAT_GENERATED_SECRETS_FILE", envPath)
	got, err := ResolveGeneratedVaultPath(explicitPath, profileDir, true)
	if err != nil || got != explicitPath {
		t.Fatalf("explicit vault resolution = %q, %v; want %q", got, err, explicitPath)
	}
	got, err = ResolveGeneratedVaultPath("", profileDir, true)
	if err != nil || got != envPath {
		t.Fatalf("env vault resolution = %q, %v; want %q", got, err, envPath)
	}

	t.Setenv("STRATACAT_GENERATED_SECRETS_FILE", "")
	wantProfileVault := filepath.Join(profileDir, ProfileGeneratedVaultFilename)
	got, err = ResolveGeneratedVaultPath("", profileDir, true)
	if err != nil || got != wantProfileVault {
		t.Fatalf("profile vault resolution = %q, %v; want %q", got, err, wantProfileVault)
	}
	if _, err := ResolveGeneratedVaultPath("", "", true); err == nil {
		t.Fatal("connected instance without a profile directory must fail closed")
	}
	if _, err := ResolveGeneratedVaultPath("", filepath.Join("relative", "profile"), true); err == nil {
		t.Fatal("connected instance with a relative profile directory must fail closed")
	}

	wantOffline := filepath.Join(stateHome, "stratacat", "agent", "generated-secrets.json")
	got, err = ResolveGeneratedVaultPath("", "", false)
	if err != nil || got != wantOffline {
		t.Fatalf("offline vault resolution = %q, %v; want %q", got, err, wantOffline)
	}
}

func TestDefaultBrokerConnectedGenerateUsesProfileVaultNotGlobalState(t *testing.T) {
	dir := t.TempDir()
	stateHome := filepath.Join(dir, "state")
	profileDir := filepath.Join(dir, "instance-profile")
	t.Setenv("XDG_STATE_HOME", stateHome)
	t.Setenv("STRATACAT_GENERATED_SECRETS_FILE", "")

	broker := DefaultBroker().WithProfileDir(profileDir, true)
	if broker.GeneratedVaultPath != "" {
		t.Fatalf("DefaultBroker masked profile vault precedence with %q", broker.GeneratedVaultPath)
	}
	pw, meta, err := broker.ResolveGenerated(InlineSecret{
		Source: "generate",
		Name:   "connected-signup",
	}, "password", "https://connected.example")
	if err != nil {
		t.Fatalf("connected ResolveGenerated failed: %v", err)
	}
	if pw == "" || !meta.Created {
		t.Fatalf("expected a newly generated non-empty password, meta=%+v", meta)
	}
	wantVault := filepath.Join(profileDir, ProfileGeneratedVaultFilename)
	if meta.VaultPath != wantVault {
		t.Fatalf("VaultPath = %q, want %q", meta.VaultPath, wantVault)
	}
	info, err := os.Stat(wantVault)
	if err != nil {
		t.Fatalf("profile vault was not written: %v", err)
	}
	if runtime.GOOS != "windows" && info.Mode().Perm() != 0o600 {
		t.Fatalf("profile vault mode = %04o, want 0600", info.Mode().Perm())
	}
	globalVault := filepath.Join(stateHome, "stratacat", "agent", "generated-secrets.json")
	if _, err := os.Lstat(globalVault); !os.IsNotExist(err) {
		t.Fatalf("connected generate touched global vault %s (err=%v)", globalVault, err)
	}
}

func TestConnectedGenerateMissingProfileFailsClosedWhileEnvSourceWorks(t *testing.T) {
	dir := t.TempDir()
	stateHome := filepath.Join(dir, "state")
	t.Setenv("XDG_STATE_HOME", stateHome)
	t.Setenv("STRATACAT_GENERATED_SECRETS_FILE", "")
	t.Setenv("TEST_N4_ENV_SECRET", "env-secret-value")
	t.Setenv("STRATACAT_SECRET_ENV_ALLOW", "TEST_N4_ENV_SECRET")

	broker := DefaultBroker().WithProfileDir("", true)
	if _, _, err := broker.ResolveGenerated(InlineSecret{
		Source: "generate",
		Name:   "missing-profile",
	}, "password", "https://connected.example"); err == nil {
		t.Fatal("generate source must fail closed when a connected instance has no profile directory")
	}
	globalVault := filepath.Join(stateHome, "stratacat", "agent", "generated-secrets.json")
	if _, err := os.Lstat(globalVault); !os.IsNotExist(err) {
		t.Fatalf("missing-profile generate touched global vault %s (err=%v)", globalVault, err)
	}

	value, err := broker.ResolveInline(context.Background(), InlineSecret{
		Source:  "env",
		Name:    "TEST_N4_ENV_SECRET",
		Origins: []string{"https://connected.example"},
	}, "password", "https://connected.example")
	if err != nil || value != "env-secret-value" {
		t.Fatalf("env source resolution = %q, %v; want env-secret-value", value, err)
	}
}

func TestExecuteFillSecretGenerateMultiRefsAndCrossOriginReject(t *testing.T) {
	dir := t.TempDir()
	vaultPath := filepath.Join(dir, "generated-secrets.json")
	b := &Broker{GeneratedVaultPath: vaultPath, brandContext: []string{"bench"}}

	var recorded []string
	var filledValues []string
	var filledRefs []string

	call := func(_ context.Context, method string, params map[string]json.RawMessage) (json.RawMessage, error) {
		var ref string
		_ = json.Unmarshal(params["ref"], &ref)
		switch method {
		case "input.inspect_secret_target":
			origin := "http://127.0.0.1:8765"
			if ref == "@e_evil" {
				origin = "https://evil.example.com"
			}
			return json.Marshal(map[string]any{
				"origin":       origin,
				"target_nonce": "nonce-" + ref,
				"input_type":   "password",
				"sensitive":    true,
			})
		case "input.fill_secret":
			var val string
			_ = json.Unmarshal(params["secret_value"], &val)
			filledRefs = append(filledRefs, ref)
			filledValues = append(filledValues, val)
			return json.Marshal(map[string]any{"outcome": "filled", "length": len(val)})
		default:
			t.Fatalf("unexpected method %s", method)
			return nil, nil
		}
	}

	args := map[string]json.RawMessage{
		"tab_id": json.RawMessage(`"t-1"`),
		"refs":   json.RawMessage(`["@e1","@e2"]`),
		"secret": json.RawMessage(`{"source":"generate","name":"multi-signup"}`),
	}
	raw, err := ExecuteFillSecret(context.Background(), b, call, func(s string) {
		recorded = append(recorded, s)
	}, args)
	if err != nil {
		t.Fatalf("ExecuteFillSecret multi-refs failed: %v", err)
	}
	if len(filledRefs) != 2 || filledRefs[0] != "@e1" || filledRefs[1] != "@e2" {
		t.Fatalf("filledRefs = %v, want [@e1 @e2]", filledRefs)
	}
	if filledValues[0] == "" || filledValues[0] != filledValues[1] {
		t.Fatalf("expected both refs to receive the exact same non-empty generated password")
	}
	if len(recorded) == 0 || recorded[0] != filledValues[0] {
		t.Fatalf("expected scrubber to record generated password")
	}
	if strings.Contains(string(raw), filledValues[0]) {
		t.Fatalf("ExecuteFillSecret response leaked generated password: %s", raw)
	}
	var resp map[string]any
	if err := json.Unmarshal(raw, &resp); err != nil {
		t.Fatal(err)
	}
	if resp["outcome"] != "filled" || resp["generated"] != true || resp["created"] != true || resp["filled"] != float64(2) {
		t.Fatalf("unexpected response metadata: %#v", resp)
	}

	// Cross-origin second ref must fail closed with secret_origin_mismatch.
	badArgs := map[string]json.RawMessage{
		"tab_id": json.RawMessage(`"t-1"`),
		"refs":   json.RawMessage(`["@e1","@e_evil"]`),
		"secret": json.RawMessage(`{"source":"generate","name":"multi-signup"}`),
	}
	if _, err := ExecuteFillSecret(context.Background(), b, call, nil, badArgs); err == nil {
		t.Fatal("expected cross-origin multi-refs fill_secret to fail")
	}
}
