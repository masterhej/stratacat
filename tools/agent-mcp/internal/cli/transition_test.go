package cli

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"brandbrowser-agent/internal/protocol"
	"brandbrowser-agent/internal/testserver"
)

func TestHelpNewCommandsDoesNotExposeTokens(t *testing.T) {
	const clientSecret = "SENTINEL_CLIENT_SECRET_XYZ"
	const sessionSecret = "SENTINEL_SESSION_SECRET_XYZ"
	t.Setenv("STRATACAT_SESSION_TOKEN", sessionSecret)
	cases := [][]string{
		{"help"},
		{"--help"},
		{"--client-token", clientSecret, "client-token", "create", "--help"},
		{"--token", sessionSecret, "--client-token", clientSecret, "brand", "onboard", "--help"},
		{"daemon", "--help"},
		{"client-token", "--help"},
		{"client-token", "create", "--help"},
		{"client-token", "list", "--help"},
		{"client-token", "revoke", "--help"},
		{"brand", "--help"},
		{"brand", "import-chrome", "--help"},
		{"brand", "check-sessions", "--help"},
		{"brand", "login-sprint", "--help"},
		{"brand", "onboard", "--help"},
	}
	for _, argv := range cases {
		var out, errOut bytes.Buffer
		code := Run(context.Background(), argv, strings.NewReader(""), &out, &errOut)
		if code != 0 || strings.TrimSpace(out.String()) == "" {
			t.Fatalf("argv=%v exit=%d stdout=%q stderr=%q", argv, code, out.String(), errOut.String())
		}
		if containsAny(out.String()+errOut.String(), sessionSecret, clientSecret) {
			t.Fatal("help disclosed a credential")
		}
		if argv[0] == "help" {
			for _, want := range []string{"daemon", "client-token", "import-chrome", "check-sessions", "login-sprint", "onboard", "--client-token"} {
				if !strings.Contains(out.String(), want) {
					t.Fatalf("top-level help missing %q:\n%s", want, out.String())
				}
			}
		}
		if argv[0] == "daemon" {
			for _, want := range []string{"stratacat", "profile-dir", "instance", "memory-profile", "require-client-tokens", "pid-file"} {
				if !strings.Contains(out.String(), want) {
					t.Fatalf("daemon --help missing %q:\n%s", want, out.String())
				}
			}
		}
	}
}

func TestClientTokenGlobalFlagAndScrubbing(t *testing.T) {
	runtimeDir := testserver.Runtime(t)
	t.Setenv("STRATACAT_CLIENT_TOKEN", "")
	t.Setenv("STRATACAT_CLIENT_TOKEN_FILE", "")
	t.Setenv("STRATACAT_SESSION", "")
	t.Setenv("STRATACAT_SESSION_TOKEN", "")

	const clientTok = "sc-client-secret-9988776655"
	var mu sync.Mutex
	var seenAuth []string

	socket := testserver.Start(t, runtimeDir, "clitok01", "clitokprof", func(r testserver.Request) (any, *protocol.Error) {
		mu.Lock()
		defer mu.Unlock()
		switch r.Method {
		case "auth":
			tok := r.String("token")
			seenAuth = append(seenAuth, tok)
			if tok != clientTok {
				return nil, &protocol.Error{Code: -32001, Message: "invalid client token " + tok}
			}
			return map[string]bool{"ok": true}, nil
		case "brands.list":
			return map[string]any{
				"brands": []map[string]any{
					{"name": "dealpanic", "echo": clientTok},
				},
			}, nil
		case "agent.info":
			return nil, &protocol.Error{
				Code:    -32000,
				Message: "failed for token " + clientTok,
				Data:    json.RawMessage(`{"agent_code":"internal_error","data":{"echo":"` + clientTok + `"}}`),
			}
		}
		return nil, &protocol.Error{Code: -32601, Message: "unexpected " + r.Method}
	})

	// 1. Global --client-token before subcommand authenticates and scrubs stdout.
	var out, errOut bytes.Buffer
	code := Run(context.Background(), []string{"--client-token", clientTok, "--socket", socket, "--json", "brands"}, strings.NewReader(""), &out, &errOut)
	if code != 0 {
		t.Fatalf("brands with global --client-token exit=%d stderr=%q", code, errOut.String())
	}
	if strings.Contains(out.String(), clientTok) || strings.Contains(errOut.String(), clientTok) {
		t.Fatalf("raw client token leaked: stdout=%q stderr=%q", out.String(), errOut.String())
	}
	if !strings.Contains(out.String(), "[redacted]") {
		t.Fatalf("expected scrubbed [redacted] in stdout: %q", out.String())
	}

	// 2. --client-token after subcommand scrubs RPC error message and data.
	out.Reset()
	errOut.Reset()
	code = Run(context.Background(), []string{"info", "--socket", socket, "--client-token", clientTok, "--json"}, strings.NewReader(""), &out, &errOut)
	if code == 0 {
		t.Fatal("expected info RPC failure")
	}
	if strings.Contains(errOut.String(), clientTok) || strings.Contains(out.String(), clientTok) {
		t.Fatalf("raw client token leaked on error: stdout=%q stderr=%q", out.String(), errOut.String())
	}
	if !strings.Contains(errOut.String(), "[redacted]") {
		t.Fatalf("expected scrubbed [redacted] in error stderr: %q", errOut.String())
	}

	// 3. Token resolved from STRATACAT_CLIENT_TOKEN_FILE is also scrubbed.
	tokFile := filepath.Join(t.TempDir(), "bot.token")
	if err := os.WriteFile(tokFile, []byte(clientTok+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("STRATACAT_CLIENT_TOKEN_FILE", tokFile)
	out.Reset()
	errOut.Reset()
	code = Run(context.Background(), []string{"--socket", socket, "--json", "info"}, strings.NewReader(""), &out, &errOut)
	if code == 0 {
		t.Fatal("expected info RPC failure with token file")
	}
	if strings.Contains(errOut.String(), clientTok) {
		t.Fatalf("client token from file leaked in stderr: %q", errOut.String())
	}

	mu.Lock()
	defer mu.Unlock()
	if len(seenAuth) != 3 {
		t.Fatalf("auth count = %d, want 3 (%v)", len(seenAuth), seenAuth)
	}
	for _, tok := range seenAuth {
		if tok != clientTok {
			t.Fatalf("server received auth token %q, want %q", tok, clientTok)
		}
	}
}

type daemonTestLog struct {
	bytes.Buffer
	cancelOn string
	cancel   context.CancelFunc
}

func (l *daemonTestLog) Write(p []byte) (int, error) {
	n, err := l.Buffer.Write(p)
	var record struct{ Event string }
	if json.Unmarshal(p, &record) == nil && record.Event == l.cancelOn {
		l.cancel()
	}
	return n, err
}

func assertDaemonEvents(t *testing.T, data string, want ...string) {
	t.Helper()
	events := map[string]bool{}
	for _, line := range strings.Split(strings.TrimSpace(data), "\n") {
		var record map[string]string
		if err := json.Unmarshal([]byte(line), &record); err != nil || record["event"] == "" || record["message"] == "" {
			t.Fatalf("invalid daemon JSON line %q: %v", line, err)
		}
		events[record["event"]] = true
	}
	for _, event := range want {
		if !events[event] {
			t.Fatalf("missing event %q in %s", event, data)
		}
	}
}

func TestDaemonJSONStartFailure(t *testing.T) {
	t.Setenv("NOTIFY_SOCKET", "")
	dir := t.TempDir()
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	log := daemonTestLog{cancelOn: "start_failed", cancel: cancel}
	const secret = "SENTINEL_CLIENT_SECRET_XYZ"
	code := Run(ctx, []string{"--client-token", secret, "daemon", "--json",
		"--stratacat", filepath.Join(dir, secret), "--profile-dir", dir}, nil, &bytes.Buffer{}, &log)
	if code != 0 || strings.Contains(log.String(), secret) {
		t.Fatalf("startup failure exit=%d, stderr=%q", code, log.String())
	}
	assertDaemonEvents(t, log.String(), "start_failed", "stopping")
}

func TestDaemonChildWriterSplitSecret(t *testing.T) {
	var out bytes.Buffer
	w := daemonChildWriter{dest: &out, log: &daemonLogger{tokens: []string{"split-secret"}}, event: "child_stdout"}
	for _, part := range []string{"first split-", "secret\nsecond split-", "secret"} {
		if n, err := w.Write([]byte(part)); err != nil || n != len(part) {
			t.Fatalf("write = %d, %v", n, err)
		}
	}
	w.finish()
	if out.String() != "first [redacted]\nsecond [redacted]\n" {
		t.Fatalf("unexpected child output: %q", out.String())
	}
}

func TestDaemonCLIConfigWiringAndBinaryResolution(t *testing.T) {
	// 1. resolveStratacatBinary precedence.
	t.Setenv("STRATACAT_BIN", "/custom/env/stratacat")
	if got := resolveStratacatBinary("/explicit/stratacat"); got != "/explicit/stratacat" {
		t.Fatalf("explicit binary = %q, want /explicit/stratacat", got)
	}
	if got := resolveStratacatBinary(""); got != "/custom/env/stratacat" {
		t.Fatalf("STRATACAT_BIN fallback = %q, want /custom/env/stratacat", got)
	}

	// 2. buildDaemonChildEnv exports both STRATACAT_INSTANCE and STRATACAT_INSTANCE_NAME.
	envMap := envSliceToMap(buildDaemonChildEnv(nil, daemonConfig{instanceName: "my-agentd", memoryProfile: "compact"}, true))
	if envMap["STRATACAT_INSTANCE"] != "my-agentd" || envMap["STRATACAT_INSTANCE_NAME"] != "my-agentd" {
		t.Fatalf("expected both STRATACAT_INSTANCE and STRATACAT_INSTANCE_NAME=my-agentd, got %v", envMap)
	}

	// 3. Invalid daemon flags return exit 2 with JSON error.
	var out, errOut bytes.Buffer
	code := Run(context.Background(), []string{"daemon", "--headless", "--headful", "--json"}, strings.NewReader(""), &out, &errOut)
	if code != 2 {
		t.Fatalf("daemon --headless --headful exit=%d, want 2; stderr=%q", code, errOut.String())
	}
	var errEnv struct {
		Error struct {
			Code string `json:"code"`
		} `json:"error"`
	}
	if err := json.Unmarshal(errOut.Bytes(), &errEnv); err != nil || errEnv.Error.Code != "invalid_params" {
		t.Fatalf("expected invalid_params JSON error, got %q (%v)", errOut.String(), err)
	}

	// 4. Full CLI wiring: stratacat-agent daemon ... -- --extra-flag foo.
	if runtime.GOOS == "windows" {
		return
	}
	t.Setenv("NOTIFY_SOCKET", "")
	runtimeDir := testserver.Runtime(t)
	readyFile := filepath.Join(t.TempDir(), "ready")
	socket := testserver.Start(t, runtimeDir, "daemcli1", "daemcliprof", func(r testserver.Request) (any, *protocol.Error) {
		if r.Method == "agent.health" {
			if _, err := os.Stat(readyFile); err != nil {
				return map[string]bool{"ok": false}, nil
			}
			return map[string]any{"ok": true, "browser_version": "128.4", "sessions": 0, "tabs": 0}, nil
		}
		return nil, &protocol.Error{Code: -32601, Message: "unexpected " + r.Method}
	})
	metaPath := strings.TrimSuffix(socket, ".sock") + ".json"
	rawMeta, err := os.ReadFile(metaPath)
	if err != nil {
		t.Fatal(err)
	}
	var doc map[string]any
	if err := json.Unmarshal(rawMeta, &doc); err != nil {
		t.Fatal(err)
	}
	doc["instance_name"] = "wired-inst"
	doc["require_client_tokens"] = true
	delete(doc, "auth_token")
	enc, _ := json.Marshal(doc)
	if err := os.WriteFile(metaPath, enc, 0o600); err != nil {
		t.Fatal(err)
	}

	tmp := t.TempDir()
	argsFile := filepath.Join(tmp, "args.txt")
	envFile := filepath.Join(tmp, "env.txt")
	const cliSecret = "SENTINEL_CLIENT_SECRET_XYZ"
	const sessionSecret = "SENTINEL_SESSION_SECRET_XYZ"
	t.Setenv("STRATACAT_SESSION_TOKEN", sessionSecret)
	fakeBin := filepath.Join(tmp, "fake-stratacat.sh")
	script := "#!/bin/sh\n" +
		"printf '%s\\n' \"$@\" > \"" + argsFile + "\"\n" +
		"printf 'INST=%s\\nINST_NAME=%s\\n' \"$STRATACAT_INSTANCE\" \"$STRATACAT_INSTANCE_NAME\" > \"" + envFile + "\"\n" +
		"echo '" + cliSecret + "'\n" +
		"printf '%s' \"$STRATACAT_SESSION_TOKEN\" >&2\n" +
		"echo ok > \"" + readyFile + "\"\n" +
		"while true; do sleep 1; done\n"
	if err := os.WriteFile(fakeBin, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	var dOut bytes.Buffer
	dErr := daemonTestLog{cancelOn: "healthy", cancel: cancel}
	exitCode := Run(ctx, []string{
		"--client-token", cliSecret, "daemon", "--json",
		"--stratacat", fakeBin,
		"--profile-dir", filepath.Join(tmp, "prof"),
		"--instance", "wired-inst",
		"--socket-dir", filepath.Join(tmp, "socks"),
		"--headless",
		"--management",
		"--require-client-tokens",
		"--health-interval", "40ms",
		"--probe-timeout", "1s",
		"--startup-timeout", "5s",
		"--",
		"--extra-flag", "extra-val",
	}, strings.NewReader(""), &dOut, &dErr)
	if exitCode != 0 || containsAny(dOut.String()+dErr.String(), cliSecret, sessionSecret) {
		t.Fatalf("daemon CLI exit=%d stdout=%q stderr=%q", exitCode, dOut.String(), dErr.String())
	}
	assertDaemonEvents(t, dErr.String(), "healthy", "child_stderr", "stopping")
	assertDaemonEvents(t, dOut.String(), "child_stdout")
	if !strings.Contains(dOut.String(), "[redacted]") || !strings.Contains(dErr.String(), "[redacted]") {
		t.Fatal("missing scrubbed child output")
	}

	gotArgs, err := os.ReadFile(argsFile)
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"--agent-instance", "wired-inst", "--headless", "--agent-management", "--agent-require-client-tokens", "--extra-flag", "extra-val"} {
		if !strings.Contains(string(gotArgs), want) {
			t.Fatalf("daemon child args missing %q:\n%s", want, string(gotArgs))
		}
	}
	gotEnv, err := os.ReadFile(envFile)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(gotEnv), "INST=wired-inst") || !strings.Contains(string(gotEnv), "INST_NAME=wired-inst") {
		t.Fatalf("daemon child env missing instance vars:\n%s", string(gotEnv))
	}
}

func TestClientTokenCreateListRevokeAndRedaction(t *testing.T) {
	runtimeDir := testserver.Runtime(t)
	const mgmtTok = "mgmt-secret-token-abc123"
	const issuedTok = "sc_tok_issued_secret_987654"
	t.Setenv("STRATACAT_MANAGEMENT_TOKEN", mgmtTok)
	t.Setenv("STRATACAT_MANAGEMENT_TOKEN_FILE", "")
	t.Setenv("STRATACAT_CLIENT_TOKEN", "")
	t.Setenv("STRATACAT_CLIENT_TOKEN_FILE", "")

	var mu sync.Mutex
	var revokedClient string
	var createdParams map[string]any

	socket := testserver.Start(t, runtimeDir, "ctok0001", "ctokprof", func(r testserver.Request) (any, *protocol.Error) {
		mu.Lock()
		defer mu.Unlock()
		switch r.Method {
		case "auth":
			if r.String("token") != mgmtTok {
				return nil, &protocol.Error{Code: -32001, Message: "bad management token"}
			}
			return map[string]bool{"ok": true}, nil
		case "client.token.create":
			createdParams = map[string]any{
				"client": r.String("client"),
			}
			var brands, scopes []string
			_ = json.Unmarshal(r.Params["brands"], &brands)
			_ = json.Unmarshal(r.Params["scopes"], &scopes)
			createdParams["brands"] = brands
			createdParams["scopes"] = scopes
			return map[string]any{
				"ok":         true,
				"client":     r.String("client"),
				"token":      issuedTok,
				"brands":     brands,
				"scopes":     scopes,
				"token_file": "/var/lib/stratacat/tokens/dealpanic.token",
				"mgmt_echo":  mgmtTok,
			}, nil
		case "client.token.list":
			return map[string]any{
				"tokens": []map[string]any{
					{
						"client":     "dealpanic",
						"brands":     []string{"dealpanic"},
						"scopes":     []string{"session"},
						"token_file": "/var/lib/stratacat/tokens/dealpanic.token",
					},
				},
			}, nil
		case "client.token.revoke":
			revokedClient = r.String("client")
			return map[string]any{"ok": true, "client": revokedClient, "revoked": true}, nil
		}
		return nil, &protocol.Error{Code: -32601, Message: "unexpected " + r.Method}
	})

	// 1. create without --show-token writes 0600 file and redacts token in stdout while keeping metadata.
	tokOut := filepath.Join(t.TempDir(), "dealpanic.token")
	var out, errOut bytes.Buffer
	code := Run(context.Background(), []string{
		"--socket", socket, "--json",
		"client-token", "create", "dealpanic",
		"--brands", "dealpanic,acme",
		"--brands", "beta",
		"--token-out", tokOut,
	}, strings.NewReader(""), &out, &errOut)
	if code != 0 {
		t.Fatalf("client-token create exit=%d stderr=%q", code, errOut.String())
	}
	if strings.Contains(out.String(), issuedTok) || strings.Contains(out.String(), mgmtTok) {
		t.Fatalf("client-token create leaked secret in stdout: %q", out.String())
	}
	var createDoc map[string]any
	if err := json.Unmarshal(out.Bytes(), &createDoc); err != nil {
		t.Fatalf("invalid create JSON: %v (%q)", err, out.String())
	}
	if createDoc["token"] != "[redacted]" {
		t.Fatalf("expected token=[redacted], got %v", createDoc["token"])
	}
	if createDoc["client"] != "dealpanic" ||
		createDoc["token_file"] != "/var/lib/stratacat/tokens/dealpanic.token" ||
		createDoc["token_out"] != tokOut {
		t.Fatalf("metadata lost in create output: %v", createDoc)
	}
	rawFile, err := os.ReadFile(tokOut)
	if err != nil {
		t.Fatal(err)
	}
	if string(rawFile) != issuedTok+"\n" {
		t.Fatalf("token-out content = %q, want %q", string(rawFile), issuedTok+"\n")
	}
	if runtime.GOOS != "windows" {
		st, err := os.Stat(tokOut)
		if err != nil || st.Mode().Perm() != 0o600 {
			t.Fatalf("token-out mode = %v (%v), want 0600", st, err)
		}
	}

	// Verify symlink rejection for --token-out.
	if runtime.GOOS != "windows" {
		symDir := t.TempDir()
		target := filepath.Join(symDir, "target.tok")
		_ = os.WriteFile(target, []byte("old\n"), 0o600)
		sym := filepath.Join(symDir, "link.tok")
		if err := os.Symlink(target, sym); err != nil {
			t.Fatal(err)
		}
		out.Reset()
		errOut.Reset()
		code = Run(context.Background(), []string{
			"--socket", socket, "client-token", "create", "dealpanic", "--brands", "dealpanic", "--token-out", sym,
		}, strings.NewReader(""), &out, &errOut)
		if code == 0 {
			t.Fatal("expected symlink rejection for --token-out")
		}
		if strings.Contains(errOut.String(), issuedTok) {
			t.Fatalf("issued token leaked on symlink error: %q", errOut.String())
		}
	}

	// 2. create WITH --show-token prints raw issued token while still scrubbing management token.
	out.Reset()
	errOut.Reset()
	code = Run(context.Background(), []string{
		"--socket", socket, "--json", "--show-token",
		"client-token", "create", "--client", "dealpanic", "--brands", "*",
	}, strings.NewReader(""), &out, &errOut)
	if code != 0 {
		t.Fatalf("client-token create --show-token exit=%d stderr=%q", code, errOut.String())
	}
	if !strings.Contains(out.String(), issuedTok) {
		t.Fatalf("expected raw issued token with --show-token, got %q", out.String())
	}
	if strings.Contains(out.String(), mgmtTok) {
		t.Fatalf("management token leaked with --show-token: %q", out.String())
	}

	// 3. list table mode and --json mode.
	out.Reset()
	errOut.Reset()
	code = Run(context.Background(), []string{"--socket", socket, "client-token", "list"}, strings.NewReader(""), &out, &errOut)
	if code != 0 {
		t.Fatalf("client-token list table exit=%d stderr=%q", code, errOut.String())
	}
	if !strings.Contains(out.String(), "CLIENT") || !strings.Contains(out.String(), "dealpanic") {
		t.Fatalf("unexpected client-token list table:\n%s", out.String())
	}
	out.Reset()
	errOut.Reset()
	code = Run(context.Background(), []string{"--socket", socket, "--json", "client-token", "list"}, strings.NewReader(""), &out, &errOut)
	if code != 0 {
		t.Fatalf("client-token list --json exit=%d stderr=%q", code, errOut.String())
	}
	var listDoc map[string]any
	if err := json.Unmarshal(out.Bytes(), &listDoc); err != nil {
		t.Fatalf("invalid list JSON: %v", err)
	}

	// 4. revoke.
	out.Reset()
	errOut.Reset()
	code = Run(context.Background(), []string{"--socket", socket, "--json", "client-token", "revoke", "dealpanic"}, strings.NewReader(""), &out, &errOut)
	if code != 0 {
		t.Fatalf("client-token revoke exit=%d stderr=%q", code, errOut.String())
	}
	mu.Lock()
	defer mu.Unlock()
	if revokedClient != "dealpanic" {
		t.Fatalf("revoked client = %q, want dealpanic", revokedClient)
	}
}

func TestImportChromeCounts(t *testing.T) {
	tests := []struct {
		name string
		raw  string
		want chromeImportResult
	}{
		{"nested counts take priority", `{
			"cookies":{"imported":4,"domains":["one.test"]}, "cookies_imported":99,
			"localStorage":{"keys":5,"origins":2}, "storage":99,
			"indexedDB":{"records":6,"databases":3}, "idb":99,
			"bookmarks":{"imported":7}, "bookmark_count":99,
			"domains":["one.test","two.test"]
		}`, chromeImportResult{Cookies: 4, Storage: 5, IDB: 6, Bookmarks: 7, Domains: 2}},
		{"nested fallbacks", `{
			"cookies":{"domains":["one.test"]},
			"local_storage":{"origins":2}, "indexed_db":{"databases":3}
		}`, chromeImportResult{Storage: 2, IDB: 3, Domains: 1}},
		{"explicit zeros", `{
			"cookies":{"imported":0,"domains":["one.test"]}, "cookie_count":99,
			"localStorage":{"keys":0,"origins":2}, "indexedDB":{"records":0,"databases":3},
			"bookmarks":{"imported":0}, "bookmarks_imported":99, "domains":[]
		}`, chromeImportResult{}},
		{"legacy counts", `{
			"cookies":1, "storage":2, "idb":3, "bookmarks":4, "domains":5
		}`, chromeImportResult{Cookies: 1, Storage: 2, IDB: 3, Bookmarks: 4, Domains: 5}},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			var parsed map[string]any
			dec := json.NewDecoder(strings.NewReader(tt.raw))
			dec.UseNumber()
			if err := dec.Decode(&parsed); err != nil {
				t.Fatal(err)
			}
			var got chromeImportResult
			populateChromeImportCounts(&got, parsed)
			if !reflect.DeepEqual(got, tt.want) {
				t.Fatalf("counts = %+v, want %+v", got, tt.want)
			}
		})
	}
}

func TestImportChromeRejectsInvalidProvenanceAck(t *testing.T) {
	var out, errOut bytes.Buffer
	code := Run(context.Background(), []string{
		"brand", "import-chrome", "--source", t.TempDir(), "--provenance-ack", "[]",
	}, strings.NewReader(""), &out, &errOut)
	if code != 2 || !strings.Contains(errOut.String(), "--provenance-ack") {
		t.Fatalf("invalid provenance ack exit=%d stderr=%q", code, errOut.String())
	}
}

func TestImportChromeSingleBatchDryRunAndArtifacts(t *testing.T) {
	runtimeDir := testserver.Runtime(t)
	const mgmtTok = "mgmt-import-secret-111"
	t.Setenv("STRATACAT_MANAGEMENT_TOKEN", mgmtTok)
	t.Setenv("STRATACAT_MANAGEMENT_TOKEN_FILE", "")

	var mu sync.Mutex
	var authCount int
	var imports []testserver.Request
	var tokenCreated []string

	socket := testserver.Start(t, runtimeDir, "imp00001", "agentd", func(r testserver.Request) (any, *protocol.Error) {
		mu.Lock()
		defer mu.Unlock()
		switch r.Method {
		case "auth":
			authCount++
			if r.String("token") != mgmtTok {
				return nil, &protocol.Error{Code: -32001, Message: "bad token"}
			}
			return map[string]bool{"ok": true}, nil
		case "brand.import_chrome":
			imports = append(imports, r)
			return map[string]any{
				"ok":           true,
				"cookies":      map[string]any{"imported": 42, "domains": []string{"github.com"}},
				"localStorage": map[string]int{"origins": 3, "keys": 15},
				"indexedDB":    map[string]int{"origins": 1, "databases": 2, "records": 27},
				"bookmarks":    map[string]int{"imported": 9},
				"domains":      []string{"github.com", "google.com"},
				"warnings":     []string{},
			}, nil
		case "client.token.create":
			c := r.String("client")
			tokenCreated = append(tokenCreated, c)
			return map[string]any{
				"ok":     true,
				"client": c,
				"token":  "sc_batch_tok_" + c + "_secret",
				"brands": []string{c},
				"scopes": []string{"session"},
			}, nil
		}
		return nil, &protocol.Error{Code: -32601, Message: "unexpected " + r.Method}
	})

	// Prepare batch directory with valid Chrome profiles, non-Chrome dir, hidden dir, and regular file.
	batchDir := t.TempDir()
	mustMkdir := func(p string) {
		t.Helper()
		if err := os.MkdirAll(p, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	mustMkdir(filepath.Join(batchDir, ".hidden-chrome", "Default"))
	mustMkdir(filepath.Join(batchDir, "DealPanic-chrome", "Default"))
	mustMkdir(filepath.Join(batchDir, "Acme_Co-chrome", "Network"))
	if err := os.WriteFile(filepath.Join(batchDir, "Acme_Co-chrome", "Network", "Cookies"), []byte("sqlite"), 0o600); err != nil {
		t.Fatal(err)
	}
	mustMkdir(filepath.Join(batchDir, "random-notes"))
	if err := os.WriteFile(filepath.Join(batchDir, "readme.txt"), []byte("ignore"), 0o600); err != nil {
		t.Fatal(err)
	}

	tokensDir := filepath.Join(t.TempDir(), "tokens")
	botCfgDir := filepath.Join(t.TempDir(), "bot-configs")

	// 1. Batch mode with --emit-tokens-dir and --emit-bot-config.
	var out, errOut bytes.Buffer
	code := Run(context.Background(), []string{
		"--socket", socket, "--instance", "agentd", "--json",
		"brand", "import-chrome",
		"--batch-dir", batchDir,
		"--strip-suffix", "-chrome",
		"--emit-tokens-dir", tokensDir,
		"--emit-bot-config", botCfgDir,
	}, strings.NewReader(""), &out, &errOut)
	if code != 0 {
		t.Fatalf("brand import-chrome batch exit=%d stderr=%q", code, errOut.String())
	}
	if strings.Contains(out.String(), "_secret") || strings.Contains(errOut.String(), "_secret") {
		t.Fatalf("raw emitted client token leaked in output: stdout=%q stderr=%q", out.String(), errOut.String())
	}

	var report chromeImportReport
	if err := json.Unmarshal(out.Bytes(), &report); err != nil {
		t.Fatalf("invalid batch report JSON: %v (%q)", err, out.String())
	}
	if !report.OK || report.Total != 2 || report.Succeeded != 2 || report.Failed != 0 || len(report.Results) != 2 {
		t.Fatalf("unexpected batch report summary: %+v", report)
	}
	for _, result := range report.Results {
		if result.Cookies != 42 || result.Storage != 15 || result.IDB != 27 || result.Bookmarks != 9 || result.Domains != 2 {
			t.Fatalf("unexpected import counts: %+v", result)
		}
	}
	if !reflect.DeepEqual(report.SkippedDirs, []string{"random-notes"}) {
		t.Fatalf("skipped_dirs = %v, want [random-notes]", report.SkippedDirs)
	}
	for _, slug := range []string{"acme-co", "dealpanic"} {
		tokPath := filepath.Join(tokensDir, slug+".token")
		rawTok, err := os.ReadFile(tokPath)
		if err != nil {
			t.Fatalf("missing token file %s: %v", tokPath, err)
		}
		if strings.TrimSpace(string(rawTok)) != "sc_batch_tok_"+slug+"_secret" {
			t.Fatalf("token file %s content = %q", tokPath, string(rawTok))
		}
		if runtime.GOOS != "windows" {
			if st, err := os.Stat(tokPath); err != nil || st.Mode().Perm() != 0o600 {
				t.Fatalf("token file %s mode = %v (%v), want 0600", tokPath, st, err)
			}
		}
		cfgPath := filepath.Join(botCfgDir, slug+".mcp.json")
		rawCfg, err := os.ReadFile(cfgPath)
		if err != nil {
			t.Fatalf("missing bot config %s: %v", cfgPath, err)
		}
		if strings.Contains(string(rawCfg), "_secret") {
			t.Fatalf("bot config %s leaked raw token: %s", cfgPath, string(rawCfg))
		}
		var mcpDoc struct {
			MCPServers struct {
				Stratacat struct {
					Command string            `json:"command"`
					Args    []string          `json:"args"`
					Env     map[string]string `json:"env"`
				} `json:"stratacat"`
			} `json:"mcpServers"`
		}
		if err := json.Unmarshal(rawCfg, &mcpDoc); err != nil {
			t.Fatalf("invalid bot config JSON %s: %v", cfgPath, err)
		}
		sc := mcpDoc.MCPServers.Stratacat
		if sc.Command != "stratacat-agent" {
			t.Fatalf("bot config command = %q, want stratacat-agent", sc.Command)
		}
		wantArgs := []string{"mcp", "--toolset", "browse", "--brand", slug, "--instance", "agentd"}
		if !reflect.DeepEqual(sc.Args, wantArgs) {
			t.Fatalf("bot config args = %v, want %v", sc.Args, wantArgs)
		}
		if sc.Env["STRATACAT_CLIENT_TOKEN_FILE"] != tokPath {
			t.Fatalf("bot config token file env = %q, want %q", sc.Env["STRATACAT_CLIENT_TOKEN_FILE"], tokPath)
		}
	}

	// Verify single management connection was reused across the whole batch.
	mu.Lock()
	batchAuths := authCount
	mu.Unlock()
	if batchAuths != 1 {
		t.Fatalf("expected 1 reused management connection for batch import, got %d auths", batchAuths)
	}

	// 2. Single mode with --dry-run (no token or config files emitted) and table output.
	dryTokens := filepath.Join(t.TempDir(), "dry-tokens")
	dryCfgs := filepath.Join(t.TempDir(), "dry-cfgs")
	out.Reset()
	errOut.Reset()
	code = Run(context.Background(), []string{
		"--socket", socket,
		"brand", "import-chrome",
		"--source", filepath.Join(batchDir, "DealPanic-chrome"),
		"--dry-run",
		"--no-bookmarks", "--no-history", "--no-logins", "--no-storage",
		"--provenance-ack", `{"source":"test"}`,
		"--emit-tokens-dir", dryTokens,
		"--emit-bot-config", dryCfgs,
	}, strings.NewReader(""), &out, &errOut)
	if code != 0 {
		t.Fatalf("single dry-run exit=%d stderr=%q", code, errOut.String())
	}
	if !strings.Contains(out.String(), "BRAND") || !strings.Contains(out.String(), "dealpanic") {
		t.Fatalf("unexpected single import table:\n%s", out.String())
	}
	if _, err := os.Stat(dryTokens); !os.IsNotExist(err) {
		t.Fatalf("dry-run must not create emit-tokens-dir: %v", err)
	}
	if _, err := os.Stat(dryCfgs); !os.IsNotExist(err) {
		t.Fatalf("dry-run must not create emit-bot-config: %v", err)
	}

	mu.Lock()
	requests := append([]testserver.Request(nil), imports...)
	mu.Unlock()
	wantImports := []struct {
		brand, dir, enabled, ack string
	}{
		{"acme-co", "Acme_Co-chrome", "true", ""},
		{"dealpanic", "DealPanic-chrome", "true", ""},
		{"dealpanic", "DealPanic-chrome", "false", `{"source":"test"}`},
	}
	if len(requests) != len(wantImports) {
		t.Fatalf("got %d import requests, want %d", len(requests), len(wantImports))
	}
	for i, req := range requests {
		want := wantImports[i]
		if req.String("brand_name") != want.brand || req.String("source_path") != filepath.Join(batchDir, want.dir) {
			t.Errorf("import %d: unexpected brand_name %q or source_path %q", i, req.String("brand_name"), req.String("source_path"))
		}
		for _, key := range []string{"source", "brand", "include_bookmarks", "include_history", "include_logins", "include_storage"} {
			if _, exists := req.Params[key]; exists {
				t.Errorf("import %d: unexpected legacy key %q", i, key)
			}
		}
		for _, key := range []string{"import_bookmarks", "import_history", "import_logins", "import_storage"} {
			if got := string(req.Params[key]); got != want.enabled {
				t.Errorf("import %d: %s = %q, want %s", i, key, got, want.enabled)
			}
		}
		if got := string(req.Params["provenance_ack"]); got != want.ack {
			t.Errorf("import %d: provenance_ack = %q, want %q", i, got, want.ack)
		}
	}

	// 3. Mutually exclusive --source and --batch-dir rejected.
	out.Reset()
	errOut.Reset()
	code = Run(context.Background(), []string{
		"--socket", socket,
		"brand", "import-chrome",
		"--source", filepath.Join(batchDir, "DealPanic-chrome"),
		"--batch-dir", batchDir,
	}, strings.NewReader(""), &out, &errOut)
	if code != 2 {
		t.Fatalf("expected exit 2 for mutually exclusive --source/--batch-dir, got %d", code)
	}
}

func TestCheckSessionsObserveHeuristics(t *testing.T) {
	tests := []struct {
		name      string
		targetURL string
		obs       map[string]any
		want      string
	}{
		{"human", "https://example.org/", map[string]any{"needs_human": true, "human_reason": "login"}, "NEEDS_LOGIN"},
		{"challenge", "https://example.org/", map[string]any{"challenge": map[string]any{"type": "turnstile"}}, "CAPTCHA"},
		{"bot", "https://example.org/", map[string]any{"needs_human": true, "human_reason": "Bot check"}, "CAPTCHA"},
		{"hints", "https://example.org/", map[string]any{"login_hints": []any{"password"}}, "NEEDS_LOGIN"},
		{"clear", "https://example.org/", map[string]any{"challenge": false, "login_hints": []any{}}, "PASS"},
		{
			name:      "authenticated dashboard passes",
			targetURL: "https://github.com/",
			obs: map[string]any{
				"url":     "https://github.com/",
				"title":   "GitHub Dashboard",
				"actions": []any{map[string]any{"text": "New repository"}, map[string]any{"text": "Sign out"}},
			},
			want: "PASS",
		},
		{
			name:      "google servicelogin redirect needs login",
			targetURL: "https://myaccount.google.com/",
			obs: map[string]any{
				"url":   "https://accounts.google.com/v3/signin?continue=https://myaccount.google.com/",
				"title": "Sign in - Google Accounts",
			},
			want: "NEEDS_LOGIN",
		},
		{
			name:      "x login flow needs login",
			targetURL: "https://x.com/home",
			obs: map[string]any{
				"url":   "https://x.com/i/flow/login",
				"title": "Log in to X",
			},
			want: "NEEDS_LOGIN",
		},
		{
			name:      "password input without auth markers needs login",
			targetURL: "https://app.example.com/",
			obs: map[string]any{
				"url":   "https://app.example.com/",
				"title": "Welcome",
				"forms": []any{map[string]any{"type": "password", "name": "pass"}},
			},
			want: "NEEDS_LOGIN",
		},
		{
			name:      "cloudflare challenge url is captcha",
			targetURL: "https://site.example/dashboard",
			obs: map[string]any{
				"url":   "https://site.example/cdn-cgi/challenge-platform/h/g/orchestrate",
				"title": "Just a moment...",
			},
			want: "CAPTCHA",
		},
		{
			name:      "turnstile prompt is captcha",
			targetURL: "https://site.example/app",
			obs: map[string]any{
				"url":   "https://site.example/app",
				"title": "Verify you are human",
				"text":  "Please complete the Cloudflare Turnstile verification.",
			},
			want: "CAPTCHA",
		},
		{
			name:      "neterror page is error",
			targetURL: "https://down.example/",
			obs: map[string]any{
				"url": "about:neterror?e=dnsNotFound",
			},
			want: "ERROR",
		},
		{
			name:      "nil observe payload is error",
			targetURL: "https://app.example/",
			obs:       nil,
			want:      "ERROR",
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			got, _, _ := classifySessionObserve(tc.targetURL, tc.obs)
			if got != tc.want {
				t.Fatalf("classifySessionObserve = %q, want %q", got, tc.want)
			}
		})
	}
}

func TestCheckSessionsConcurrencyClassificationTeardownAndReport(t *testing.T) {
	runtimeDir := testserver.Runtime(t)
	t.Setenv("STRATACAT_CLIENT_TOKEN", "")
	t.Setenv("STRATACAT_CLIENT_TOKEN_FILE", "")

	bothStarted := make(chan struct{})
	active := map[string]bool{}
	var screenshotCalls atomic.Int32
	var nextTab atomic.Int64

	var mu sync.Mutex
	startedSessions := map[string]bool{}
	stoppedSessions := map[string]bool{}
	openedTabs := map[string]string{}
	closedTabs := map[string]bool{}

	socket := testserver.Start(t, runtimeDir, "chk00001", "chkprof", func(r testserver.Request) (any, *protocol.Error) {
		switch r.Method {
		case "auth":
			return map[string]bool{"ok": true}, nil
		case "page.screenshot":
			screenshotCalls.Add(1)
			return nil, &protocol.Error{Code: -32601, Message: "screenshots forbidden"}
		case "session.start":
			brand := r.String("brand")
			sessID := "sess-" + brand
			sessTok := "tok-ephemeral-secret-" + sessID
			mu.Lock()
			if active[sessID] {
				mu.Unlock()
				return nil, &protocol.Error{Code: -32000, Message: "session_exists"}
			}
			if startedSessions[sessID] {
				t.Errorf("second session for %s", brand)
			}
			startedSessions[sessID] = true
			active[sessID] = true
			if len(active) == 2 {
				select {
				case <-bothStarted:
				default:
					close(bothStarted)
				}
			}
			mu.Unlock()
			select {
			case <-bothStarted:
			case <-time.After(2 * time.Second):
				return nil, &protocol.Error{Code: -32000, Message: "brands never overlapped"}
			}
			return map[string]any{
				"session_id":    sessID,
				"session_token": sessTok,
				"brand_name":    r.String("brand"),
			}, nil
		case "tab.open":
			targetURL := r.String("url")
			if strings.Contains(targetURL, "broken.example") {
				return nil, &protocol.Error{Code: -32000, Message: "navigation failed"}
			}
			tabID := fmt.Sprintf("tab-%d", nextTab.Add(1))
			mu.Lock()
			openedTabs[tabID] = targetURL
			mu.Unlock()
			return map[string]any{"tab_id": tabID}, nil
		case "page.observe":
			time.Sleep(35 * time.Millisecond)
			tabID := r.String("tab_id")
			mu.Lock()
			u := openedTabs[tabID]
			mu.Unlock()
			switch {
			case strings.Contains(u, "github.com"):
				return map[string]any{
					"url":     "https://github.com/",
					"title":   "GitHub Dashboard",
					"actions": []any{map[string]any{"text": "Sign out"}},
				}, nil
			case strings.Contains(u, "google.com"):
				return map[string]any{
					"url":   "https://accounts.google.com/v3/signin",
					"title": "Sign in - Google Accounts",
				}, nil
			case strings.Contains(u, "captcha.example"):
				return map[string]any{
					"url":   "https://captcha.example/cdn-cgi/challenge-platform/x",
					"title": "Just a moment...",
				}, nil
			default:
				return map[string]any{"url": u, "title": "OK"}, nil
			}
		case "tab.close":
			mu.Lock()
			closedTabs[r.String("tab_id")] = true
			mu.Unlock()
			return map[string]bool{"ok": true}, nil
		case "session.stop":
			mu.Lock()
			delete(active, r.String("session_id"))
			stoppedSessions[r.String("session_id")] = true
			mu.Unlock()
			return map[string]bool{"ok": true}, nil
		}
		return nil, &protocol.Error{Code: -32601, Message: "unexpected " + r.Method}
	})

	targetsPath := filepath.Join(t.TempDir(), "targets.json")
	targetsJSON := `{
		"default": [
			{"site": "github", "url": "https://github.com/"},
			{"site": "google", "url": "https://myaccount.google.com/"}
		],
		"brands": {
			"alpha": [
				{"site": "cf", "url": "https://captcha.example/home"}
			],
			"beta": [
				{"site": "broken", "url": "https://broken.example/app"}
			]
		}
	}`
	if err := os.WriteFile(targetsPath, []byte(targetsJSON), 0o600); err != nil {
		t.Fatal(err)
	}

	reportPath := filepath.Join(t.TempDir(), "sessions-report.json")
	var out, errOut bytes.Buffer
	code := Run(context.Background(), []string{
		"--socket", socket, "--json",
		"brand", "check-sessions",
		"--brands", "alpha,beta",
		"--targets", targetsPath,
		"--concurrency", "4",
		"--timeout", "5s",
		"--out-report", reportPath,
	}, strings.NewReader(""), &out, &errOut)
	if code != 0 {
		t.Fatalf("brand check-sessions exit=%d stderr=%q", code, errOut.String())
	}

	if screenshotCalls.Load() != 0 {
		t.Fatalf("expected 0 screenshot calls, got %d", screenshotCalls.Load())
	}
	select {
	case <-bothStarted:
	default:
		t.Fatal("different brands did not run concurrently")
	}
	if strings.Contains(out.String(), "tok-ephemeral-secret-") || strings.Contains(errOut.String(), "tok-ephemeral-secret-") {
		t.Fatalf("ephemeral session token leaked: stdout=%q stderr=%q", out.String(), errOut.String())
	}

	var rep sessionCheckReport
	if err := json.Unmarshal(out.Bytes(), &rep); err != nil {
		t.Fatalf("invalid report JSON: %v (%q)", err, out.String())
	}
	if rep.Totals.Total != 6 || rep.Totals.Pass != 2 || rep.Totals.NeedsLogin != 2 || rep.Totals.Captcha != 1 || rep.Totals.Error != 1 {
		t.Fatalf("unexpected totals: %+v", rep.Totals)
	}

	wantOrder := []string{"alpha/github", "alpha/google", "alpha/cf", "beta/github", "beta/google", "beta/broken"}
	var order []string
	for _, result := range rep.Results {
		order = append(order, result.Brand+"/"+result.Site)
		if result.Site != "broken" && result.DurationMS < 30 {
			t.Errorf("duration %dms did not include the 35ms observation", result.DurationMS)
		}
	}
	if !reflect.DeepEqual(order, wantOrder) {
		t.Fatalf("order = %v, want %v", order, wantOrder)
	}

	// Verify report file exists with mode 0600 and matches stdout report.
	fileBytes, err := os.ReadFile(reportPath)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(fileBytes), "tok-ephemeral-secret-") {
		t.Fatalf("ephemeral session token leaked into report file")
	}
	if runtime.GOOS != "windows" {
		if st, err := os.Stat(reportPath); err != nil || st.Mode().Perm() != 0o600 {
			t.Fatalf("out-report mode = %v (%v), want 0600", st, err)
		}
	}

	// Verify EVERY started session and EVERY opened tab was torn down cleanly.
	mu.Lock()
	defer mu.Unlock()
	if len(startedSessions) != 2 || len(active) != 0 {
		t.Fatalf("started sessions = %v, still active = %v", startedSessions, active)
	}
	for id := range startedSessions {
		if !stoppedSessions[id] {
			t.Fatalf("session %q was not stopped on teardown", id)
		}
	}
	if len(openedTabs) != 5 {
		t.Fatalf("openedTabs = %d, want 5 (1 failed tab.open)", len(openedTabs))
	}
	for id := range openedTabs {
		if !closedTabs[id] {
			t.Fatalf("tab %q was not closed on teardown", id)
		}
	}
}

func TestLoginSprintFiltersAndReverifies(t *testing.T) {
	runtimeDir := testserver.Runtime(t)
	t.Setenv("STRATACAT_CLIENT_TOKEN", "")
	t.Setenv("STRATACAT_CLIENT_TOKEN_FILE", "")

	var mu sync.Mutex
	var handoffMessages []string
	var handoffReasons []string
	var handoffWaits []string
	var openBackgrounds []bool
	var stoppedCount int
	var seq int

	socket := testserver.Start(t, runtimeDir, "spr00001", "sprprof", func(r testserver.Request) (any, *protocol.Error) {
		mu.Lock()
		defer mu.Unlock()
		switch r.Method {
		case "auth":
			return map[string]bool{"ok": true}, nil
		case "session.start":
			seq++
			id := "sprint-sess-" + r.String("brand")
			return map[string]any{
				"session_id":    id,
				"session_token": "sprint-secret-tok-" + id,
				"brand_name":    r.String("brand"),
			}, nil
		case "tab.open":
			var bg bool
			_ = json.Unmarshal(r.Params["background"], &bg)
			openBackgrounds = append(openBackgrounds, bg)
			return map[string]any{"tab_id": "tab-" + r.String("session_id")}, nil
		case "handoff.request":
			handoffReasons = append(handoffReasons, r.String("reason"))
			handoffMessages = append(handoffMessages, r.String("message"))
			return map[string]any{"handoff_id": "ho-" + r.String("session_id")}, nil
		case "handoff.wait":
			handoffWaits = append(handoffWaits, r.String("handoff_id"))
			return map[string]any{"ok": true, "status": "returned"}, nil
		case "page.observe":
			// First brand (alpha) becomes logged in; second brand (beta) remains NEEDS_LOGIN.
			if strings.Contains(r.String("session_id"), "alpha") {
				return map[string]any{
					"url":     "https://github.com/",
					"title":   "GitHub Dashboard",
					"actions": []any{map[string]any{"text": "Sign out"}},
				}, nil
			}
			return map[string]any{
				"url":   "https://x.com/i/flow/login",
				"title": "Log in to X",
			}, nil
		case "session.stop":
			stoppedCount++
			return map[string]bool{"ok": true}, nil
		}
		return nil, &protocol.Error{Code: -32601, Message: "unexpected " + r.Method}
	})

	reportPath := filepath.Join(t.TempDir(), "check.json")
	inputReport := sessionCheckReport{
		Results: []sessionCheckItem{
			{Brand: "gamma", Site: "github", URL: "https://github.com/", Status: "PASS"},
			{Brand: "alpha", Site: "github", URL: "https://github.com/login", Status: "NEEDS_LOGIN"},
			{Brand: "beta", Site: "x", URL: "https://x.com/home", Status: "CAPTCHA"},
		},
	}
	raw, _ := json.Marshal(inputReport)
	if err := os.WriteFile(reportPath, raw, 0o600); err != nil {
		t.Fatal(err)
	}

	var out, errOut bytes.Buffer
	code := Run(context.Background(), []string{
		"--socket", socket, "--json",
		"brand", "login-sprint",
		"--report", reportPath,
		"--timeout", "30s",
	}, strings.NewReader(""), &out, &errOut)
	if code != 0 {
		t.Fatalf("brand login-sprint exit=%d stderr=%q", code, errOut.String())
	}
	if strings.Contains(out.String(), "sprint-secret-tok-") || strings.Contains(errOut.String(), "sprint-secret-tok-") {
		t.Fatalf("login-sprint leaked session token: stdout=%q stderr=%q", out.String(), errOut.String())
	}

	var rep loginSprintReport
	if err := json.Unmarshal(out.Bytes(), &rep); err != nil {
		t.Fatalf("invalid login-sprint JSON: %v (%q)", err, out.String())
	}
	if rep.Total != 2 || rep.SignedIn != 1 || rep.StillNeedsLogin != 1 || rep.SkippedPass != 1 || rep.Errors != 0 {
		t.Fatalf("unexpected login-sprint summary: %+v", rep)
	}

	mu.Lock()
	defer mu.Unlock()
	if stoppedCount != 2 {
		t.Fatalf("stoppedCount = %d, want 2", stoppedCount)
	}
	if !reflect.DeepEqual(openBackgrounds, []bool{false, false}) {
		t.Fatalf("tab.open backgrounds = %v, want [false false]", openBackgrounds)
	}
	if !reflect.DeepEqual(handoffReasons, []string{"login", "login"}) {
		t.Fatalf("handoff reasons = %v, want [login login]", handoffReasons)
	}
	wantMsg0 := "[1/2] Brand: alpha | Site: github - Sign in, then click Return to Bot"
	wantMsg1 := "[2/2] Brand: beta | Site: x - Sign in, then click Return to Bot"
	if !reflect.DeepEqual(handoffMessages, []string{wantMsg0, wantMsg1}) {
		t.Fatalf("handoff messages = %v, want [%q %q]", handoffMessages, wantMsg0, wantMsg1)
	}
	if len(handoffWaits) != 2 {
		t.Fatalf("handoff waits = %v, want 2 calls", handoffWaits)
	}
}

func TestOnboardSingleAndAllWithCreateToken(t *testing.T) {
	runtimeDir := testserver.Runtime(t)
	const mgmtTok = "mgmt-onboard-secret-777"
	t.Setenv("STRATACAT_MANAGEMENT_TOKEN", mgmtTok)
	t.Setenv("STRATACAT_MANAGEMENT_TOKEN_FILE", "")

	// 1. Single brand stdout uniform MCP config (no RPC needed when --create-token is false).
	sockDir := filepath.Join(t.TempDir(), "sc-socks")
	tokFile := filepath.Join(t.TempDir(), "dealpanic.token")
	var out, errOut bytes.Buffer
	code := Run(context.Background(), []string{
		"--json",
		"brand", "onboard",
		"--brand", "dealpanic",
		"--toolset", "core",
		"--instance", "agentd",
		"--socket-dir", sockDir,
		"--token-file", tokFile,
	}, strings.NewReader(""), &out, &errOut)
	if code != 0 {
		t.Fatalf("brand onboard single exit=%d stderr=%q", code, errOut.String())
	}
	var singleDoc struct {
		MCPServers struct {
			Stratacat struct {
				Command string            `json:"command"`
				Args    []string          `json:"args"`
				Env     map[string]string `json:"env"`
			} `json:"stratacat"`
		} `json:"mcpServers"`
	}
	if err := json.Unmarshal(out.Bytes(), &singleDoc); err != nil {
		t.Fatalf("invalid single onboard JSON: %v (%q)", err, out.String())
	}
	sc := singleDoc.MCPServers.Stratacat
	if sc.Command != "stratacat-agent" {
		t.Fatalf("command = %q, want stratacat-agent", sc.Command)
	}
	wantArgs := []string{"mcp", "--toolset", "core", "--brand", "dealpanic", "--instance", "agentd", "--socket-dir", sockDir}
	if !reflect.DeepEqual(sc.Args, wantArgs) {
		t.Fatalf("args = %v, want %v", sc.Args, wantArgs)
	}
	if sc.Env["STRATACAT_CLIENT_TOKEN_FILE"] != tokFile {
		t.Fatalf("env = %v", sc.Env)
	}

	// 2. --all with --create-token writes 0600 tokens and <slug>.mcp.json files without leaking raw tokens.
	socket := testserver.Start(t, runtimeDir, "onb00001", "onbprof", func(r testserver.Request) (any, *protocol.Error) {
		switch r.Method {
		case "auth":
			if r.String("token") != mgmtTok {
				return nil, &protocol.Error{Code: -32001, Message: "bad token"}
			}
			return map[string]bool{"ok": true}, nil
		case "brands.list":
			return map[string]any{
				"brands": []map[string]any{
					{"slug": "alpha", "name": "Alpha"},
					{"slug": "beta", "name": "Beta"},
					{"slug": "old-archived", "name": "Archived", "archived": true},
				},
			}, nil
		case "client.token.create":
			c := r.String("client")
			return map[string]any{
				"ok":     true,
				"client": c,
				"token":  "sc_onboard_secret_" + c,
				"brands": []string{c},
				"scopes": []string{"session"},
			}, nil
		}
		return nil, &protocol.Error{Code: -32601, Message: "unexpected " + r.Method}
	})

	outDir := filepath.Join(t.TempDir(), "configs")
	tokensDir := filepath.Join(t.TempDir(), "tokens")
	out.Reset()
	errOut.Reset()
	code = Run(context.Background(), []string{
		"--socket", socket, "--json",
		"brand", "onboard",
		"--all",
		"--out-dir", outDir,
		"--tokens-dir", tokensDir,
		"--create-token",
	}, strings.NewReader(""), &out, &errOut)
	if code != 0 {
		t.Fatalf("brand onboard --all exit=%d stderr=%q", code, errOut.String())
	}
	if strings.Contains(out.String(), "sc_onboard_secret_") || strings.Contains(errOut.String(), "sc_onboard_secret_") {
		t.Fatalf("brand onboard leaked raw token: stdout=%q stderr=%q", out.String(), errOut.String())
	}

	for _, slug := range []string{"alpha", "beta"} {
		tokPath := filepath.Join(tokensDir, slug+".token")
		rawTok, err := os.ReadFile(tokPath)
		if err != nil {
			t.Fatalf("missing token file %s: %v", tokPath, err)
		}
		if string(rawTok) != "sc_onboard_secret_"+slug+"\n" {
			t.Fatalf("token file %s content = %q", tokPath, string(rawTok))
		}
		if runtime.GOOS != "windows" {
			if st, err := os.Stat(tokPath); err != nil || st.Mode().Perm() != 0o600 {
				t.Fatalf("token file %s mode = %v (%v), want 0600", tokPath, st, err)
			}
		}
		cfgPath := filepath.Join(outDir, slug+".mcp.json")
		rawCfg, err := os.ReadFile(cfgPath)
		if err != nil {
			t.Fatalf("missing config file %s: %v", cfgPath, err)
		}
		if strings.Contains(string(rawCfg), "sc_onboard_secret_") {
			t.Fatalf("config file %s leaked raw token", cfgPath)
		}
		var doc map[string]any
		if err := json.Unmarshal(rawCfg, &doc); err != nil {
			t.Fatalf("invalid config JSON %s: %v", cfgPath, err)
		}
		servers := doc["mcpServers"].(map[string]any)
		scMap := servers["stratacat"].(map[string]any)
		envMap := scMap["env"].(map[string]any)
		if envMap["STRATACAT_CLIENT_TOKEN_FILE"] != tokPath {
			t.Fatalf("config %s token file env = %v, want %s", cfgPath, envMap["STRATACAT_CLIENT_TOKEN_FILE"], tokPath)
		}
	}
	if _, err := os.Stat(filepath.Join(outDir, "old-archived.mcp.json")); !os.IsNotExist(err) {
		t.Fatalf("archived brand should not have been onboarded")
	}
}

func TestOnboardAndImportRejectUnsafeArtifactSlugs(t *testing.T) {
	for _, bad := range []string{"", ".hidden", "a..b", "../outside", "a/b", "a\\b", "a\n", "a\x00b", strings.Repeat("a", 65)} {
		if _, err := validateArtifactSlug(bad); err == nil {
			t.Errorf("accepted unsafe slug %q", bad)
		}
	}
	root := t.TempDir()
	dir := filepath.Join(root, "artifacts")
	if _, err := safeJoinInDir(dir, "../outside.token"); err == nil {
		t.Error("allowed path outside artifact directory")
	}
	checkRejected := func(t *testing.T, args ...string) {
		t.Helper()
		var out, stderr bytes.Buffer
		code := Run(context.Background(), append([]string{"--json"}, args...), nil, &out, &stderr)
		var failure struct{ Error struct{ Code string } }
		if code != 2 || json.Unmarshal(stderr.Bytes(), &failure) != nil || failure.Error.Code != "invalid_params" || out.Len() != 0 {
			t.Fatalf("%v: exit=%d stdout=%q stderr=%q", args, code, out.String(), stderr.String())
		}
		if files, err := os.ReadDir(root); err != nil || len(files) != 0 {
			t.Fatalf("unexpected artifacts: %v, %v", files, err)
		}
	}
	checkRejected(t, "brand", "onboard", "--brand", "../outside", "--out-dir", dir)
	checkRejected(t, "brand", "import-chrome", "--brand", "../outside", "--source", root, "--emit-tokens-dir", dir, "--emit-bot-config", dir)
	t.Run("server slug", func(t *testing.T) {
		socket := testserver.Start(t, testserver.Runtime(t), "unsafe01", "unsafe", func(r testserver.Request) (any, *protocol.Error) {
			switch r.Method {
			case "auth":
				return map[string]bool{"ok": true}, nil
			case "brands.list":
				return map[string]any{"brands": []map[string]string{{"slug": "valid"}, {"slug": "../escape"}}}, nil
			}
			t.Errorf("unexpected RPC %s", r.Method)
			return nil, &protocol.Error{Code: -32601, Message: "unexpected RPC"}
		})
		checkRejected(t, "--socket", socket, "--token", "test-management", "brand", "onboard", "--all", "--out-dir", dir, "--tokens-dir", dir, "--create-token")
	})
}

func TestCheckSessionsNavigationErrors(t *testing.T) {
	cases := []struct {
		name           string
		open           map[string]any
		status, reason string
	}{
		{"network", map[string]any{"net_error": "NS_ERROR_CONNECTION_REFUSED"}, "ERROR", "NS_ERROR_CONNECTION_REFUSED"},
		{"outcome", map[string]any{"outcome": "error", "error_message": "unreachable"}, "ERROR", "unreachable"},
		{"server", map[string]any{"status": 503}, "ERROR", "503"},
		{"unauthorized", map[string]any{"http_status": 401}, "NEEDS_LOGIN", "401"},
	}
	var closed atomic.Int32
	socket := testserver.Start(t, testserver.Runtime(t), "nav00001", "nav", func(r testserver.Request) (any, *protocol.Error) {
		switch r.Method {
		case "auth", "session.stop":
			return map[string]bool{"ok": true}, nil
		case "session.start":
			return map[string]string{"session_id": "nav"}, nil
		case "tab.close":
			closed.Add(1)
			return map[string]bool{"ok": true}, nil
		case "tab.open":
			for _, tc := range cases {
				if r.String("url") == "https://example.org/"+tc.name {
					result := map[string]any{"tab_id": tc.name}
					for k, v := range tc.open {
						result[k] = v
					}
					return result, nil
				}
			}
		case "page.observe":
			t.Errorf("observed failed navigation %q", r.String("tab_id"))
			return map[string]string{"title": "OK"}, nil
		}
		return nil, &protocol.Error{Code: -32601, Message: "unexpected " + r.Method}
	})
	args := []string{"--socket", socket, "brand", "check-sessions", "--json", "--brands", "test"}
	for _, tc := range cases {
		args = append(args, "--site", tc.name+"=https://example.org/"+tc.name)
	}
	var out, stderr bytes.Buffer
	code := Run(context.Background(), args, nil, &out, &stderr)
	var report sessionCheckReport
	if code != 0 || json.Unmarshal(out.Bytes(), &report) != nil || len(report.Results) != len(cases) || int(closed.Load()) != len(cases) {
		t.Fatalf("exit=%d stdout=%q stderr=%q closed=%d", code, out.String(), stderr.String(), closed.Load())
	}
	for i, tc := range cases {
		got := report.Results[i]
		if got.Status != tc.status || !strings.Contains(got.Reason, tc.reason) {
			t.Errorf("%s: got %+v, want %s containing %q", tc.name, got, tc.status, tc.reason)
		}
	}
}

func TestLoginSprintIncompleteHandoffsAndObservationError(t *testing.T) {
	var observations atomic.Int32
	socket := testserver.Start(t, testserver.Runtime(t), "sprint02", "sprint", func(r testserver.Request) (any, *protocol.Error) {
		switch r.Method {
		case "auth", "session.stop":
			return map[string]bool{"ok": true}, nil
		case "session.start":
			return map[string]string{"session_id": r.String("brand")}, nil
		case "tab.open":
			return map[string]string{"tab_id": "tab"}, nil
		case "handoff.request", "handoff.wait":
			if string(r.Params["timeout_s"]) != "2" || r.Params["timeout_ms"] != nil {
				t.Errorf("%s timeout_s=%s timeout_ms=%s", r.Method, r.Params["timeout_s"], r.Params["timeout_ms"])
			}
			if r.Method == "handoff.request" {
				return map[string]string{"handoff_id": "handoff"}, nil
			}
			return map[string]string{"status": r.String("session_id")}, nil
		case "page.observe":
			observations.Add(1)
			if r.String("session_id") == "RETURNED" {
				return map[string]string{"error": "page unavailable"}, nil
			}
			return map[string]string{"title": "Dashboard"}, nil
		}
		return nil, &protocol.Error{Code: -32601, Message: "unexpected " + r.Method}
	})
	statuses := []string{"cancelled", "timeout", "expired", "timed_out", "pending", "RETURNED"}
	args := []string{"--socket", socket, "brand", "login-sprint", "--json", "--timeout", "1500ms"}
	for _, status := range statuses {
		args = append(args, "--target", status+"=https://example.org/")
	}
	var out, stderr bytes.Buffer
	code := Run(context.Background(), args, nil, &out, &stderr)
	var report loginSprintReport
	if code != 0 || json.Unmarshal(out.Bytes(), &report) != nil || report.Errors != len(statuses) || report.SignedIn != 0 || report.StillNeedsLogin != 0 || observations.Load() != 1 {
		t.Fatalf("exit=%d stdout=%q stderr=%q observations=%d", code, out.String(), stderr.String(), observations.Load())
	}
	for _, item := range report.Results {
		if item.Status != "ERROR" || item.SignedIn || item.Error == "" {
			t.Errorf("unexpected result %+v", item)
		}
	}
}

func TestCheckSessionsWithManagementTokenOnlyUnderRequireClientTokens(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("unix sidecar require_client_tokens test")
	}
	runtimeDir := testserver.Runtime(t)
	const mgmtTok = "mgmt-check-sessions-secret-token-xyz"
	mgmtFile := filepath.Join(t.TempDir(), "mgmt.token")
	if err := os.WriteFile(mgmtFile, []byte(mgmtTok+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("STRATACAT_MANAGEMENT_TOKEN", "")
	t.Setenv("STRATACAT_MANAGEMENT_TOKEN_FILE", mgmtFile)
	t.Setenv("STRATACAT_CLIENT_TOKEN", "")
	t.Setenv("STRATACAT_CLIENT_TOKEN_FILE", "")
	t.Setenv("STRATACAT_SESSION", "")
	t.Setenv("STRATACAT_SESSION_TOKEN", "")

	var mu sync.Mutex
	tabURLs := map[string]string{}
	seq := 0
	socket := testserver.Start(t, runtimeDir, "chkmgt01", "chkmgt", func(r testserver.Request) (any, *protocol.Error) {
		mu.Lock()
		defer mu.Unlock()
		switch r.Method {
		case "auth":
			if r.String("token") != mgmtTok {
				return nil, &protocol.Error{Code: -32001, Message: "bad token"}
			}
			return map[string]any{"ok": true, "scope": "management"}, nil
		case "session.start":
			seq++
			sid := fmt.Sprintf("s-%d", seq)
			return map[string]any{"session_id": sid, "session_token": "st-" + sid}, nil
		case "tab.open":
			seq++
			tid := fmt.Sprintf("t-%d", seq)
			tabURLs[tid] = r.String("url")
			return map[string]any{"tab_id": tid, "url": r.String("url"), "outcome": "ok", "http_status": 200}, nil
		case "page.observe":
			u := tabURLs[r.String("tab_id")]
			switch {
			case strings.HasSuffix(u, "/login"):
				return map[string]any{"url": u, "title": "Sign In", "text": "Sign in to continue"}, nil
			case strings.HasSuffix(u, "/captcha"):
				return map[string]any{"url": u, "title": "Just a moment...", "text": "Verify you are human"}, nil
			default:
				return map[string]any{"url": u, "title": "Dashboard", "text": "Welcome back"}, nil
			}
		case "tab.close", "session.stop":
			return map[string]bool{"ok": true}, nil
		}
		return nil, &protocol.Error{Code: -32601, Message: "unexpected " + r.Method}
	})

	metaPath := strings.TrimSuffix(socket, ".sock") + ".json"
	raw, err := os.ReadFile(metaPath)
	if err != nil {
		t.Fatal(err)
	}
	var doc map[string]any
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatal(err)
	}
	doc["require_client_tokens"] = true
	doc["management_enabled"] = true
	delete(doc, "auth_token")
	enc, err := json.Marshal(doc)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(metaPath, enc, 0o600); err != nil {
		t.Fatal(err)
	}

	reportPath := filepath.Join(t.TempDir(), "audit.json")
	var out, errOut bytes.Buffer
	code := Run(context.Background(), []string{
		"--socket", socket, "--json",
		"brand", "check-sessions",
		"--brands", "cyberbrand,dealpanic",
		"--site", "ok=http://127.0.0.1:18765/ok",
		"--site", "loginwall=http://127.0.0.1:18765/login",
		"--site", "cap=http://127.0.0.1:18765/captcha",
		"--concurrency", "2",
		"--out-report", reportPath,
	}, strings.NewReader(""), &out, &errOut)
	if code != 0 {
		t.Fatalf("check-sessions with management token failed: exit=%d stderr=%s stdout=%s", code, errOut.String(), out.String())
	}
	if strings.Contains(out.String(), mgmtTok) || strings.Contains(errOut.String(), mgmtTok) {
		t.Fatal("management token leaked in output")
	}
	var rep sessionCheckReport
	if err := json.Unmarshal(out.Bytes(), &rep); err != nil {
		t.Fatalf("invalid report JSON: %v (%s)", err, out.String())
	}
	if rep.Totals.Total != 6 || rep.Totals.Pass != 2 || rep.Totals.NeedsLogin != 2 || rep.Totals.Captcha != 2 || rep.Totals.Error != 0 {
		t.Fatalf("unexpected totals: %+v", rep.Totals)
	}
	st, err := os.Stat(reportPath)
	if err != nil || st.Mode().Perm() != 0o600 {
		t.Fatalf("report file stat = (%v, %v), want 0600", st, err)
	}
}

func TestOnboardAllDerivesHumanSlugWhenBrandsListReturnsUUIDPlaceholder(t *testing.T) {
	runtimeDir := testserver.Runtime(t)
	const mgmtTok = "mgmt-onboard-uuid-slug-secret"
	t.Setenv("STRATACAT_MANAGEMENT_TOKEN", mgmtTok)
	t.Setenv("STRATACAT_MANAGEMENT_TOKEN_FILE", "")
	t.Setenv("STRATACAT_CLIENT_TOKEN", "")
	t.Setenv("STRATACAT_CLIENT_TOKEN_FILE", "")

	socket := testserver.Start(t, runtimeDir, "onbuuid1", "onbuuid", func(r testserver.Request) (any, *protocol.Error) {
		switch r.Method {
		case "auth":
			if r.String("token") != mgmtTok {
				return nil, &protocol.Error{Code: -32001, Message: "bad token"}
			}
			return map[string]bool{"ok": true}, nil
		case "brands.list":
			return map[string]any{
				"brands": []map[string]any{
					{"uuid": "a0997c4a-d06c-4d44-b83c-cc0e7004ba20", "slug": "a0997c4a-d06c-4d44-b83c-cc0e7004ba20", "name": "Privacy Bro"},
					{"uuid": "b1111111-2222-3333-4444-555555555555", "slug": "b1111111-2222-3333-4444-555555555555", "name": "CyberBrand"},
				},
			}, nil
		case "client.token.create":
			c := r.String("client")
			return map[string]any{"ok": true, "client": c, "token": "sc_tok_" + c + "_secret", "brands": []string{c}, "scopes": []string{"session"}}, nil
		}
		return nil, &protocol.Error{Code: -32601, Message: "unexpected " + r.Method}
	})

	tokDir := filepath.Join(t.TempDir(), "tokens")
	outDir := filepath.Join(t.TempDir(), "configs")
	var out, errOut bytes.Buffer
	code := Run(context.Background(), []string{
		"--socket", socket, "--json",
		"brand", "onboard", "--all",
		"--toolset", "browse", "--create-token",
		"--tokens-dir", tokDir, "--out-dir", outDir,
	}, strings.NewReader(""), &out, &errOut)
	if code != 0 {
		t.Fatalf("brand onboard --all failed: exit=%d stderr=%s", code, errOut.String())
	}
	for _, slug := range []string{"privacy-bro", "cyberbrand"} {
		tokPath := filepath.Join(tokDir, slug+".token")
		cfgPath := filepath.Join(outDir, slug+".mcp.json")
		if _, err := os.Stat(tokPath); err != nil {
			t.Fatalf("expected slug-named token %s: %v", tokPath, err)
		}
		cfgBytes, err := os.ReadFile(cfgPath)
		if err != nil {
			t.Fatalf("expected slug-named config %s: %v", cfgPath, err)
		}
		if !strings.Contains(string(cfgBytes), slug+".token") {
			t.Fatalf("config %s did not reference %s.token: %s", cfgPath, slug, string(cfgBytes))
		}
	}
}
