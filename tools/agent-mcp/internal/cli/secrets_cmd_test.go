package cli

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"brandbrowser-agent/internal/browser"
	"brandbrowser-agent/internal/client"
	"brandbrowser-agent/internal/mcp"
	"brandbrowser-agent/internal/protocol"
	"brandbrowser-agent/internal/secrets"
	"brandbrowser-agent/internal/testserver"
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

func writeGeneratedSecretForTest(t *testing.T, vaultPath, name, origin string) string {
	t.Helper()
	broker := &secrets.Broker{GeneratedVaultPath: vaultPath}
	pw, _, err := broker.ResolveGenerated(secrets.InlineSecret{
		Source: "generate",
		Name:   name,
	}, "password", origin)
	if err != nil {
		t.Fatalf("seed generated secret %q in %s: %v", name, vaultPath, err)
	}
	return pw
}

func generatedListContains(entries []secrets.GeneratedEntry, name string) bool {
	for _, entry := range entries {
		if entry.Name == name {
			return true
		}
	}
	return false
}

func runSecretCommandForTest(t *testing.T, args ...string) (int, string, string) {
	t.Helper()
	var out, errOut bytes.Buffer
	code := Run(context.Background(), args, strings.NewReader(""), &out, &errOut)
	return code, out.String(), errOut.String()
}

func testserverDiscoverySidecar(t *testing.T, runtimeDir, hash, endpoint string) string {
	t.Helper()
	if runtime.GOOS != "windows" {
		return strings.TrimSuffix(endpoint, ".sock") + ".json"
	}
	matches, err := filepath.Glob(filepath.Join(runtimeDir, "bb", hash+"-*.json"))
	if err != nil || len(matches) != 1 {
		t.Fatalf("locate testserver discovery sidecar: matches=%v err=%v", matches, err)
	}
	return matches[0]
}

func stripTestserverProfileDiscovery(t *testing.T, runtimeDir, hash, endpoint string) {
	t.Helper()
	path := testserverDiscoverySidecar(t, runtimeDir, hash, endpoint)
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var record map[string]any
	if err := json.Unmarshal(raw, &record); err != nil {
		t.Fatal(err)
	}
	delete(record, "profile_path")
	delete(record, "profile_dir")
	encoded, err := json.Marshal(record)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, encoded, 0600); err != nil {
		t.Fatal(err)
	}
}

func assertVaultMode0600(t *testing.T, path string) {
	t.Helper()
	info, err := os.Stat(path)
	if err != nil {
		t.Fatalf("stat vault %s: %v", path, err)
	}
	if runtime.GOOS != "windows" && info.Mode().Perm() != 0o600 {
		t.Fatalf("vault %s mode = %04o, want 0600", path, info.Mode().Perm())
	}
}

func TestCLIFillSecretGenerateUsesProfileVaultAndEnvOverride(t *testing.T) {
	runtimeDir := testserver.Runtime(t)
	stateHome := t.TempDir()
	t.Setenv("XDG_STATE_HOME", stateHome)
	t.Setenv("STRATACAT_GENERATED_SECRETS_FILE", "")
	t.Setenv("STRATACAT_SESSION", "sess-generate")
	t.Setenv("STRATACAT_SESSION_TOKEN", "tok-generate")

	const hash = "33333333"
	const origin = "https://cli-generate.example"
	var mu sync.Mutex
	filled := make(map[string]string)
	socket := testserver.Start(t, runtimeDir, hash, "generate-profile", func(r testserver.Request) (any, *protocol.Error) {
		switch r.Method {
		case "auth":
			return map[string]bool{"ok": true}, nil
		case "input.inspect_secret_target":
			return map[string]any{"origin": origin, "input_type": "password", "is_sensitive": true, "target_nonce": "nonce-cli-generate"}, nil
		case "input.fill_secret":
			mu.Lock()
			filled[r.String("ref")] = r.String("secret_value")
			mu.Unlock()
			return map[string]any{"outcome": "filled"}, nil
		case "session.stop":
			return map[string]bool{"ok": true}, nil
		}
		return nil, &protocol.Error{Code: -32601, Message: "unexpected " + r.Method}
	})

	profileVault := filepath.Join(runtimeDir, "profiles", hash, secrets.ProfileGeneratedVaultFilename)
	globalVault := filepath.Join(stateHome, "stratacat", "agent", "generated-secrets.json")
	inlineSecret := `{"source":"generate","name":"cli-profile-signup"}`
	code, stdout, stderr := runSecretCommandForTest(t,
		"--socket", socket, "--json", "fill-secret", "t-ok", "@e1", "--secret", inlineSecret)
	if code != 0 {
		t.Fatalf("profile fill-secret exit=%d stdout=%s stderr=%s", code, stdout, stderr)
	}
	assertVaultMode0600(t, profileVault)
	if _, err := os.Lstat(globalVault); !os.IsNotExist(err) {
		t.Fatalf("CLI generated fill touched global vault %s (err=%v)", globalVault, err)
	}
	entry, err := secrets.GetGenerated(profileVault, "cli-profile-signup", "", origin)
	if err != nil {
		t.Fatalf("profile vault entry missing: %v", err)
	}
	mu.Lock()
	gotPassword := filled["@e1"]
	mu.Unlock()
	if gotPassword == "" || gotPassword != entry.Password {
		t.Fatalf("browser fill password does not match profile vault entry")
	}

	overrideVault := filepath.Join(t.TempDir(), "override-generated.json")
	t.Setenv("STRATACAT_GENERATED_SECRETS_FILE", overrideVault)
	inlineOverride := `{"source":"generate","name":"cli-env-override-signup"}`
	code, stdout, stderr = runSecretCommandForTest(t,
		"--socket", socket, "--json", "fill-secret", "t-ok", "@e2", "--secret", inlineOverride)
	if code != 0 {
		t.Fatalf("env override fill-secret exit=%d stdout=%s stderr=%s", code, stdout, stderr)
	}
	if _, err := secrets.GetGenerated(overrideVault, "cli-env-override-signup", "", origin); err != nil {
		t.Fatalf("env override vault entry missing: %v", err)
	}
	if _, err := secrets.GetGenerated(profileVault, "cli-env-override-signup", "", origin); err == nil {
		t.Fatal("env override secret was incorrectly written to the profile vault")
	}
}

func TestSecretListShowDiscoverConnectedProfileVaultAndOverrides(t *testing.T) {
	runtimeDir := testserver.Runtime(t)
	stateHome := t.TempDir()
	t.Setenv("XDG_STATE_HOME", stateHome)
	t.Setenv("STRATACAT_GENERATED_SECRETS_FILE", "")

	const hash = "55555555"
	socket := testserver.Start(t, runtimeDir, hash, "vault-discovery", func(r testserver.Request) (any, *protocol.Error) {
		if r.Method == "auth" {
			return map[string]bool{"ok": true}, nil
		}
		return nil, &protocol.Error{Code: -32601, Message: "unexpected " + r.Method}
	})
	profileVault := filepath.Join(runtimeDir, "profiles", hash, secrets.ProfileGeneratedVaultFilename)
	overrideVault := filepath.Join(t.TempDir(), "override-generated.json")
	globalVault := filepath.Join(stateHome, "stratacat", "agent", "generated-secrets.json")
	profilePassword := writeGeneratedSecretForTest(t, profileVault, "connected-entry", "https://connected.example")
	writeGeneratedSecretForTest(t, overrideVault, "override-entry", "https://override.example")
	writeGeneratedSecretForTest(t, globalVault, "offline-entry", "https://offline.example")

	code, stdout, stderr := runSecretCommandForTest(t, "secret", "list", "--json", "--socket", socket)
	if code != 0 {
		t.Fatalf("connected secret list exit=%d stdout=%s stderr=%s", code, stdout, stderr)
	}
	var listed struct {
		VaultPath string                   `json:"vault_path"`
		Entries   []secrets.GeneratedEntry `json:"entries"`
	}
	if err := json.Unmarshal([]byte(stdout), &listed); err != nil {
		t.Fatalf("unmarshal connected secret list: %v (%s)", err, stdout)
	}
	if listed.VaultPath != profileVault {
		t.Fatalf("secret list vault_path = %q, want %q", listed.VaultPath, profileVault)
	}
	if !generatedListContains(listed.Entries, "connected-entry") || generatedListContains(listed.Entries, "offline-entry") {
		t.Fatalf("connected secret list used wrong vault entries: %+v", listed.Entries)
	}
	if strings.Contains(stdout, profilePassword) {
		t.Fatal("connected secret list leaked a password")
	}

	code, stdout, stderr = runSecretCommandForTest(t, "secret", "show", "connected-entry", "--json", "--socket", socket)
	if code != 0 {
		t.Fatalf("connected secret show exit=%d stdout=%s stderr=%s", code, stdout, stderr)
	}
	var shown secrets.GeneratedEntry
	if err := json.Unmarshal([]byte(stdout), &shown); err != nil {
		t.Fatalf("unmarshal connected secret show: %v (%s)", err, stdout)
	}
	if shown.Password != profilePassword {
		t.Fatal("connected secret show returned the wrong password")
	}

	socketDir := filepath.Join(runtimeDir, "bb")
	code, stdout, stderr = runSecretCommandForTest(t, "secret", "list", "--json", "--socket-dir", socketDir)
	if code != 0 || !strings.Contains(stdout, "connected-entry") || strings.Contains(stdout, "offline-entry") {
		t.Fatalf("--socket-dir secret list used wrong vault: exit=%d stdout=%s stderr=%s", code, stdout, stderr)
	}

	code, stdout, stderr = runSecretCommandForTest(t, "secret", "list", "--json", "--socket", socket, "--vault", overrideVault)
	if code != 0 {
		t.Fatalf("--vault secret list exit=%d stdout=%s stderr=%s", code, stdout, stderr)
	}
	if !strings.Contains(stdout, "override-entry") || strings.Contains(stdout, "connected-entry") {
		t.Fatalf("--vault did not override connected discovery: %s", stdout)
	}

	t.Setenv("STRATACAT_GENERATED_SECRETS_FILE", overrideVault)
	code, stdout, stderr = runSecretCommandForTest(t, "secret", "list", "--json", "--socket", socket)
	if code != 0 {
		t.Fatalf("env override secret list exit=%d stdout=%s stderr=%s", code, stdout, stderr)
	}
	if !strings.Contains(stdout, "override-entry") || strings.Contains(stdout, "connected-entry") {
		t.Fatalf("STRATACAT_GENERATED_SECRETS_FILE did not override connected discovery: %s", stdout)
	}
	code, stdout, stderr = runSecretCommandForTest(t, "secret", "list", "--json", "--socket", socket, "--vault", profileVault)
	if code != 0 || !strings.Contains(stdout, "connected-entry") || strings.Contains(stdout, "override-entry") {
		t.Fatalf("--vault must beat STRATACAT_GENERATED_SECRETS_FILE: exit=%d stdout=%s stderr=%s", code, stdout, stderr)
	}

	t.Setenv("STRATACAT_GENERATED_SECRETS_FILE", "")
	missingSocket := filepath.Join(runtimeDir, "bb", "missing.sock")
	code, stdout, stderr = runSecretCommandForTest(t, "secret", "list", "--json", "--socket", missingSocket)
	if code == 0 {
		t.Fatalf("invalid explicit socket unexpectedly succeeded: %s", stdout)
	}
	if !strings.Contains(stderr, "missing.sock") {
		t.Fatalf("invalid explicit socket error does not identify the target: %s", stderr)
	}
}

func TestSecretListFallsBackToGlobalVaultWhenOffline(t *testing.T) {
	testserver.Runtime(t)
	stateHome := t.TempDir()
	t.Setenv("XDG_STATE_HOME", stateHome)
	t.Setenv("STRATACAT_GENERATED_SECRETS_FILE", "")
	globalVault := filepath.Join(stateHome, "stratacat", "agent", "generated-secrets.json")
	writeGeneratedSecretForTest(t, globalVault, "offline-only-entry", "https://offline.example")

	code, stdout, stderr := runSecretCommandForTest(t, "secret", "list", "--json")
	if code != 0 {
		t.Fatalf("offline secret list exit=%d stdout=%s stderr=%s", code, stdout, stderr)
	}
	var listed struct {
		VaultPath string                   `json:"vault_path"`
		Entries   []secrets.GeneratedEntry `json:"entries"`
	}
	if err := json.Unmarshal([]byte(stdout), &listed); err != nil {
		t.Fatalf("unmarshal offline secret list: %v (%s)", err, stdout)
	}
	if listed.VaultPath != globalVault || !generatedListContains(listed.Entries, "offline-only-entry") {
		t.Fatalf("offline fallback used wrong vault: %+v", listed)
	}
}

func callMCPToolForVaultTest(t *testing.T, enc *json.Encoder, dec *json.Decoder, id string, args map[string]any) json.RawMessage {
	t.Helper()
	if err := enc.Encode(map[string]any{
		"jsonrpc": "2.0",
		"id":      id,
		"method":  "tools/call",
		"params": map[string]any{
			"name":      "fill_secret",
			"arguments": args,
		},
	}); err != nil {
		t.Fatalf("encode MCP fill_secret call: %v", err)
	}
	var reply struct {
		Result json.RawMessage `json:"result"`
		Error  *protocol.Error `json:"error"`
	}
	if err := dec.Decode(&reply); err != nil {
		t.Fatalf("decode MCP fill_secret reply: %v", err)
	}
	if reply.Error != nil {
		t.Fatalf("MCP fill_secret returned RPC error: %+v", reply.Error)
	}
	var toolResult struct {
		IsError bool `json:"isError"`
	}
	if err := json.Unmarshal(reply.Result, &toolResult); err != nil {
		t.Fatalf("unmarshal MCP tool result envelope: %v (%s)", err, reply.Result)
	}
	if toolResult.IsError {
		t.Fatalf("MCP fill_secret returned tool error: %s", reply.Result)
	}
	return reply.Result
}

func TestMCPFillSecretGenerateUsesProfileVaultAndEnvOverride(t *testing.T) {
	runtimeDir := testserver.Runtime(t)
	stateHome := t.TempDir()
	t.Setenv("XDG_STATE_HOME", stateHome)
	t.Setenv("STRATACAT_GENERATED_SECRETS_FILE", "")

	const hash = "44444444"
	const origin = "https://mcp-generate.example"
	var mu sync.Mutex
	filled := make(map[string]string)
	socket := testserver.Start(t, runtimeDir, hash, "mcp-generate-profile", func(r testserver.Request) (any, *protocol.Error) {
		switch r.Method {
		case "auth":
			return map[string]bool{"ok": true}, nil
		case "input.inspect_secret_target":
			return map[string]any{"origin": origin, "input_type": "password", "is_sensitive": true, "target_nonce": "nonce-mcp-generate"}, nil
		case "input.fill_secret":
			mu.Lock()
			filled[r.String("ref")] = r.String("secret_value")
			mu.Unlock()
			return map[string]any{"outcome": "filled"}, nil
		case "session.stop":
			return map[string]bool{"ok": true}, nil
		}
		return nil, &protocol.Error{Code: -32601, Message: "unexpected " + r.Method}
	})

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	serveIn, input := io.Pipe()
	output, serveOut := io.Pipe()
	done := make(chan error, 1)
	go func() {
		done <- mcp.Serve(ctx, serveIn, serveOut, mcp.Options{
			Target:  client.Target{Socket: socket},
			Session: browser.SessionHandle{ID: "sess-mcp-generate", Token: "tok-mcp-generate", BrandName: "VaultBrand"},
		})
		serveOut.Close()
	}()
	finished := false
	defer func() {
		if finished {
			return
		}
		_ = input.Close()
		cancel()
		select {
		case <-done:
		case <-time.After(2 * time.Second):
			t.Errorf("MCP server did not stop during test cleanup")
		}
	}()
	enc := json.NewEncoder(input)
	dec := json.NewDecoder(output)

	callMCPToolForVaultTest(t, enc, dec, "generate-profile", map[string]any{
		"tab_id": "t-ok",
		"ref":    "@e1",
		"secret": map[string]any{"source": "generate", "name": "mcp-profile-signup"},
	})

	profileVault := filepath.Join(runtimeDir, "profiles", hash, secrets.ProfileGeneratedVaultFilename)
	globalVault := filepath.Join(stateHome, "stratacat", "agent", "generated-secrets.json")
	assertVaultMode0600(t, profileVault)
	if _, err := os.Lstat(globalVault); !os.IsNotExist(err) {
		t.Fatalf("MCP generated fill touched global vault %s (err=%v)", globalVault, err)
	}
	entry, err := secrets.GetGenerated(profileVault, "mcp-profile-signup", "", origin)
	if err != nil {
		t.Fatalf("MCP profile vault entry missing: %v", err)
	}
	mu.Lock()
	gotPassword := filled["@e1"]
	mu.Unlock()
	if gotPassword == "" || gotPassword != entry.Password {
		t.Fatal("MCP browser fill password does not match profile vault entry")
	}

	overrideVault := filepath.Join(t.TempDir(), "mcp-override-generated.json")
	t.Setenv("STRATACAT_GENERATED_SECRETS_FILE", overrideVault)
	callMCPToolForVaultTest(t, enc, dec, "generate-override", map[string]any{
		"tab_id": "t-ok",
		"ref":    "@e2",
		"secret": map[string]any{"source": "generate", "name": "mcp-env-override-signup"},
	})
	if _, err := secrets.GetGenerated(overrideVault, "mcp-env-override-signup", "", origin); err != nil {
		t.Fatalf("MCP env override vault entry missing: %v", err)
	}
	if _, err := secrets.GetGenerated(profileVault, "mcp-env-override-signup", "", origin); err == nil {
		t.Fatal("MCP env override secret was incorrectly written to the profile vault")
	}

	if err := input.Close(); err != nil {
		t.Fatalf("close MCP input: %v", err)
	}
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("MCP Serve returned: %v", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("MCP server did not stop after input close")
	}
	finished = true
}

func TestCLIGenerateMissingProfileFailsClosedAndEnvSourceStillWorks(t *testing.T) {
	runtimeDir := testserver.Runtime(t)
	stateHome := t.TempDir()
	t.Setenv("XDG_STATE_HOME", stateHome)
	t.Setenv("STRATACAT_GENERATED_SECRETS_FILE", "")
	t.Setenv("STRATACAT_SESSION", "sess-missing-profile")
	t.Setenv("STRATACAT_SESSION_TOKEN", "tok-missing-profile")
	t.Setenv("TEST_N4_CLI_ENV_SECRET", "cli-env-secret")
	t.Setenv("STRATACAT_SECRET_ENV_ALLOW", "TEST_N4_CLI_ENV_SECRET")

	const hash = "66666666"
	const origin = "https://missing-profile.example"
	socket := testserver.Start(t, runtimeDir, hash, "missing-profile", func(r testserver.Request) (any, *protocol.Error) {
		switch r.Method {
		case "auth":
			return map[string]bool{"ok": true}, nil
		case "input.inspect_secret_target":
			return map[string]any{"origin": origin, "input_type": "password", "is_sensitive": true, "target_nonce": "nonce-missing-profile"}, nil
		case "input.fill_secret":
			return map[string]any{"outcome": "filled"}, nil
		}
		return nil, &protocol.Error{Code: -32601, Message: "unexpected " + r.Method}
	})
	stripTestserverProfileDiscovery(t, runtimeDir, hash, socket)

	globalVault := filepath.Join(stateHome, "stratacat", "agent", "generated-secrets.json")
	writeGeneratedSecretForTest(t, globalVault, "global-must-not-be-read", "https://offline.example")
	code, stdout, stderr := runSecretCommandForTest(t, "secret", "list", "--json", "--socket", socket)
	if code == 0 {
		t.Fatalf("secret list unexpectedly used a fallback vault without profile discovery: %s", stdout)
	}
	if strings.Contains(stdout, "global-must-not-be-read") {
		t.Fatalf("secret list silently read the global vault without profile discovery: %s", stdout)
	}

	inlineGenerate := `{"source":"generate","name":"missing-profile-generate"}`
	code, stdout, stderr = runSecretCommandForTest(t,
		"--socket", socket, "--json", "fill-secret", "t-ok", "@e1", "--secret", inlineGenerate)
	if code == 0 {
		t.Fatalf("generate fill unexpectedly succeeded without profile discovery: %s", stdout)
	}
	if !strings.Contains(stderr, "profile directory") {
		t.Fatalf("generate failure is not actionable about the missing profile directory: %s", stderr)
	}
	if _, err := os.Lstat(filepath.Join(stateHome, "stratacat", "agent", "generated-secrets.json")); err != nil {
		t.Fatalf("seeded global vault should remain readable on disk: %v", err)
	}
	entry, entryErr := secrets.GetGenerated(globalVault, "missing-profile-generate", "", origin)
	if entryErr == nil || entry != nil {
		t.Fatal("generate without profile discovery wrote to the global vault")
	}

	inlineEnv := `{"source":"env","name":"TEST_N4_CLI_ENV_SECRET","origins":["https://missing-profile.example"]}`
	code, stdout, stderr = runSecretCommandForTest(t,
		"--socket", socket, "--json", "fill-secret", "t-ok", "@e1", "--secret", inlineEnv)
	if code != 0 {
		t.Fatalf("env fill-secret should not depend on generated vault resolution: exit=%d stdout=%s stderr=%s", code, stdout, stderr)
	}
}
