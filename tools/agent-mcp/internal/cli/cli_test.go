package cli

import (
	"bytes"
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"brandbrowser-agent/internal/browser"
	"brandbrowser-agent/internal/protocol"
	"brandbrowser-agent/internal/testserver"
)

func TestUploadArguments(t *testing.T) {
	tool, _ := browser.Lookup("upload_file")
	fs := flag.NewFlagSet("upload", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	args := []string{"--tab", "tab", "e8", "--path", `["literal-file"]`, "--paths", `["another,file"]`}
	params, _, err := commandArgs(fs, args, commands["upload"], tool, nil)
	if err != nil {
		t.Fatal(err)
	}
	var paths []string
	if err := json.Unmarshal(params["paths"], &paths); err != nil ||
		!reflect.DeepEqual(paths, []string{`["literal-file"]`, "another,file"}) {
		t.Fatalf("paths = %v, %v", paths, err)
	}
}

func parseCommand(t *testing.T, name string, args ...string) map[string]json.RawMessage {
	t.Helper()
	params, err := parseCommandArgs(name, args...)
	if err != nil {
		t.Fatalf("%s %v: %v", name, args, err)
	}
	return params
}

func parseCommandArgs(name string, args ...string) (map[string]json.RawMessage, error) {
	cmd, ok := commands[name]
	if !ok {
		return nil, fmt.Errorf("unknown command %q", name)
	}
	tool, ok := browser.Lookup(cmd.tool)
	if !ok {
		return nil, fmt.Errorf("unknown tool %q", cmd.tool)
	}
	fs := flag.NewFlagSet(name, flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	params, _, err := commandArgs(fs, args, cmd, tool, nil)
	return params, err
}

func assertJSONEqual(t *testing.T, raw json.RawMessage, want string) {
	t.Helper()
	var got, expected any
	if err := json.Unmarshal(raw, &got); err != nil {
		t.Fatalf("invalid JSON parameter %s: %v", raw, err)
	}
	if err := json.Unmarshal([]byte(want), &expected); err != nil {
		t.Fatalf("invalid test expectation %s: %v", want, err)
	}
	if !reflect.DeepEqual(got, expected) {
		t.Fatalf("parameter = %s, want %s", raw, want)
	}
}

func TestOptimalCommandWiring(t *testing.T) {
	for _, test := range []struct {
		command, toolName, method string
	}{
		{"extract", "extract", "page.extract"},
		{"fetch", "brand_fetch", "page.fetch"},
		{"batch", "batch_actions", "input.batch"},
		{"release", "release_tab", "tab.release"},
	} {
		t.Run(test.command, func(t *testing.T) {
			cmd, ok := commands[test.command]
			if !ok || cmd.tool != test.toolName {
				t.Fatalf("commands[%q] = %+v, want tool %q", test.command, cmd, test.toolName)
			}
			tool, ok := browser.Lookup(cmd.tool)
			if !ok || tool.Method != test.method {
				t.Fatalf("tool %q method = %q, want %q", cmd.tool, tool.Method, test.method)
			}
		})
	}
}

func TestExtractArguments(t *testing.T) {
	params := parseCommand(t, "extract", "tab-1", "--mode", "markdown", "--scope-ref", "e12", "--max-chars", "4096")
	if len(params) != 4 {
		t.Fatalf("extract params = %v", params)
	}
	assertJSONEqual(t, params["tab_id"], `"tab-1"`)
	assertJSONEqual(t, params["mode"], `"markdown"`)
	assertJSONEqual(t, params["scope_ref"], `"e12"`)
	assertJSONEqual(t, params["max_chars"], `4096`)
}

func TestFetchArguments(t *testing.T) {
	params := parseCommand(t, "fetch", "tab-1", "https://example.com/data",
		"--method", "POST", "--headers", `{"x-test":"yes","x-count":2}`, "--body", "payload",
		"--cache", "no-cache", "--response-type", "json", "--max-bytes", "2048")
	if len(params) != 8 {
		t.Fatalf("fetch params = %v", params)
	}
	assertJSONEqual(t, params["tab_id"], `"tab-1"`)
	assertJSONEqual(t, params["url"], `"https://example.com/data"`)
	assertJSONEqual(t, params["method"], `"POST"`)
	assertJSONEqual(t, params["headers"], `{"x-test":"yes","x-count":2}`)
	assertJSONEqual(t, params["body"], `"payload"`)
	assertJSONEqual(t, params["cache"], `"no-cache"`)
	assertJSONEqual(t, params["response_type"], `"json"`)
	assertJSONEqual(t, params["max_bytes"], `2048`)
}

func TestBatchArguments(t *testing.T) {
	steps := `[{"action":"click","ref":"e1"},{"action":"fill","ref":"e2","text":"hello"}]`
	params := parseCommand(t, "batch", "tab-1", "--steps", steps,
		"--continue-on-error", "--snapshot-after", "--interactive-only")
	if len(params) != 5 {
		t.Fatalf("batch params = %v", params)
	}
	assertJSONEqual(t, params["tab_id"], `"tab-1"`)
	assertJSONEqual(t, params["steps"], steps)
	assertJSONEqual(t, params["continue_on_error"], `true`)
	assertJSONEqual(t, params["snapshot_after"], `true`)
	assertJSONEqual(t, params["interactive_only"], `true`)

	positional := parseCommand(t, "batch", "tab-1", steps)
	assertJSONEqual(t, positional["steps"], steps)
}

func TestBatchAcceptsRepeatedStepObjects(t *testing.T) {
	params := parseCommand(t, "batch", "tab-1", "--steps", `{"action":"click","ref":"e1"}`,
		"--steps", `{"action":"press_key","key":"Enter"}`)
	assertJSONEqual(t, params["steps"], `[{"action":"click","ref":"e1"},{"action":"press_key","key":"Enter"}]`)
}

func TestBatchRejectsNonObjectSteps(t *testing.T) {
	_, err := parseCommandArgs("batch", "tab-1", "--steps", `["click"]`)
	if err == nil || !strings.Contains(err.Error(), "objects") {
		t.Fatalf("non-object steps error = %v", err)
	}
}

func TestBatchStepValidation(t *testing.T) {
	for _, test := range []struct {
		name, steps, want string
	}{
		{"empty array", `[]`, "non-empty"},
		{"missing action", `[{"ref":"e1"}]`, "missing action"},
		{"null action", `[{"action":null,"ref":"e1"}]`, "missing action"},
		{"non-string action", `[{"action":1,"ref":"e1"}]`, "action must be a string"},
		{"unknown action", `[{"action":"press","key":"Enter"}]`, "action must be one of"},
		{"invalid array JSON", `[{"action":"click"`, "JSON array of objects"},
		{"invalid object JSON", `{"action":"click"`, "JSON object"},
	} {
		t.Run(test.name, func(t *testing.T) {
			_, err := parseCommandArgs("batch", "tab-1", "--steps", test.steps)
			if err == nil || !strings.Contains(err.Error(), test.want) {
				t.Fatalf("steps %s error = %v, want %q", test.steps, err, test.want)
			}
		})
	}
	if _, err := parseCommandArgs("batch", "tab-1"); err == nil || !strings.Contains(err.Error(), "missing --steps") {
		t.Fatalf("missing steps error = %v", err)
	}
}

func TestBatchRejectsInvalidStepsCleanly(t *testing.T) {
	for _, test := range []struct {
		name string
		args []string
		want string
	}{
		{"missing steps", []string{"batch", "tab-1"}, "missing --steps"},
		{"missing action", []string{"batch", "tab-1", "--steps", `[{"ref":"e1"}]`}, "missing action"},
		{"invalid JSON", []string{"batch", "tab-1", "--steps", `[{"action":"click"`}, "JSON array of objects"},
	} {
		t.Run(test.name, func(t *testing.T) {
			var out, stderr bytes.Buffer
			args := append([]string{"--no-cache"}, test.args...)
			if code := Run(context.Background(), args, strings.NewReader(""), &out, &stderr); code != 2 {
				t.Fatalf("%v exit = %d, want 2 (usage/invalid_params); stdout = %s, stderr = %s", args, code, &out, &stderr)
			}
			if out.Len() != 0 || !strings.Contains(stderr.String(), test.want) || strings.Contains(stderr.String(), "panic") {
				t.Fatalf("%v stdout = %q, stderr = %q, want clean error containing %q", args, out.String(), stderr.String(), test.want)
			}
		})
	}
}

func TestReleaseOpenAndSnapshotArguments(t *testing.T) {
	release := parseCommand(t, "release", "tab-1")
	if len(release) != 1 {
		t.Fatalf("release params = %v", release)
	}
	assertJSONEqual(t, release["tab_id"], `"tab-1"`)

	open := parseCommand(t, "open", "https://example.com", "--block-media")
	if len(open) != 2 {
		t.Fatalf("open params = %v", open)
	}
	assertJSONEqual(t, open["url"], `"https://example.com"`)
	assertJSONEqual(t, open["block_media"], `true`)

	snapshot := parseCommand(t, "snapshot", "tab-1", "--format", "compact", "--max-nodes", "250")
	if len(snapshot) != 3 {
		t.Fatalf("snapshot params = %v", snapshot)
	}
	assertJSONEqual(t, snapshot["tab_id"], `"tab-1"`)
	assertJSONEqual(t, snapshot["format"], `"compact"`)
	assertJSONEqual(t, snapshot["max_nodes"], `250`)
}

func TestUsageListsOptimalCommands(t *testing.T) {
	var out bytes.Buffer
	usage(&out)
	for _, command := range []string{"extract", "fetch", "batch", "release"} {
		if !strings.Contains(out.String(), command) {
			t.Fatalf("usage output does not mention %q:\n%s", command, out.String())
		}
	}
}

func TestOptimalCLIRoundTrips(t *testing.T) {
	runtime := testserver.Runtime(t)
	var mu sync.Mutex
	var requests []testserver.Request
	socket := testserver.Start(t, runtime, "aaaaaaaa", "example", func(r testserver.Request) (any, *protocol.Error) {
		if r.Method == "auth" {
			if r.String("token") == "job-token" {
				return map[string]bool{"ok": true}, nil
			}
			return nil, &protocol.Error{Code: -32000, Message: "bad token"}
		}
		mu.Lock()
		requests = append(requests, r)
		mu.Unlock()
		if r.String("session_id") != "job" {
			return nil, &protocol.Error{Code: -32602, Message: "missing session"}
		}
		switch r.Method {
		case "page.extract", "page.fetch", "input.batch", "tab.release", "tab.open", "page.snapshot":
			return map[string]bool{"ok": true}, nil
		}
		return nil, &protocol.Error{Code: -32602, Message: "unexpected browser request"}
	})

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	invoke := func(args ...string) {
		t.Helper()
		var out, stderr bytes.Buffer
		if code := Run(ctx, args, strings.NewReader(""), &out, &stderr); code != 0 || stderr.Len() != 0 {
			t.Fatalf("%v exit = %d, stdout = %s, stderr = %s", args, code, &out, &stderr)
		}
		if strings.TrimSpace(out.String()) != `{"ok":true}` {
			t.Fatalf("%v output = %q", args, out.String())
		}
	}
	prefix := []string{"--no-cache", "--session", "job", "--token", "job-token", "--socket", socket, "--json"}
	command := func(args ...string) {
		invoke(append(append([]string{}, prefix...), args...)...)
	}

	command("extract", "tab-1", "--mode", "text", "--max-chars", "100")
	command("fetch", "tab-1", "https://example.com/data", "--headers", `{"x-test":"yes"}`, "--cache", "force-cache", "--response-type", "headers_only")
	steps := `[{"action":"click","ref":"e1"},{"action":"press_key","key":"Enter"}]`
	command("batch", "tab-1", "--steps", steps, "--snapshot-after")
	command("release", "tab-1")
	command("open", "https://example.com", "--block-media")
	command("snapshot", "tab-1", "--format", "compact", "--max-nodes", "50")

	mu.Lock()
	defer mu.Unlock()
	var methods []string
	for _, request := range requests {
		methods = append(methods, request.Method)
	}
	wantMethods := []string{"page.extract", "page.fetch", "input.batch", "tab.release", "tab.open", "page.snapshot"}
	if !reflect.DeepEqual(methods, wantMethods) {
		t.Fatalf("browser methods = %v, want %v", methods, wantMethods)
	}
	extract, fetch, batch, release, open, snapshot := requests[0], requests[1], requests[2], requests[3], requests[4], requests[5]
	if extract.String("tab_id") != "tab-1" || extract.String("mode") != "text" {
		t.Fatalf("extract params = %v", extract.Params)
	}
	var maxChars int
	if err := json.Unmarshal(extract.Params["max_chars"], &maxChars); err != nil || maxChars != 100 {
		t.Fatalf("extract max_chars = %s, %v", extract.Params["max_chars"], err)
	}
	if fetch.String("url") != "https://example.com/data" || fetch.String("cache") != "force-cache" || fetch.String("response_type") != "headers_only" {
		t.Fatalf("fetch params = %v", fetch.Params)
	}
	var headers map[string]string
	if err := json.Unmarshal(fetch.Params["headers"], &headers); err != nil || !reflect.DeepEqual(headers, map[string]string{"x-test": "yes"}) {
		t.Fatalf("fetch headers = %s, %v", fetch.Params["headers"], err)
	}
	var parsedSteps []map[string]string
	if err := json.Unmarshal(batch.Params["steps"], &parsedSteps); err != nil || len(parsedSteps) != 2 ||
		parsedSteps[0]["action"] != "click" || parsedSteps[1]["key"] != "Enter" {
		t.Fatalf("batch steps = %s, %v", batch.Params["steps"], err)
	}
	var snapshotAfter, blockMedia bool
	if err := json.Unmarshal(batch.Params["snapshot_after"], &snapshotAfter); err != nil || !snapshotAfter {
		t.Fatalf("batch snapshot_after = %s, %v", batch.Params["snapshot_after"], err)
	}
	if err := json.Unmarshal(open.Params["block_media"], &blockMedia); err != nil || !blockMedia {
		t.Fatalf("open block_media = %s, %v", open.Params["block_media"], err)
	}
	if release.String("tab_id") != "tab-1" || snapshot.String("format") != "compact" {
		t.Fatalf("release/snapshot params = %v / %v", release.Params, snapshot.Params)
	}
	var maxNodes int
	if err := json.Unmarshal(snapshot.Params["max_nodes"], &maxNodes); err != nil || maxNodes != 50 {
		t.Fatalf("snapshot max_nodes = %s, %v", snapshot.Params["max_nodes"], err)
	}
}

func setIsolatedCacheDir(t *testing.T, dir string) string {
	t.Helper()
	t.Setenv("STRATACAT_AGENT_PROFILE", "test-shell")
	switch runtime.GOOS {
	case "windows":
		t.Setenv("LocalAppData", dir)
	case "darwin":
		t.Setenv("HOME", dir)
		if err := os.MkdirAll(filepath.Join(dir, "Library", "Caches"), 0700); err != nil {
			t.Fatal(err)
		}
	default:
		t.Setenv("XDG_CACHE_HOME", dir)
	}
	sessionDir, err := sessionDirectoryForKey("")
	if err != nil {
		t.Fatal(err)
	}
	return sessionDir
}

func TestSessionCache(t *testing.T) {
	setIsolatedCacheDir(t, t.TempDir())
	t.Setenv("BRANDBROWSER_AGENT_SOCK", "")
	t.Setenv("STRATACAT_AGENT_SOCK", "")
	firstSocket := "/first.sock"
	secondSocket := "/second.sock"
	if runtime.GOOS == "windows" {
		firstSocket = "127.0.0.1:41001"
		secondSocket = "127.0.0.1:41002"
	}
	first := cachedSession{SessionHandle: browser.SessionHandle{ID: "first", Token: "token-1"}, Brand: "Alpha", Socket: firstSocket}
	second := cachedSession{SessionHandle: browser.SessionHandle{ID: "second", Token: "token-2"}, Brand: "Beta", Socket: secondSocket}
	for _, handle := range []cachedSession{first, second} {
		if err := saveSession("", handle); err != nil {
			t.Fatal(err)
		}
	}
	// Multiple cached brands require --brand or --session disambiguation.
	var ambig options
	if err := ambig.useCachedSession(io.Discard); err == nil || !strings.Contains(err.Error(), "multiple cached sessions") {
		t.Fatalf("expected multiple cached sessions ambiguity error, got: %+v, %v", ambig, err)
	}
	// Selecting by --brand picks the right cached session.
	byBrand := options{brand: "Alpha"}
	if err := byBrand.useCachedSession(io.Discard); err != nil || byBrand.session != first.SessionHandle || byBrand.target.Socket != first.Socket {
		t.Fatalf("brand cache selection failed: %+v, %v", byBrand, err)
	}
	// Clearing Alpha leaves Beta as the sole session (auto-selected without --brand).
	if err := clearSession("", first.ID, first.Socket); err != nil {
		t.Fatal(err)
	}
	var opts options
	if err := opts.useCachedSession(io.Discard); err != nil || opts.session != second.SessionHandle || opts.target.Socket != second.Socket {
		t.Fatalf("cached handle selection failed: %+v, %v", opts, err)
	}
	// Clearing Beta leaves no sessions.
	if err := clearSession("", second.ID, second.Socket); err != nil {
		t.Fatal(err)
	}
	opts = options{}
	if err := opts.useCachedSession(io.Discard); err != nil || opts.session.ID != "" {
		t.Fatalf("stopped session was restored: %+v, %v", opts, err)
	}
}

func TestSessionCacheShellIsolationAndEnvConflict(t *testing.T) {
	setIsolatedCacheDir(t, t.TempDir())
	t.Setenv("BRANDBROWSER_AGENT_SOCK", "")
	t.Setenv("STRATACAT_AGENT_SOCK", "")
	sock := "/shell.sock"
	if runtime.GOOS == "windows" {
		sock = "127.0.0.1:41009"
	}
	if err := saveSession("shell-a", cachedSession{
		SessionHandle: browser.SessionHandle{ID: "sess-a", Token: "tok-a"},
		Brand:         "BrandA",
		Socket:        sock,
	}); err != nil {
		t.Fatal(err)
	}
	if err := saveSession("shell-b", cachedSession{
		SessionHandle: browser.SessionHandle{ID: "sess-b", Token: "tok-b"},
		Brand:         "BrandB",
		Socket:        sock,
	}); err != nil {
		t.Fatal(err)
	}

	optsA := options{cacheKey: "shell-a"}
	if err := optsA.useCachedSession(io.Discard); err != nil || optsA.session.ID != "sess-a" {
		t.Fatalf("shell-a isolation failed: %+v, %v", optsA, err)
	}
	optsB := options{cacheKey: "shell-b"}
	if err := optsB.useCachedSession(io.Discard); err != nil || optsB.session.ID != "sess-b" {
		t.Fatalf("shell-b isolation failed: %+v, %v", optsB, err)
	}

	// #54: env STRATACAT_SESSION disagreeing with cache emits a clear warning.
	var warn bytes.Buffer
	conflict := options{
		cacheKey:   "shell-a",
		envSession: true,
		session:    browser.SessionHandle{ID: "env-other", Token: "env-tok"},
	}
	if err := conflict.useCachedSession(&warn); err != nil {
		t.Fatalf("conflict resolution returned unexpected error: %v", err)
	}
	if !strings.Contains(warn.String(), "warning: STRATACAT_SESSION") {
		t.Fatalf("expected env-vs-cache warning, got: %q", warn.String())
	}
	if conflict.session.ID != "env-other" {
		t.Fatalf("env session should take precedence, got %q", conflict.session.ID)
	}

	// forgetCachedSessions removes only matching brand or all.
	removed, err := forgetCachedSessions("shell-a", "BrandA", false)
	if err != nil || removed != 1 {
		t.Fatalf("forget BrandA = %d, %v", removed, err)
	}
	remaining, _, err := listCachedSessions("shell-a")
	if err != nil || len(remaining) != 0 {
		t.Fatalf("shell-a remaining = %+v, %v", remaining, err)
	}
	remainingB, _, err := listCachedSessions("shell-b")
	if err != nil || len(remainingB) != 1 {
		t.Fatalf("shell-b should be unaffected: %+v, %v", remainingB, err)
	}
}

func TestCLISessionRoundTrips(t *testing.T) {
	runtimeDir := testserver.Runtime(t)
	cache := t.TempDir()
	if runtime.GOOS == "windows" {
		// On Windows both discovery and session cache resolve under %LocalAppData%.
		cache = runtimeDir
	}
	cacheDir := setIsolatedCacheDir(t, cache)
	cachePath := filepath.Join(cacheDir, brandCacheFilename("Example"))
	t.Setenv("BRANDBROWSER_SESSION", "")
	t.Setenv("BRANDBROWSER_SESSION_TOKEN", "")
	t.Setenv("STRATACAT_SESSION", "")
	t.Setenv("STRATACAT_SESSION_TOKEN", "")

	var mu sync.Mutex
	var auth []string
	var methods []string
	socket := testserver.Start(t, runtimeDir, "aaaaaaaa", "example", func(r testserver.Request) (any, *protocol.Error) {
		mu.Lock()
		defer mu.Unlock()
		methods = append(methods, r.Method)
		if r.Method == "auth" {
			auth = append(auth, r.String("token"))
			return map[string]bool{"ok": true}, nil
		}
		if r.Method == "session.start" && r.String("brand") == "Example" {
			return map[string]string{"session_id": "job", "session_token": "job-token"}, nil
		}
		if r.String("session_id") != "job" {
			return nil, &protocol.Error{Code: -32602, Message: "missing session"}
		}
		switch r.Method {
		case "input.click":
			if r.String("ref") == "e7" && r.String("tab_id") == "tab-1" {
				return map[string]string{"outcome": "clicked"}, nil
			}
		case "file.upload":
			var paths []string
			if err := json.Unmarshal(r.Params["paths"], &paths); err == nil &&
				reflect.DeepEqual(paths, []string{"nested/a,b.txt", "file.txt"}) && r.String("ref") == "e8" {
				return map[string]string{"outcome": "uploaded"}, nil
			}
		case "page.screenshot":
			return map[string]string{"mime_type": "image/webp", "data_base64": "V0VCUA=="}, nil
		case "session.stop":
			return map[string]bool{"ok": true}, nil
		}
		return nil, &protocol.Error{Code: -32602, Message: "unexpected browser request"}
	})

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	invoke := func(args ...string) string {
		t.Helper()
		var out, stderr bytes.Buffer
		if code := Run(ctx, args, strings.NewReader(""), &out, &stderr); code != 0 || stderr.Len() != 0 {
			t.Fatalf("%v exit = %d, stderr = %s", args, code, &stderr)
		}
		return out.String()
	}
	discovered := invoke("discover", "--profile", "example", "--json")
	if !strings.Contains(discovered, socket) || strings.Contains(discovered, "bootstrap-token") {
		t.Fatalf("unexpected discover output: %s", discovered)
	}
	started := invoke("--profile", "example", "session", "start", "Example")
	if strings.Contains(started, "job-token") || strings.Contains(started, "session_token") {
		t.Fatalf("session start leaked session_token without --show-token: %s", started)
	}
	if !strings.Contains(started, `"session_id": "job"`) {
		t.Fatalf("missing session_id in session start output: %s", started)
	}
	stat, err := os.Stat(cachePath)
	if err != nil {
		t.Fatal(err)
	}
	if runtime.GOOS != "windows" && stat.Mode().Perm() != 0600 {
		t.Fatalf("cache permissions = %04o", stat.Mode().Perm())
	}
	if got := invoke("click", "tab-1", "e7", "--json"); got != "{\"outcome\":\"clicked\"}\n" {
		t.Fatalf("click output = %q", got)
	}
	if got := invoke("upload", "--tab", "tab-1", "e8", "--path", "nested/a,b.txt", "--path=file.txt", "--json"); got != "{\"outcome\":\"uploaded\"}\n" {
		t.Fatalf("upload output = %q", got)
	}
	image := filepath.Join(cache, "shot.webp")
	invoke("screenshot", "tab-1", "-o", image)
	data, err := os.ReadFile(image)
	if err != nil || string(data) != "WEBP" {
		t.Fatalf("screenshot file = %q, %v", data, err)
	}
	invoke("session", "stop")
	if _, err := os.Stat(cachePath); !os.IsNotExist(err) {
		t.Fatalf("session cache survived stop: %v", err)
	}
	shown := invoke("--profile", "example", "--no-cache", "--show-token", "session", "start", "Example")
	if !strings.Contains(shown, "job-token") {
		t.Fatalf("--show-token should include session_token: %s", shown)
	}

	mu.Lock()
	defer mu.Unlock()
	wantAuth := []string{"bootstrap-token", "job-token", "job-token", "job-token", "job-token", "bootstrap-token"}
	if !reflect.DeepEqual(auth, wantAuth) {
		t.Fatalf("auth = %v, want %v", auth, wantAuth)
	}
	wantMethods := []string{"auth", "session.start", "auth", "input.click", "auth", "file.upload", "auth",
		"page.screenshot", "auth", "session.stop", "auth", "session.start"}
	if !reflect.DeepEqual(methods, wantMethods) {
		t.Fatalf("browser methods = %v, want %v", methods, wantMethods)
	}
}

func TestHelpPrintsOnceAndStructuredExitCodes(t *testing.T) {
	for _, args := range [][]string{
		{"--help"},
		{"handoff", "--help"},
		{"session", "--help"},
	} {
		var out, stderr bytes.Buffer
		if code := Run(context.Background(), args, strings.NewReader(""), &out, &stderr); code != 0 {
			t.Fatalf("%v exit = %d, stderr = %s", args, code, stderr.String())
		}
		if stderr.Len() != 0 {
			t.Fatalf("%v wrote unexpected stderr: %q", args, stderr.String())
		}
		if count := strings.Count(out.String(), "Usage"); count != 1 {
			t.Fatalf("%v printed Usage %d times, want 1:\n%s", args, count, out.String())
		}
	}

	runtimeDir := testserver.Runtime(t)
	socket := testserver.Start(t, runtimeDir, "bbbbbbbb", "codes", func(r testserver.Request) (any, *protocol.Error) {
		if r.Method == "auth" {
			return map[string]bool{"ok": true}, nil
		}
		code := r.String("tab_id")
		meta := browser.LookupErrorMeta(code)
		raw, _ := json.Marshal(map[string]any{
			"agent_code": code,
			"retryable":  meta.Retryable,
			"hint":       meta.Hint,
		})
		return nil, &protocol.Error{Code: meta.RPCCode, Message: "simulated " + code, Data: raw}
	})

	cases := []struct {
		code     string
		wantExit int
	}{
		{"invalid_params", 2},
		{"invalid_token", 3},
		{"origin_not_allowed", 4},
		{"dialog_pending", 5},
		{"timeout", 6},
		{"handoff_pending", 7},
	}
	for _, tc := range cases {
		var out, stderr bytes.Buffer
		args := []string{"--no-cache", "--session", "job", "--token", "tok", "--socket", socket, "--json", "click", tc.code, "@f0e1"}
		gotExit := Run(context.Background(), args, strings.NewReader(""), &out, &stderr)
		if gotExit != tc.wantExit {
			t.Fatalf("code %q exit = %d, want %d; stderr=%s", tc.code, gotExit, tc.wantExit, stderr.String())
		}
		var payload struct {
			Error browser.StructuredError `json:"error"`
		}
		if err := json.Unmarshal(stderr.Bytes(), &payload); err != nil {
			t.Fatalf("code %q stderr not valid JSON: %q (%v)", tc.code, stderr.String(), err)
		}
		if payload.Error.Code != tc.code {
			t.Fatalf("code %q structured code = %q", tc.code, payload.Error.Code)
		}
	}

	// Regression: --json with no subcommand must emit pure JSON on stderr without plain-text usage prefix.
	var emptyOut, emptyErr bytes.Buffer
	if code := Run(context.Background(), []string{"--json"}, strings.NewReader(""), &emptyOut, &emptyErr); code != 2 {
		t.Fatalf("--json with no subcommand exit = %d, want 2", code)
	}
	var missingPayload struct {
		Error browser.StructuredError `json:"error"`
	}
	if err := json.Unmarshal(emptyErr.Bytes(), &missingPayload); err != nil || missingPayload.Error.Code != "invalid_params" {
		t.Fatalf("--json empty subcommand stderr not clean JSON: %q (%v)", emptyErr.String(), err)
	}
}

func TestVersionDoctorAndSessionListForget(t *testing.T) {
	runtimeDir := testserver.Runtime(t)
	cache := t.TempDir()
	if runtime.GOOS == "windows" {
		cache = runtimeDir
	}
	setIsolatedCacheDir(t, cache)
	t.Setenv("STRATACAT_SESSION", "")
	t.Setenv("STRATACAT_SESSION_TOKEN", "")

	socket := testserver.Start(t, runtimeDir, "dddddddd", "docprof", func(r testserver.Request) (any, *protocol.Error) {
		switch r.Method {
		case "auth":
			return map[string]any{"ok": true}, nil
		case "brands.list":
			return map[string]any{"brands": []map[string]any{{"name": "BrandOne", "uuid": "u-1"}}}, nil
		case "session.status":
			return map[string]any{"status": "active"}, nil
		}
		return nil, &protocol.Error{Code: -32601, Message: "unexpected method " + r.Method}
	})

	if err := saveSession("", cachedSession{
		SessionHandle: browser.SessionHandle{ID: "s-1", Token: "t-1"},
		Brand:         "BrandOne",
		Socket:        socket,
	}); err != nil {
		t.Fatal(err)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	// version --json
	var verOut, verErr bytes.Buffer
	if code := Run(ctx, []string{"version", "--json"}, strings.NewReader(""), &verOut, &verErr); code != 0 {
		t.Fatalf("version --json exit = %d, stderr = %s", code, verErr.String())
	}
	var verPayload map[string]any
	if err := json.Unmarshal(verOut.Bytes(), &verPayload); err != nil || verPayload["client_version"] == "" {
		t.Fatalf("version --json output = %s (%v)", verOut.String(), err)
	}

	// doctor --json
	var docOut, docErr bytes.Buffer
	if code := Run(ctx, []string{"doctor", "--json"}, strings.NewReader(""), &docOut, &docErr); code != 0 {
		t.Fatalf("doctor --json exit = %d, stderr = %s", code, docErr.String())
	}
	var docPayload struct {
		AgentReachable bool  `json:"agent_reachable"`
		Brands         []any `json:"brands"`
		CachedSessions []any `json:"cached_sessions"`
	}
	if err := json.Unmarshal(docOut.Bytes(), &docPayload); err != nil || !docPayload.AgentReachable || len(docPayload.Brands) != 1 || len(docPayload.CachedSessions) != 1 {
		t.Fatalf("doctor --json = %+v (raw=%s, err=%v)", docPayload, docOut.String(), err)
	}

	// session list
	var listOut, listErr bytes.Buffer
	if code := Run(ctx, []string{"session", "list", "--json"}, strings.NewReader(""), &listOut, &listErr); code != 0 {
		t.Fatalf("session list exit = %d, stderr = %s", code, listErr.String())
	}
	var listPayload struct {
		Sessions []struct {
			Brand  string `json:"brand"`
			Live   bool   `json:"live"`
			Status string `json:"status"`
		} `json:"sessions"`
	}
	if err := json.Unmarshal(listOut.Bytes(), &listPayload); err != nil || len(listPayload.Sessions) != 1 || !listPayload.Sessions[0].Live || listPayload.Sessions[0].Brand != "BrandOne" {
		t.Fatalf("session list = %+v (raw=%s, err=%v)", listPayload, listOut.String(), err)
	}

	// session forget --all
	var forgetOut, forgetErr bytes.Buffer
	if code := Run(ctx, []string{"session", "forget", "--all", "--json"}, strings.NewReader(""), &forgetOut, &forgetErr); code != 0 {
		t.Fatalf("session forget exit = %d, stderr = %s", code, forgetErr.String())
	}
	remaining, _, err := listCachedSessions("")
	if err != nil || len(remaining) != 0 {
		t.Fatalf("expected empty cache after forget --all, got %+v (%v)", remaining, err)
	}
}

func TestWave4CLIArguments(t *testing.T) {
	findParams := parseCommand(t, "find", "tab-1", "--text", "Sign in", "--role", "button", "--limit", "5")
	assertJSONEqual(t, findParams["tab_id"], `"tab-1"`)
	assertJSONEqual(t, findParams["text"], `"Sign in"`)
	assertJSONEqual(t, findParams["role"], `"button"`)
	assertJSONEqual(t, findParams["limit"], `5`)

	netParams := parseCommand(t, "network log", "tab-1", "--filter", `{"url_glob":"*/api/*"}`, "--max-entries", "25")
	assertJSONEqual(t, netParams["tab_id"], `"tab-1"`)
	assertJSONEqual(t, netParams["filter"], `{"url_glob":"*/api/*"}`)
	assertJSONEqual(t, netParams["max_entries"], `25`)

	consoleParams := parseCommand(t, "console", "tab-1", "--levels", "error", "--max-entries", "20")
	assertJSONEqual(t, consoleParams["tab_id"], `"tab-1"`)
	assertJSONEqual(t, consoleParams["levels"], `["error"]`)
	assertJSONEqual(t, consoleParams["max_entries"], `20`)

	// Regression (#11): distinct punctuation brands must not collide on cache filename.
	if brandCacheFilename("Acme.1") == brandCacheFilename("Acme-1") {
		t.Fatalf("brandCacheFilename collision between Acme.1 and Acme-1: %q", brandCacheFilename("Acme.1"))
	}
}
