package cli

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"brandbrowser-agent/internal/browser"
	"brandbrowser-agent/internal/client"
	"brandbrowser-agent/internal/protocol"
	"brandbrowser-agent/internal/testserver"
)

func TestUploadArguments(t *testing.T) {
	tool, _ := browser.Lookup("upload_file")
	fs := flag.NewFlagSet("upload", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	args := []string{"--tab", "tab", "e8", "--path", `["literal-file"]`, "--paths", `["another,file"]`}
	params, _, err := commandArgs(fs, args, commands["upload"], tool, nil, nil)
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
	params, _, err := commandArgs(fs, args, cmd, tool, nil, nil)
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
		{"observe", "observe", "page.observe"},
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
	params := parseCommand(t, "extract", "tab-1", "--mode", "markdown", "--format", "compact", "--frames", "allowed", "--scope-ref", "e12", "--max-chars", "4096")
	if len(params) != 6 {
		t.Fatalf("extract params = %v", params)
	}
	assertJSONEqual(t, params["tab_id"], `"tab-1"`)
	assertJSONEqual(t, params["mode"], `"markdown"`)
	assertJSONEqual(t, params["format"], `"compact"`)
	assertJSONEqual(t, params["frames"], `"allowed"`)
	assertJSONEqual(t, params["scope_ref"], `"e12"`)
	assertJSONEqual(t, params["max_chars"], `4096`)
}

func TestObserveAndProtocol13Arguments(t *testing.T) {
	observe := parseCommand(t, "observe", "tab-1", "--max-actions", "40", "--max-bytes", "4096", "--include-images=false")
	if len(observe) != 4 {
		t.Fatalf("observe params = %v", observe)
	}
	assertJSONEqual(t, observe["tab_id"], `"tab-1"`)
	assertJSONEqual(t, observe["max_actions"], `40`)
	assertJSONEqual(t, observe["max_bytes"], `4096`)
	assertJSONEqual(t, observe["include_images"], `false`)

	screenshot := parseCommand(t, "screenshot", "tab-1", "--padding", "12")
	assertJSONEqual(t, screenshot["padding"], `12`)
	click := parseCommand(t, "click", "tab-1", "@e1", "--settle", "none", "--settle-ms", "0")
	assertJSONEqual(t, click["settle"], `"none"`)
	assertJSONEqual(t, click["settle_ms"], `0`)
	upload := parseCommand(t, "upload", "tab-1", "@e2", "--path", "a.txt", "--settle", "auto", "--settle-ms", "25")
	assertJSONEqual(t, upload["settle"], `"auto"`)
	assertJSONEqual(t, upload["settle_ms"], `25`)
	batch := parseCommand(t, "batch", "tab-1", "--steps", `[{"action":"set","ref":"@e1","checked":true,"if_ok":true}]`, "--settle", "none", "--settle-ms", "0")
	assertJSONEqual(t, batch["settle"], `"none"`)
	assertJSONEqual(t, batch["settle_ms"], `0`)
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
	for _, command := range []string{"extract", "observe", "fetch", "batch", "release"} {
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

func TestResolveCacheKeyExactPrecedence(t *testing.T) {
	t.Setenv("STRATACAT_AGENT_PROFILE", "")
	t.Setenv("XDG_RUNTIME_DIR", "")
	t.Setenv("DISPLAY", "")
	if got, want := resolveCacheKey(""), "ppid-"+strconv.Itoa(os.Getppid()); got != want {
		t.Fatalf("fallback cache key = %q, want %q", got, want)
	}

	t.Setenv("DISPLAY", ":42")
	if got := resolveCacheKey(""); got != sanitizeCacheSegment(":42") {
		t.Fatalf("DISPLAY cache key = %q", got)
	}
	t.Setenv("XDG_RUNTIME_DIR", "/run/user/1000")
	if got := resolveCacheKey(""); got != sanitizeCacheSegment("/run/user/1000") {
		t.Fatalf("XDG_RUNTIME_DIR cache key = %q", got)
	}
	t.Setenv("STRATACAT_AGENT_PROFILE", "Bot Profile")
	if got := resolveCacheKey(""); got != sanitizeCacheSegment("Bot Profile") {
		t.Fatalf("profile cache key = %q", got)
	}
	if got := resolveCacheKey("Explicit Key"); got != sanitizeCacheSegment("Explicit Key") {
		t.Fatalf("explicit cache key = %q", got)
	}
}

func TestYAMLBrandParserSubsetAndJSONFallback(t *testing.T) {
	raw := []byte(`# fleet comment
brands:
  - name: Existing Brand # inline comment
    color: red
    agent:
      enabled: true
      max_sessions: 2
      navigate_allow:
        - "https://*.example.com" # quoted comment
        - 'https://portal.example.com'
    locale:
      timezone: America/New_York
  - name: "Quoted: Brand"
    color: '#2266aa'
    agent: {enabled: false, max_sessions: 3, default_ttl_s: 900}
`)
	specs, err := parseBrandApplySpecs(raw)
	if err != nil {
		t.Fatalf("parse YAML brands: %v", err)
	}
	if len(specs) != 2 {
		t.Fatalf("spec count = %d", len(specs))
	}
	first := specs[0]
	if first["name"] != "Existing Brand" || first["color"] != "red" {
		t.Fatalf("first spec = %#v", first)
	}
	agent, ok := first["agent"].(map[string]any)
	if !ok || agent["enabled"] != true || agent["max_sessions"] != int64(2) {
		t.Fatalf("agent mapping = %#v", first["agent"])
	}
	allow, ok := agent["navigate_allow"].([]any)
	if !ok || len(allow) != 2 || allow[0] != "https://*.example.com" || allow[1] != "https://portal.example.com" {
		t.Fatalf("navigate_allow = %#v", agent["navigate_allow"])
	}
	second := specs[1]
	if second["name"] != "Quoted: Brand" || second["color"] != "#2266aa" {
		t.Fatalf("second spec = %#v", second)
	}
	secondAgent := second["agent"].(map[string]any)
	if secondAgent["enabled"] != false || secondAgent["max_sessions"] != int64(3) || secondAgent["default_ttl_s"] != int64(900) {
		t.Fatalf("flow mapping = %#v", secondAgent)
	}

	jsonSpecs, err := parseBrandApplySpecs([]byte(`{"brands":[{"name":"JSON Brand","agent":{"enabled":true,"max_sessions":4}}]}`))
	if err != nil || len(jsonSpecs) != 1 || jsonSpecs[0]["name"] != "JSON Brand" {
		t.Fatalf("JSON fallback specs = %#v, %v", jsonSpecs, err)
	}

	sameIndent, err := parseYAMLDocument([]byte(`brands:
- name: Compact Indent
  agent:
    enabled: true
`))
	if err != nil {
		t.Fatalf("same-indent sequence parse: %v", err)
	}
	root := sameIndent.(map[string]any)
	compact := root["brands"].([]any)[0].(map[string]any)
	if compact["name"] != "Compact Indent" {
		t.Fatalf("same-indent sequence result = %#v", sameIndent)
	}
}

func TestBrandUpdateShorthandPatchFlags(t *testing.T) {
	runtimeDir := testserver.Runtime(t)
	t.Setenv("STRATACAT_SESSION", "")
	t.Setenv("STRATACAT_SESSION_TOKEN", "")
	const mgmtTok = "brand-update-mgmt-token-test"
	t.Setenv("STRATACAT_MANAGEMENT_TOKEN", mgmtTok)

	type updateCall struct {
		brand string
		patch map[string]any
	}
	var mu sync.Mutex
	var updates []updateCall
	socket := testserver.Start(t, runtimeDir, "brandupd", "updateprof", func(r testserver.Request) (any, *protocol.Error) {
		mu.Lock()
		defer mu.Unlock()
		switch r.Method {
		case "auth":
			if r.String("token") != mgmtTok {
				return nil, &protocol.Error{Code: -32001, Message: "bad token"}
			}
			return map[string]bool{"ok": true}, nil
		case "brand.update":
			var patch map[string]any
			if err := json.Unmarshal(r.Params["patch"], &patch); err != nil {
				return nil, &protocol.Error{Code: -32602, Message: "bad patch"}
			}
			updates = append(updates, updateCall{brand: r.String("brand"), patch: patch})
			return map[string]any{"ok": true, "echo": mgmtTok}, nil
		}
		return nil, &protocol.Error{Code: -32601, Message: "unexpected " + r.Method}
	})

	patchFile := filepath.Join(t.TempDir(), "brand-patch.json")
	fileSpec := `{"agent":{"enabled":true,"navigate_allow":["https://file.example"]},"file_only":"keep","icon":"file-icon"}`
	if err := os.WriteFile(patchFile, []byte(fileSpec), 0600); err != nil {
		t.Fatal(err)
	}

	cases := []struct {
		name      string
		args      []string
		wantBrand string
		wantPatch map[string]any
	}{
		{
			name:      "agent after positional brand",
			args:      []string{"brand", "update", "Beta", "--agent", `{"enabled":true,"max_sessions":4}`},
			wantBrand: "Beta",
			wantPatch: map[string]any{"agent": map[string]any{"enabled": true, "max_sessions": float64(4)}},
		},
		{
			name:      "positional brand after agent",
			args:      []string{"brand", "update", "--agent", `{"enabled":false}`, "Beta"},
			wantBrand: "Beta",
			wantPatch: map[string]any{"agent": map[string]any{"enabled": false}},
		},
		{
			name:      "brand flag",
			args:      []string{"brand", "update", "--brand", "Beta", "--agent", `{"enabled":true}`},
			wantBrand: "Beta",
			wantPatch: map[string]any{"agent": map[string]any{"enabled": true}},
		},
		{
			name: "all peer shorthand flags",
			args: []string{"brand", "update", "Beta",
				"--name", "New Name", "--slug", "new-name", "--color", "#123456", "--icon", "A",
				"--archived=false", "--network", `{"route":"direct"}`, "--locale", `{"timezone":"UTC"}`,
				"--privacy", `{"clear_on_exit":true}`, "--provenance-ack", `{"source":"test"}`},
			wantBrand: "Beta",
			wantPatch: map[string]any{
				"name": "New Name", "slug": "new-name", "color": "#123456", "icon": "A", "archived": false,
				"network": map[string]any{"route": "direct"}, "locale": map[string]any{"timezone": "UTC"},
				"privacy": map[string]any{"clear_on_exit": true}, "provenance_ack": map[string]any{"source": "test"},
			},
		},
		{
			name:      "archived true when passed",
			args:      []string{"brand", "update", "Beta", "--archived"},
			wantBrand: "Beta",
			wantPatch: map[string]any{"archived": true},
		},
		{
			name: "patch merges with agent and scalar shorthand",
			args: []string{"brand", "update", "Beta",
				"--patch", `{"agent":{"enabled":true,"navigate_allow":["https://a.example"]},"color":"red","patch_only":true}`,
				"--agent", `{"enabled":false,"max_sessions":2}`, "--color", "#00ff00"},
			wantBrand: "Beta",
			wantPatch: map[string]any{
				"agent":      map[string]any{"enabled": false, "navigate_allow": []any{"https://a.example"}, "max_sessions": float64(2)},
				"color":      "#00ff00",
				"patch_only": true,
			},
		},
		{
			name: "from file merges with shorthand flags",
			args: []string{"brand", "update", "Beta", "--from-file", patchFile,
				"--agent", `{"max_sessions":3}`, "--icon", "cli-icon"},
			wantBrand: "Beta",
			wantPatch: map[string]any{
				"agent":     map[string]any{"enabled": true, "navigate_allow": []any{"https://file.example"}, "max_sessions": float64(3)},
				"file_only": "keep",
				"icon":      "cli-icon",
			},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			mu.Lock()
			before := len(updates)
			mu.Unlock()

			var out, errOut bytes.Buffer
			argv := append([]string{"--socket", socket, "--json"}, tc.args...)
			code := Run(context.Background(), argv, strings.NewReader(""), &out, &errOut)
			if code != 0 {
				t.Fatalf("%v exit %d: %s", argv, code, errOut.String())
			}
			if strings.Contains(out.String(), mgmtTok) {
				t.Fatalf("%v leaked management token in stdout: %s", argv, out.String())
			}

			mu.Lock()
			if len(updates) != before+1 {
				mu.Unlock()
				t.Fatalf("update count = %d, want %d", len(updates), before+1)
			}
			got := updates[len(updates)-1]
			mu.Unlock()
			if got.brand != tc.wantBrand {
				t.Fatalf("brand = %q, want %q", got.brand, tc.wantBrand)
			}
			if !reflect.DeepEqual(got.patch, tc.wantPatch) {
				t.Fatalf("patch = %#v, want %#v", got.patch, tc.wantPatch)
			}
		})
	}
}

func TestBrandUpdateRejectsInvalidPatchInputs(t *testing.T) {
	runtimeDir := testserver.Runtime(t)
	t.Setenv("STRATACAT_SESSION", "")
	t.Setenv("STRATACAT_SESSION_TOKEN", "")
	t.Setenv("STRATACAT_MANAGEMENT_TOKEN", "brand-update-invalid-token")
	missingSocket := filepath.Join(runtimeDir, "missing.sock")

	tmp := t.TempDir()
	badJSONFile := filepath.Join(tmp, "bad-patch.json")
	if err := os.WriteFile(badJSONFile, []byte(`{"color":`), 0600); err != nil {
		t.Fatal(err)
	}
	arrayJSONFile := filepath.Join(tmp, "array-patch.json")
	if err := os.WriteFile(arrayJSONFile, []byte(`[{"color":"red"}]`), 0600); err != nil {
		t.Fatal(err)
	}
	emptyJSONFile := filepath.Join(tmp, "empty-patch.json")
	if err := os.WriteFile(emptyJSONFile, []byte(`{}`), 0600); err != nil {
		t.Fatal(err)
	}
	nullJSONFile := filepath.Join(tmp, "null-patch.json")
	if err := os.WriteFile(nullJSONFile, []byte(`null`), 0600); err != nil {
		t.Fatal(err)
	}

	cases := []struct {
		name         string
		args         []string
		wantMessages []string
	}{
		{"missing brand", []string{"brand", "update", "--agent", `{"enabled":true}`}, []string{"requires <brand>"}},
		{"invalid agent", []string{"brand", "update", "Beta", "--agent", `{"enabled":`}, []string{"--agent"}},
		{"empty agent", []string{"brand", "update", "Beta", "--agent", ""}, []string{"--agent"}},
		{"null agent", []string{"brand", "update", "Beta", "--agent", "null"}, []string{"--agent"}},
		{"invalid network", []string{"brand", "update", "Beta", "--network", `{"route":`}, []string{"--network"}},
		{"invalid locale", []string{"brand", "update", "Beta", "--locale", `{"timezone":`}, []string{"--locale"}},
		{"invalid privacy", []string{"brand", "update", "Beta", "--privacy", `{"clear_on_exit":`}, []string{"--privacy"}},
		{"invalid provenance ack", []string{"brand", "update", "Beta", "--provenance-ack", `{"source":`}, []string{"--provenance-ack"}},
		{"invalid patch", []string{"brand", "update", "Beta", "--patch", `{"color":`}, []string{"--patch"}},
		{"empty patch string", []string{"brand", "update", "Beta", "--patch", ""}, []string{"--patch"}},
		{"empty patch object", []string{"brand", "update", "Beta", "--patch", `{}`}, []string{"--patch", "--agent"}},
		{"empty from-file path", []string{"brand", "update", "Beta", "--from-file", ""}, []string{"--from-file"}},
		{"invalid patch file", []string{"brand", "update", "Beta", "--from-file", badJSONFile}, nil},
		{"array patch file", []string{"brand", "update", "Beta", "--from-file", arrayJSONFile}, nil},
		{"null patch file", []string{"brand", "update", "Beta", "--from-file", nullJSONFile}, nil},
		{"empty patch file", []string{"brand", "update", "Beta", "--from-file", emptyJSONFile}, []string{"--patch", "--from-file"}},
		{"missing patch input", []string{"brand", "update", "Beta"}, []string{"--patch", "--from-file", "--agent", "--archived", "--provenance-ack"}},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var out, errOut bytes.Buffer
			argv := append([]string{"--socket", missingSocket, "--json"}, tc.args...)
			code := Run(context.Background(), argv, strings.NewReader(""), &out, &errOut)
			if code != 2 {
				t.Fatalf("%v exit = %d, want 2; stdout = %s, stderr = %s", argv, code, out.String(), errOut.String())
			}
			var payload struct {
				Error browser.StructuredError `json:"error"`
			}
			if err := json.Unmarshal(errOut.Bytes(), &payload); err != nil {
				t.Fatalf("stderr is not structured JSON: %q (%v)", errOut.String(), err)
			}
			if payload.Error.Code != "invalid_params" {
				t.Fatalf("error code = %q, want invalid_params; stderr = %s", payload.Error.Code, errOut.String())
			}
			for _, want := range tc.wantMessages {
				if !strings.Contains(payload.Error.Message, want) {
					t.Fatalf("error message %q does not contain %q", payload.Error.Message, want)
				}
			}
		})
	}
}

func TestBrandApplyYAMLDiffingAndDryRun(t *testing.T) {
	runtimeDir := testserver.Runtime(t)
	t.Setenv("STRATACAT_SESSION", "")
	t.Setenv("STRATACAT_SESSION_TOKEN", "")
	const mgmtTok = "yaml-mgmt-token-test"
	t.Setenv("STRATACAT_MANAGEMENT_TOKEN", mgmtTok)

	var mu sync.Mutex
	var created []string
	var updatePatches []map[string]any
	socket := testserver.Start(t, runtimeDir, "yaml-diff", "yamlpprof", func(r testserver.Request) (any, *protocol.Error) {
		mu.Lock()
		defer mu.Unlock()
		switch r.Method {
		case "auth":
			if r.String("token") != mgmtTok {
				return nil, &protocol.Error{Code: -32001, Message: "bad token"}
			}
			return map[string]bool{"ok": true}, nil
		case "brands.list":
			return map[string]any{"brands": []map[string]any{
				{"uuid": "u-changed", "name": "Changed Brand", "color": "red", "agent": map[string]any{"enabled": true, "max_sessions": float64(2), "navigate_allow": []any{"https://a.example"}}},
				{"uuid": "u-same", "name": "Same Brand", "color": "blue", "agent": map[string]any{"enabled": true, "max_sessions": float64(4)}},
			}}, nil
		case "brand.create":
			created = append(created, r.String("name"))
			return map[string]bool{"ok": true}, nil
		case "brand.update":
			var patch map[string]any
			if err := json.Unmarshal(r.Params["patch"], &patch); err != nil {
				return nil, &protocol.Error{Code: -32602, Message: "bad patch"}
			}
			updatePatches = append(updatePatches, patch)
			return map[string]bool{"ok": true}, nil
		}
		return nil, &protocol.Error{Code: -32601, Message: "unexpected " + r.Method}
	})

	yamlSpec := `# desired fleet
brands:
  - name: Changed Brand
    color: green
    agent:
      enabled: true
      max_sessions: 3
      navigate_allow:
        - https://a.example
  - name: Same Brand
    color: blue
    agent:
      enabled: true
      max_sessions: 4
  - name: New YAML Brand
    template: directory-smb
`
	specFile := filepath.Join(t.TempDir(), "brands.yaml")
	if err := os.WriteFile(specFile, []byte(yamlSpec), 0600); err != nil {
		t.Fatal(err)
	}

	var out, errOut bytes.Buffer
	code := Run(context.Background(), []string{"--socket", socket, "--json", "brand", "apply", "-f", specFile}, strings.NewReader(""), &out, &errOut)
	if code != 0 {
		t.Fatalf("brand apply YAML exit %d: %s", code, errOut.String())
	}
	var payload struct {
		Created   []string `json:"created"`
		Updated   []string `json:"updated"`
		Unchanged []string `json:"unchanged"`
		DryRun    bool     `json:"dry_run"`
	}
	if err := json.Unmarshal(out.Bytes(), &payload); err != nil {
		t.Fatalf("apply output %s: %v", out.String(), err)
	}
	if !reflect.DeepEqual(payload.Created, []string{"New YAML Brand"}) ||
		!reflect.DeepEqual(payload.Updated, []string{"Changed Brand"}) ||
		!reflect.DeepEqual(payload.Unchanged, []string{"Same Brand"}) || payload.DryRun {
		t.Fatalf("apply report = %+v", payload)
	}
	mu.Lock()
	if !reflect.DeepEqual(created, []string{"New YAML Brand"}) || len(updatePatches) != 1 {
		mu.Unlock()
		t.Fatalf("created=%v updatePatches=%v", created, updatePatches)
	}
	wantPatch := map[string]any{"color": "green", "agent": map[string]any{"max_sessions": float64(3)}}
	if !reflect.DeepEqual(updatePatches[0], wantPatch) {
		mu.Unlock()
		t.Fatalf("update patch = %#v, want %#v", updatePatches[0], wantPatch)
	}
	created = nil
	updatePatches = nil
	mu.Unlock()

	out.Reset()
	errOut.Reset()
	code = Run(context.Background(), []string{"--socket", socket, "--json", "brand", "apply", "-f", specFile, "--dry-run"}, strings.NewReader(""), &out, &errOut)
	if code != 0 {
		t.Fatalf("dry-run exit %d: %s", code, errOut.String())
	}
	if err := json.Unmarshal(out.Bytes(), &payload); err != nil || !payload.DryRun {
		t.Fatalf("dry-run output %s: %v", out.String(), err)
	}
	mu.Lock()
	defer mu.Unlock()
	if len(created) != 0 || len(updatePatches) != 0 {
		t.Fatalf("dry-run mutated brands: created=%v patches=%v", created, updatePatches)
	}
}

func TestStageFileStructuredJSONErrors(t *testing.T) {
	base := t.TempDir()
	root := filepath.Join(base, "root")
	if err := os.Mkdir(root, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "large.txt"), []byte("abc"), 0600); err != nil {
		t.Fatal(err)
	}
	dest := filepath.Join(base, "dest")

	cases := []struct {
		name string
		root string
		path string
		args []string
		code string
	}{
		{"outside", root, "../escape.txt", nil, "path_outside_root"},
		{"missing", root, "missing.txt", nil, "not_found"},
		{"too large", root, "large.txt", []string{"--max-bytes", "2"}, "too_large"},
		{"root missing", filepath.Join(base, "no-root"), "large.txt", nil, "upload_root_missing"},
	}
	if runtime.GOOS != "windows" {
		if err := os.Symlink(filepath.Join(root, "large.txt"), filepath.Join(root, "link.txt")); err != nil {
			t.Fatal(err)
		}
		cases = append(cases, struct {
			name string
			root string
			path string
			args []string
			code string
		}{"symlink", root, "link.txt", nil, "symlink_rejected"})
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			args := []string{"stage-file", "--root", tc.root, "--path", tc.path, "--dest", dest}
			args = append(args, tc.args...)
			var out, errOut bytes.Buffer
			code := Run(context.Background(), args, strings.NewReader(""), &out, &errOut)
			if code == 0 {
				t.Fatalf("stage-file unexpectedly succeeded: stdout=%s", out.String())
			}
			var envelope struct {
				Code    string `json:"code"`
				Message string `json:"message"`
				Path    string `json:"path"`
			}
			if err := json.Unmarshal(errOut.Bytes(), &envelope); err != nil {
				t.Fatalf("stderr is not a structured JSON envelope: %q (%v)", errOut.String(), err)
			}
			if envelope.Code != tc.code || envelope.Message == "" || envelope.Path != tc.path {
				t.Fatalf("envelope = %+v, want code %q path %q", envelope, tc.code, tc.path)
			}
		})
	}
}

func TestTraceViewAndReplayZIPArchive(t *testing.T) {
	dir := t.TempDir()
	zipPath := filepath.Join(dir, "session.zip")
	zf, err := os.Create(zipPath)
	if err != nil {
		t.Fatal(err)
	}
	zw := zip.NewWriter(zf)
	writeZip := func(name, contents string) {
		t.Helper()
		w, err := zw.Create(name)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := w.Write([]byte(contents)); err != nil {
			t.Fatal(err)
		}
	}
	writeZip("trace.jsonl", "{\"ts\":\"2026-12-12T00:00:00Z\",\"method\":\"input.click\",\"tab_id\":\"t1\",\"outcome\":\"failed\",\"error_screenshot\":\"frames/err.jpg\",\"ms\":7}\n")
	writeZip("frames/index.json", `{"frames":[{"id":"f1","ts":"2026-12-12T00:00:00Z"}]}`)
	writeZip("frames/err.jpg", "\xff\xd8jpeg-ish\xff\xd9")
	if err := zw.Close(); err != nil {
		t.Fatal(err)
	}
	if err := zf.Close(); err != nil {
		t.Fatal(err)
	}

	var out, errOut bytes.Buffer
	code := Run(context.Background(), []string{"--json", "trace", "view", zipPath}, strings.NewReader(""), &out, &errOut)
	if code != 0 {
		t.Fatalf("trace view zip exit %d: %s", code, errOut.String())
	}
	var viewPayload struct {
		Events int    `json:"events"`
		Frames int    `json:"frames"`
		HTML   string `json:"html"`
	}
	if err := json.Unmarshal(out.Bytes(), &viewPayload); err != nil || viewPayload.Events != 1 || viewPayload.Frames != 1 {
		t.Fatalf("trace view zip output=%s err=%v", out.String(), err)
	}
	htmlBytes, err := os.ReadFile(viewPayload.HTML)
	if err != nil {
		t.Fatal(err)
	}
	htmlText := string(htmlBytes)
	if !strings.Contains(htmlText, "data:image/jpeg;base64,") {
		t.Fatalf("zip screenshot was not embedded in HTML: %.500s", htmlText)
	}
	if !strings.Contains(htmlText, "Frame metadata") || !strings.Contains(htmlText, "f1") {
		t.Fatalf("frame metadata missing from HTML: %.800s", htmlText)
	}

	out.Reset()
	errOut.Reset()
	code = Run(context.Background(), []string{"--json", "trace", "replay", zipPath}, strings.NewReader(""), &out, &errOut)
	if code != 0 {
		t.Fatalf("trace replay zip exit %d: %s", code, errOut.String())
	}
	var replayPayload struct {
		EventCount int              `json:"event_count"`
		Events     []map[string]any `json:"events"`
		Frames     int              `json:"frames"`
	}
	if err := json.Unmarshal(out.Bytes(), &replayPayload); err != nil || replayPayload.EventCount != 1 || replayPayload.Frames != 1 || len(replayPayload.Events) != 1 {
		t.Fatalf("trace replay output=%s err=%v", out.String(), err)
	}
}

func TestVersionJSONIncludesLiveBrowserVersion(t *testing.T) {
	runtimeDir := testserver.Runtime(t)
	testserver.Start(t, runtimeDir, "version01", "versionprof", func(r testserver.Request) (any, *protocol.Error) {
		if r.Method == "auth" {
			return map[string]bool{"ok": true}, nil
		}
		if r.Method == "agent.info" {
			return map[string]any{"browser_version": "128.4-test", "protocol_version": browser.ProtocolVersion}, nil
		}
		return nil, &protocol.Error{Code: -32601, Message: "unexpected"}
	})
	var out, errOut bytes.Buffer
	code := Run(context.Background(), []string{"version", "--json"}, strings.NewReader(""), &out, &errOut)
	if code != 0 {
		t.Fatalf("version exit %d: %s", code, errOut.String())
	}
	var payload map[string]any
	if err := json.Unmarshal(out.Bytes(), &payload); err != nil {
		t.Fatalf("version output %s: %v", out.String(), err)
	}
	if payload["browser_version"] != "128.4-test" || payload["version"] == "" || payload["protocol_version"] == "" {
		t.Fatalf("version payload = %s", out.String())
	}
}

func TestDoctorReportsStaleDiscoveryAndCacheParseErrors(t *testing.T) {
	runtimeDir := testserver.Runtime(t)
	cacheDir := setIsolatedCacheDir(t, t.TempDir())
	if err := os.MkdirAll(cacheDir, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(cacheDir, "broken.json"), []byte(`{"session_id":`), 0600); err != nil {
		t.Fatal(err)
	}

	discoveryDirs := client.DiscoveryDirs("")
	if len(discoveryDirs) == 0 {
		t.Fatal("expected at least one discovery directory")
	}
	stateDir := discoveryDirs[0]
	if err := os.MkdirAll(stateDir, 0700); err != nil {
		t.Fatal(err)
	}
	stale := map[string]any{
		"version": 1, "pid": os.Getpid(), "profile_hash": "stalehash", "profile_name": "Stale Profile",
		"auth_token": "stale-token", "started_at": "2026-12-12T00:00:00Z",
	}
	if runtime.GOOS == "windows" {
		stale["transport"] = "tcp"
		stale["endpoint"] = "127.0.0.1:1"
	} else {
		stale["socket_path"] = filepath.Join(runtimeDir, "bb", "definitely-missing.sock")
	}
	raw, _ := json.Marshal(stale)
	if err := os.WriteFile(filepath.Join(stateDir, "stale.json"), raw, 0600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("STRATACAT_ENABLE_AGENT", "0")

	var out, errOut bytes.Buffer
	code := Run(context.Background(), []string{"doctor", "--json"}, strings.NewReader(""), &out, &errOut)
	if code != 0 {
		t.Fatalf("doctor exit %d: %s", code, errOut.String())
	}
	var payload struct {
		CacheErrors []struct {
			Path        string `json:"path"`
			Error       string `json:"error"`
			Remediation string `json:"remediation"`
		} `json:"cache_errors"`
		DiscoveryFiles []struct {
			State       string `json:"state"`
			Remediation string `json:"remediation"`
		} `json:"discovery_files"`
		AgentEnabled map[string]any `json:"agent_enabled"`
		Warnings     []string       `json:"warnings"`
	}
	if err := json.Unmarshal(out.Bytes(), &payload); err != nil {
		t.Fatalf("doctor output %s: %v", out.String(), err)
	}
	if len(payload.CacheErrors) == 0 || !strings.Contains(payload.CacheErrors[0].Error, "parse cached session JSON") || payload.CacheErrors[0].Remediation == "" {
		t.Fatalf("cache diagnostics = %+v (raw %s)", payload.CacheErrors, out.String())
	}
	staleFound := false
	for _, file := range payload.DiscoveryFiles {
		if file.State == "stale" && file.Remediation != "" {
			staleFound = true
		}
	}
	if !staleFound {
		t.Fatalf("no stale discovery report in %s", out.String())
	}
	if payload.AgentEnabled["status"] != "disabled_by_environment" {
		t.Fatalf("agent_enabled = %+v", payload.AgentEnabled)
	}
	joined := strings.Join(payload.Warnings, "\n")
	if !strings.Contains(joined, "stale discovery") || !strings.Contains(joined, "Cache file problem") {
		t.Fatalf("warnings lack actionable diagnostics: %q", joined)
	}
}

func TestWatchdogSDNotifyOnce(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("systemd sd_notify unixgram sockets are not supported on Windows")
	}
	runtimeDir := testserver.Runtime(t)
	socket := testserver.Start(t, runtimeDir, "watchdog1", "watchprof", func(r testserver.Request) (any, *protocol.Error) {
		if r.Method == "auth" {
			return map[string]bool{"ok": true}, nil
		}
		if r.Method == "agent.health" {
			return map[string]any{"ok": true, "browser_version": "128.4-test", "sessions": 2, "tabs": 5}, nil
		}
		return nil, &protocol.Error{Code: -32601, Message: "unexpected"}
	})

	notifyDir, err := os.MkdirTemp("/tmp", "sc-sdn-*")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(notifyDir) })
	notifyPath := filepath.Join(notifyDir, "notify.sock")
	notifyConn, err := net.ListenUnixgram("unixgram", &net.UnixAddr{Name: notifyPath, Net: "unixgram"})
	if err != nil {
		t.Fatal(err)
	}
	defer notifyConn.Close()
	t.Setenv("NOTIFY_SOCKET", notifyPath)

	var out, errOut bytes.Buffer
	code := Run(context.Background(), []string{"watchdog", "--socket", socket, "--once", "--probe-timeout", "2s"}, strings.NewReader(""), &out, &errOut)
	if code != 0 {
		t.Fatalf("watchdog exit %d: %s", code, errOut.String())
	}
	if err := notifyConn.SetReadDeadline(time.Now().Add(2 * time.Second)); err != nil {
		t.Fatal(err)
	}
	buf := make([]byte, 4096)
	n, _, err := notifyConn.ReadFromUnix(buf)
	if err != nil {
		t.Fatalf("read sd_notify datagram: %v", err)
	}
	datagram := string(buf[:n])
	for _, want := range []string{"READY=1", "WATCHDOG=1", "STATUS=agent healthy", "sessions=2"} {
		if !strings.Contains(datagram, want) {
			t.Fatalf("sd_notify datagram %q missing %q", datagram, want)
		}
	}
}

func TestSessionStartPropagatesClientEnvironmentDefaults(t *testing.T) {
	runtimeDir := testserver.Runtime(t)
	t.Setenv("STRATACAT_CLIENT_NAME", "audit-bot")
	t.Setenv("STRATACAT_CLIENT_ID", "bot-42")
	t.Setenv("STRATACAT_CLIENT_PURPOSE", "nightly reconciliation")
	t.Setenv("STRATACAT_SESSION", "")
	t.Setenv("STRATACAT_SESSION_TOKEN", "")

	var saw struct {
		name, id, purpose string
	}
	socket := testserver.Start(t, runtimeDir, "clientenv", "envprof", func(r testserver.Request) (any, *protocol.Error) {
		if r.Method == "auth" {
			return map[string]bool{"ok": true}, nil
		}
		if r.Method == "session.start" {
			saw.name = r.String("client_name")
			saw.id = r.String("client_id")
			saw.purpose = r.String("purpose")
			return map[string]string{"session_id": "s-env", "session_token": "tok-env"}, nil
		}
		return nil, &protocol.Error{Code: -32601, Message: "unexpected"}
	})
	var out, errOut bytes.Buffer
	code := Run(context.Background(), []string{"--socket", socket, "--no-cache", "--json", "session", "start", "Brand"}, strings.NewReader(""), &out, &errOut)
	if code != 0 {
		t.Fatalf("session start exit %d: %s", code, errOut.String())
	}
	if saw.name != "audit-bot" || saw.id != "bot-42" || saw.purpose != "nightly reconciliation" {
		t.Fatalf("client defaults = %+v", saw)
	}
}

func FuzzYAMLBrandParser(f *testing.F) {
	for _, seed := range []string{
		"brands:\n  - name: Acme\n    agent:\n      enabled: true\n",
		`{"brands":[{"name":"Acme","agent":{"enabled":true}}]}`,
		"brands:\n  - name: 'Quoted # brand'\n    color: \"#fff\"\n",
		"- name: Acme\n  agent: {enabled: false, max_sessions: 2}\n",
	} {
		f.Add(seed)
	}
	f.Fuzz(func(t *testing.T, input string) {
		if len(input) > 1<<20 {
			t.Skip("oversized fuzz input")
		}
		_, _ = parseYAMLDocument([]byte(input))
		_, _ = parseBrandApplySpecs([]byte(input))
	})
}

func TestTraceZipSecurityLimitsAndRejection(t *testing.T) {
	t.Run("rejects zip-slip and windows drive letter", func(t *testing.T) {
		for _, badName := range []string{"../escape.txt", "C:/evil.txt", "frames/../../x.json", "/abs/path"} {
			if _, ok := safeZipMemberName(badName); ok {
				t.Fatalf("safeZipMemberName(%q) unexpectedly accepted", badName)
			}
		}
		dir := t.TempDir()
		zipPath := filepath.Join(dir, "slip.zip")
		f, err := os.Create(zipPath)
		if err != nil {
			t.Fatal(err)
		}
		zw := zip.NewWriter(f)
		w, _ := zw.Create("../escape.txt")
		_, _ = w.Write([]byte("evil"))
		w2, _ := zw.Create("trace.jsonl")
		_, _ = w2.Write([]byte("{}\n"))
		_ = zw.Close()
		_ = f.Close()
		if _, err := openZipTraceInput(zipPath); err == nil {
			t.Fatalf("expected zip-slip archive to be rejected")
		}
	})

	t.Run("rejects symlink zip member", func(t *testing.T) {
		dir := t.TempDir()
		zipPath := filepath.Join(dir, "symlink.zip")
		f, err := os.Create(zipPath)
		if err != nil {
			t.Fatal(err)
		}
		zw := zip.NewWriter(f)
		hdr := &zip.FileHeader{Name: "frames/link.png"}
		hdr.SetMode(os.ModeSymlink | 0777)
		w, err := zw.CreateHeader(hdr)
		if err != nil {
			t.Fatal(err)
		}
		_, _ = w.Write([]byte("/etc/passwd"))
		w2, _ := zw.Create("trace.jsonl")
		_, _ = w2.Write([]byte("{}\n"))
		_ = zw.Close()
		_ = f.Close()
		if _, err := openZipTraceInput(zipPath); err == nil || !strings.Contains(err.Error(), "symlink") {
			t.Fatalf("expected symlink zip member error, got %v", err)
		}
	})

	t.Run("enforces actual total bytes even when header UncompressedSize64 is zero", func(t *testing.T) {
		dir := t.TempDir()
		zipPath := filepath.Join(dir, "bomb.zip")
		var buf bytes.Buffer
		zw := zip.NewWriter(&buf)
		for _, name := range []string{"trace.jsonl", "a.bin", "b.bin"} {
			w, err := zw.Create(name)
			if err != nil {
				t.Fatal(err)
			}
			_, _ = w.Write(bytes.Repeat([]byte("A"), 600))
		}
		if err := zw.Close(); err != nil {
			t.Fatal(err)
		}
		// Zero out central directory uncompressed size fields (bytes 24..28 after PK\x01\x02)
		// to simulate a crafted archive lying about UncompressedSize64.
		raw := buf.Bytes()
		cdSig := []byte{0x50, 0x4b, 0x01, 0x02}
		for off := 0; off >= 0 && off+28 <= len(raw); {
			idx := bytes.Index(raw[off:], cdSig)
			if idx < 0 {
				break
			}
			pos := off + idx
			if pos+28 <= len(raw) {
				raw[pos+24], raw[pos+25], raw[pos+26], raw[pos+27] = 0, 0, 0, 0
			}
			off = pos + 4
		}
		if err := os.WriteFile(zipPath, raw, 0600); err != nil {
			t.Fatal(err)
		}
		if _, err := openZipTraceInputWithLimits(zipPath, 10, 1024, 1000); err == nil {
			t.Fatalf("expected total size cap to reject archive with spoofed UncompressedSize64=0")
		}
	})
}

func TestBrandApplyTemplateIdempotencyFlatListAndDuplicateRejection(t *testing.T) {
	runtimeDir := testserver.Runtime(t)
	t.Setenv("STRATACAT_SESSION", "")
	t.Setenv("STRATACAT_SESSION_TOKEN", "")
	const mgmtTok = "yaml-idempotent-token"
	t.Setenv("STRATACAT_MANAGEMENT_TOKEN", mgmtTok)

	var updates int
	var creates int
	socket := testserver.Start(t, runtimeDir, "yaml-idem", "idemprof", func(r testserver.Request) (any, *protocol.Error) {
		switch r.Method {
		case "auth":
			return map[string]bool{"ok": true}, nil
		case "brands.list":
			// Real Gecko brands.list flat shape!
			return map[string]any{"brands": []map[string]any{
				{
					"uuid":            "u-1",
					"name":            "Acme Portal",
					"accent":          "#2563eb",
					"agent_allowed":   true,
					"allowed_origins": []any{"https://*.example.com"},
					"max_sessions":    float64(2),
				},
			}}, nil
		case "brand.create":
			creates++
			return map[string]bool{"ok": true}, nil
		case "brand.update":
			updates++
			return map[string]bool{"ok": true}, nil
		}
		return nil, &protocol.Error{Code: -32601, Message: "unexpected " + r.Method}
	})

	specFile := filepath.Join(t.TempDir(), "idem.yaml")
	yamlSpec := `brands:
  - name: Acme Portal
    template: directory-smb
    color: "#2563eb"
    agent:
      enabled: true
      max_sessions_per_brand: 2
      navigate_allow:
        - https://*.example.com
`
	if err := os.WriteFile(specFile, []byte(yamlSpec), 0600); err != nil {
		t.Fatal(err)
	}
	var out, errOut bytes.Buffer
	code := Run(context.Background(), []string{"--socket", socket, "--json", "brand", "apply", "-f", specFile}, strings.NewReader(""), &out, &errOut)
	if code != 0 {
		t.Fatalf("idempotent apply exit %d: %s", code, errOut.String())
	}
	if updates != 0 || creates != 0 {
		t.Fatalf("expected zero updates/creates for matching templated brand, got updates=%d creates=%d out=%s", updates, creates, out.String())
	}

	// Duplicate case-insensitive brand names must fail before any RPC mutation.
	dupFile := filepath.Join(t.TempDir(), "dup.yaml")
	dupSpec := "brands:\n  - name: Fresh Brand\n  - name: fresh brand\n"
	if err := os.WriteFile(dupFile, []byte(dupSpec), 0600); err != nil {
		t.Fatal(err)
	}
	out.Reset()
	errOut.Reset()
	code = Run(context.Background(), []string{"--socket", socket, "--json", "brand", "apply", "-f", dupFile}, strings.NewReader(""), &out, &errOut)
	if code != 2 {
		t.Fatalf("duplicate brand apply exit = %d, want 2 (stderr=%s)", code, errOut.String())
	}
	if creates != 0 || updates != 0 {
		t.Fatalf("duplicate brand apply mutated server before failing: creates=%d updates=%d", creates, updates)
	}
}

func TestStageFileErrorClassificationCrossPlatform(t *testing.T) {
	root := t.TempDir()
	if got := classifyStageFileError(root, "link.txt", errors.New("verify staging path: unexpected file type or reparse point")); got != "symlink_rejected" {
		t.Fatalf("Windows reparse point code = %q, want symlink_rejected", got)
	}
	if got := classifyStageFileError(root, "x.txt", errors.New("openat2: invalid cross-device link")); got != "path_outside_root" {
		t.Fatalf("Linux EXDEV code = %q, want path_outside_root", got)
	}
}

func TestWatchdogSanitizesSDNotifyStatusNewlines(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("systemd sd_notify unixgram sockets are not supported on Windows")
	}
	runtimeDir := testserver.Runtime(t)
	socket := testserver.Start(t, runtimeDir, "watchdog-nl", "watchnl", func(r testserver.Request) (any, *protocol.Error) {
		if r.Method == "auth" {
			return map[string]bool{"ok": true}, nil
		}
		if r.Method == "agent.health" {
			return map[string]any{"ok": false, "last_error": "broken\nREADY=1\r\nWATCHDOG=1"}, nil
		}
		return nil, &protocol.Error{Code: -32601, Message: "unexpected"}
	})
	notifyDir, err := os.MkdirTemp("/tmp", "sc-sdn-*")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(notifyDir) })
	notifyPath := filepath.Join(notifyDir, "notify.sock")
	notifyConn, err := net.ListenUnixgram("unixgram", &net.UnixAddr{Name: notifyPath, Net: "unixgram"})
	if err != nil {
		t.Fatal(err)
	}
	defer notifyConn.Close()
	t.Setenv("NOTIFY_SOCKET", notifyPath)

	var out, errOut bytes.Buffer
	code := Run(context.Background(), []string{"watchdog", "--socket", socket, "--once", "--probe-timeout", "2s"}, strings.NewReader(""), &out, &errOut)
	if code == 0 {
		t.Fatalf("expected non-zero exit for unhealthy agent.health")
	}
	_ = notifyConn.SetReadDeadline(time.Now().Add(2 * time.Second))
	buf := make([]byte, 4096)
	n, _, err := notifyConn.ReadFromUnix(buf)
	if err != nil {
		t.Fatalf("read sd_notify: %v", err)
	}
	datagram := string(buf[:n])
	if strings.ContainsAny(datagram, "\r\n") {
		t.Fatalf("sd_notify STATUS leaked newline directive injection: %q", datagram)
	}
}

func TestStatusCommandCallsAgentHealth(t *testing.T) {
	runtimeDir := testserver.Runtime(t)
	socket := testserver.Start(t, runtimeDir, "status-test", "statustest", func(r testserver.Request) (any, *protocol.Error) {
		if r.Method == "auth" {
			return map[string]bool{"ok": true}, nil
		}
		if r.Method == "agent.health" {
			return map[string]any{"ok": true, "version": "1.5.2", "sessions": 0, "tabs": 0}, nil
		}
		return nil, &protocol.Error{Code: -32601, Message: "unexpected method: " + r.Method}
	})
	var out, errOut bytes.Buffer
	code := Run(context.Background(), []string{"status", "--socket", socket, "--json"}, strings.NewReader(""), &out, &errOut)
	if code != 0 {
		t.Fatalf("status exit=%d stderr=%q stdout=%q", code, errOut.String(), out.String())
	}
	if !strings.Contains(out.String(), `"ok":true`) {
		t.Fatalf("status output missing ok=true: %q", out.String())
	}
}

func TestYAMLParserEdgeCases(t *testing.T) {
	// 1. Leading blank lines preserve accurate line numbers and uniform indent.
	_, err := parseYAMLDocument([]byte("\n\n  brands:\n    \tbad: true\n"))
	if err == nil || !strings.Contains(err.Error(), "line 4:") {
		t.Fatalf("expected accurate line 4 error, got %v", err)
	}
	uniform, err := parseYAMLDocument([]byte("\n  brands:\n    - name: Indented\n"))
	if err != nil {
		t.Fatalf("uniformly indented YAML failed: %v", err)
	}
	if uniform.(map[string]any)["brands"].([]any)[0].(map[string]any)["name"] != "Indented" {
		t.Fatalf("uniform indent parse = %#v", uniform)
	}

	// 2. Extra spaces after sequence dash.
	spaced, err := parseYAMLDocument([]byte("brands:\n  -   name: Wide\n      color: \"https:\\/\\/example.com\\/a\"\n"))
	if err != nil {
		t.Fatalf("wide-dash sequence + escaped slash failed: %v", err)
	}
	entry := spaced.(map[string]any)["brands"].([]any)[0].(map[string]any)
	if entry["name"] != "Wide" || entry["color"] != "https://example.com/a" {
		t.Fatalf("wide-dash entry = %#v", entry)
	}
}

func TestDoctorHardeningPrefsSymlinkAndFlatBrands(t *testing.T) {
	// Commented prefs must be ignored; last effective value wins.
	prefText := `
// user_pref("stratacat.agent.enabled", false);
/* user_pref("stratacat.agent.enabled", false); */
user_pref("stratacat.agent.enabled", false);
user_pref("stratacat.agent.enabled", true); // trailing false comment
`
	if enabled, found := parseAgentPrefValue(prefText); !found || !enabled {
		t.Fatalf("parseAgentPrefValue = (%v, %v), want (true, true)", enabled, found)
	}

	// Flat brands.list agent_allowed recognized.
	total, enabledCount := summarizeAgentEnabledBrands([]any{
		map[string]any{"name": "A", "agent_allowed": true},
		map[string]any{"name": "B", "agent_allowed": false},
	})
	if total != 2 || enabledCount != 1 {
		t.Fatalf("summarizeAgentEnabledBrands = (%d, %d), want (2, 1)", total, enabledCount)
	}

	// Symlink discovery file must be rejected without reading target.
	if runtime.GOOS != "windows" {
		dir := t.TempDir()
		secret := filepath.Join(t.TempDir(), "secret.json")
		_ = os.WriteFile(secret, []byte(`{"socket_path":"/tmp/x.sock"}`), 0600)
		if err := os.Symlink(secret, filepath.Join(dir, "link.json")); err != nil {
			t.Fatal(err)
		}
		reports := inspectDiscoveryFiles([]string{dir})
		if len(reports) != 1 || reports[0].State != "invalid" || !strings.Contains(reports[0].Error, "symlink") {
			t.Fatalf("symlink discovery reports = %+v", reports)
		}
	}
}

func TestCLIHelpOutputForAuditTraceCatalogAndUsage(t *testing.T) {
	for _, argv := range [][]string{
		{"help"},
		{"audit", "--help"},
		{"audit", "query", "--help"},
		{"trace", "--help"},
		{"catalog", "backup", "--help"},
		{"catalog", "restore", "--help"},
	} {
		var out, errOut bytes.Buffer
		code := Run(context.Background(), argv, strings.NewReader(""), &out, &errOut)
		if code != 0 || strings.TrimSpace(out.String()) == "" {
			t.Fatalf("argv=%v exit=%d stdout=%q stderr=%q", argv, code, out.String(), errOut.String())
		}
		if argv[0] == "help" && !strings.Contains(out.String(), "fill-secret") {
			t.Fatalf("top-level help missing fill-secret: %s", out.String())
		}
	}
}

func TestSessionAttachArgumentsHelpAndRoundTrip(t *testing.T) {
	// 1. --help exposes both --session-id and --session-token.
	var helpOut, helpErr bytes.Buffer
	if code := Run(context.Background(), []string{"session", "attach", "--help"}, strings.NewReader(""), &helpOut, &helpErr); code != 0 {
		t.Fatalf("session attach --help exit = %d, stderr = %s", code, helpErr.String())
	}
	for _, flagName := range []string{"--session-id", "--session-token"} {
		if !strings.Contains(helpOut.String(), flagName) && !strings.Contains(helpOut.String(), strings.TrimPrefix(flagName, "-")) {
			t.Fatalf("session attach --help missing %s:\n%s", flagName, helpOut.String())
		}
	}

	// 2. Explicit flags and positional arguments both bind session_id and session_token.
	byFlags := parseCommand(t, "session attach", "--session-id", "sess-flag", "--session-token", "tok-flag")
	assertJSONEqual(t, byFlags["session_id"], `"sess-flag"`)
	assertJSONEqual(t, byFlags["session_token"], `"tok-flag"`)

	byPos := parseCommand(t, "session attach", "sess-pos", "tok-pos")
	assertJSONEqual(t, byPos["session_id"], `"sess-pos"`)
	assertJSONEqual(t, byPos["session_token"], `"tok-pos"`)

	// 3. Global --session / --token fallback populates session_id and session_token when flags are omitted.
	tool, ok := browser.Lookup("session_attach")
	if !ok {
		t.Fatal("missing session_attach tool")
	}
	fs := flag.NewFlagSet("session attach", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	global := browser.SessionHandle{ID: "sess-global", Token: "tok-global"}
	byGlobal, _, err := commandArgs(fs, nil, commands["session attach"], tool, nil, &global)
	if err != nil {
		t.Fatalf("session attach global fallback failed: %v", err)
	}
	assertJSONEqual(t, byGlobal["session_id"], `"sess-global"`)
	assertJSONEqual(t, byGlobal["session_token"], `"tok-global"`)

	// 4. Missing required args fails cleanly with exit code 2.
	var missOut, missErr bytes.Buffer
	if code := Run(context.Background(), []string{"--no-cache", "session", "attach"}, strings.NewReader(""), &missOut, &missErr); code != 2 {
		t.Fatalf("missing args exit = %d, want 2; stderr = %s", code, missErr.String())
	}
	if !strings.Contains(missErr.String(), "missing --session-id") {
		t.Fatalf("missing args stderr = %q, want missing --session-id", missErr.String())
	}

	// 5. Full round-trip: authenticates at bootstrap tier, caches attached session, scrubs echoed token.
	runtimeDir := testserver.Runtime(t)
	cache := t.TempDir()
	if runtime.GOOS == "windows" {
		cache = runtimeDir
	}
	setIsolatedCacheDir(t, cache)
	t.Setenv("BRANDBROWSER_SESSION", "")
	t.Setenv("BRANDBROWSER_SESSION_TOKEN", "")
	t.Setenv("STRATACAT_SESSION", "")
	t.Setenv("STRATACAT_SESSION_TOKEN", "")

	attachToken := "attach-secret-token-abcdef0123456789"
	var mu sync.Mutex
	var authTokens []string
	var methods []string
	var gotAttachID, gotAttachToken string
	socket := testserver.Start(t, runtimeDir, "eeeeeeee", "attachprof", func(r testserver.Request) (any, *protocol.Error) {
		mu.Lock()
		defer mu.Unlock()
		methods = append(methods, r.Method)
		switch r.Method {
		case "auth":
			authTokens = append(authTokens, r.String("token"))
			return map[string]bool{"ok": true}, nil
		case "session.attach":
			gotAttachID = r.String("session_id")
			gotAttachToken = r.String("session_token")
			return map[string]any{
				"ok":            true,
				"session_id":    gotAttachID,
				"brand_uuid":    "brand-uuid-attach",
				"brand_name":    "AttachedBrand",
				"recovered":     true,
				"echo_secret":   attachToken,
				"session_token": attachToken,
			}, nil
		case "input.click":
			if r.String("session_id") == "sess-reattach" && r.String("tab_id") == "tab-9" {
				return map[string]string{"outcome": "clicked"}, nil
			}
			return nil, &protocol.Error{Code: -32602, Message: "wrong session on click"}
		}
		return nil, &protocol.Error{Code: -32602, Message: "unexpected " + r.Method}
	})

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	// Even with a stale STRATACAT_SESSION_TOKEN in env, session attach must connect with bootstrap token.
	t.Setenv("STRATACAT_SESSION_TOKEN", "stale-env-token")
	var attachOut, attachErr bytes.Buffer
	attachArgs := []string{"--socket", socket, "--json", "session", "attach", "--session-id", "sess-reattach", "--session-token", attachToken}
	if code := Run(ctx, attachArgs, strings.NewReader(""), &attachOut, &attachErr); code != 0 || attachErr.Len() != 0 {
		t.Fatalf("session attach exit = %d, stdout = %s, stderr = %s", code, attachOut.String(), attachErr.String())
	}
	if strings.Contains(attachOut.String(), attachToken) || strings.Contains(attachOut.String(), `"session_token"`) {
		t.Fatalf("session attach leaked token in stdout: %s", attachOut.String())
	}

	// Subsequent command without explicit flags uses the newly cached attached session.
	t.Setenv("STRATACAT_SESSION_TOKEN", "")
	var clickOut, clickErr bytes.Buffer
	if code := Run(ctx, []string{"--json", "click", "tab-9", "@e1"}, strings.NewReader(""), &clickOut, &clickErr); code != 0 || clickErr.Len() != 0 {
		t.Fatalf("click after attach exit = %d, stdout = %s, stderr = %s", code, clickOut.String(), clickErr.String())
	}
	if strings.TrimSpace(clickOut.String()) != `{"outcome":"clicked"}` {
		t.Fatalf("click output = %q", clickOut.String())
	}

	mu.Lock()
	defer mu.Unlock()
	if gotAttachID != "sess-reattach" || gotAttachToken != attachToken {
		t.Fatalf("session.attach received (%q, %q)", gotAttachID, gotAttachToken)
	}
	wantAuth := []string{"bootstrap-token", attachToken}
	if !reflect.DeepEqual(authTokens, wantAuth) {
		t.Fatalf("auth tokens = %v, want %v", authTokens, wantAuth)
	}
	wantMethods := []string{"auth", "session.attach", "auth", "input.click"}
	if !reflect.DeepEqual(methods, wantMethods) {
		t.Fatalf("methods = %v, want %v", methods, wantMethods)
	}
}

func TestManagementTokenPrecedence(t *testing.T) {
	tmp := t.TempDir()
	const fileToken = "file-management-token-12345"
	tokenFile := filepath.Join(tmp, "management.token")
	if err := os.WriteFile(tokenFile, []byte(fileToken+"\n"), 0600); err != nil {
		t.Fatal(err)
	}

	t.Setenv("STRATACAT_SESSION_TOKEN", "ambient-session-token")
	t.Setenv("STRATACAT_MANAGEMENT_TOKEN", "")
	t.Setenv("STRATACAT_MANAGEMENT_TOKEN_FILE", tokenFile)
	got, err := resolveManagementToken(options{session: browser.SessionHandle{Token: "ambient-session-token"}})
	if err != nil || got != fileToken {
		t.Fatalf("ambient session token precedence = %q, %v; want file token", got, err)
	}

	const envToken = "env-management-token-12345"
	t.Setenv("STRATACAT_MANAGEMENT_TOKEN", envToken)
	got, err = resolveManagementToken(options{session: browser.SessionHandle{Token: "ambient-session-token"}})
	if err != nil || got != envToken {
		t.Fatalf("management env precedence = %q, %v; want env token", got, err)
	}

	const explicitToken = "explicit-management-token-12345"
	got, err = resolveManagementToken(options{
		session:       browser.SessionHandle{Token: explicitToken},
		explicitToken: true,
	})
	if err != nil || got != explicitToken {
		t.Fatalf("explicit token precedence = %q, %v; want explicit token", got, err)
	}
}

func TestManagementRunCommandsUseTokenFileAndScrubOutput(t *testing.T) {
	runtimeDir := testserver.Runtime(t)
	t.Setenv("STRATACAT_SESSION", "")
	t.Setenv("STRATACAT_SESSION_TOKEN", "ambient-session-token")
	t.Setenv("STRATACAT_MANAGEMENT_TOKEN", "")

	const mgmtTok = "file-management-token-abcdef123456"
	tmp := t.TempDir()
	tokenFile := filepath.Join(tmp, "management.token")
	if err := os.WriteFile(tokenFile, []byte(mgmtTok+"\n"), 0600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("STRATACAT_MANAGEMENT_TOKEN_FILE", tokenFile)

	var mu sync.Mutex
	var authTokens []string
	var methods []string
	socket := testserver.Start(t, runtimeDir, "mgmtcli", "mgmtprof", func(r testserver.Request) (any, *protocol.Error) {
		mu.Lock()
		defer mu.Unlock()
		methods = append(methods, r.Method)
		switch r.Method {
		case "auth":
			tok := r.String("token")
			authTokens = append(authTokens, tok)
			if tok != mgmtTok {
				return nil, &protocol.Error{Code: -32001, Message: "bad management token"}
			}
			return map[string]bool{"ok": true}, nil
		case "handoff.complete":
			if r.String("handoff_id") == "ho-error" {
				data := json.RawMessage(`{"agent_code":"internal_error","data":{"echo":"` + mgmtTok + `"}}`)
				return nil, &protocol.Error{Code: -32000, Message: "handoff failed with " + mgmtTok, Data: data}
			}
			return map[string]any{"ok": true, "status": "returned", "echo": mgmtTok}, nil
		case "session.force_stop":
			if r.String("target_session_id") != "sess-target" {
				return nil, &protocol.Error{Code: -32602, Message: "wrong target session"}
			}
			return map[string]any{"ok": true, "echo": mgmtTok}, nil
		}
		return nil, &protocol.Error{Code: -32601, Message: "unexpected " + r.Method}
	})

	runCLI := func(args ...string) (int, string, string) {
		var out, errOut bytes.Buffer
		code := Run(context.Background(), args, strings.NewReader(""), &out, &errOut)
		return code, out.String(), errOut.String()
	}

	code, stdout, stderr := runCLI("--socket", socket, "--json", "handoff", "complete", "ho-1")
	if code != 0 {
		t.Fatalf("handoff complete exit %d: %s", code, stderr)
	}
	if strings.Contains(stdout, mgmtTok) {
		t.Fatalf("handoff complete leaked management token in stdout: %s", stdout)
	}
	if !strings.Contains(stdout, "[redacted]") {
		t.Fatalf("handoff complete did not scrub echoed management token: %s", stdout)
	}

	code, _, stderr = runCLI("--socket", socket, "--json", "handoff", "complete", "ho-error")
	if code == 0 {
		t.Fatal("expected handoff complete RPC failure")
	}
	if strings.Contains(stderr, mgmtTok) {
		t.Fatalf("handoff complete leaked management token in stderr: %s", stderr)
	}
	if !strings.Contains(stderr, "[redacted]") {
		t.Fatalf("handoff complete stderr was not scrubbed: %s", stderr)
	}
	var errorEnvelope struct {
		Error struct {
			Message string          `json:"message"`
			Data    json.RawMessage `json:"data"`
		} `json:"error"`
	}
	if err := json.Unmarshal([]byte(stderr), &errorEnvelope); err != nil {
		t.Fatalf("JSON error output is invalid after scrubbing: %v (%s)", err, stderr)
	}
	if strings.Contains(errorEnvelope.Error.Message, mgmtTok) {
		t.Fatalf("structured error message leaked token: %q", errorEnvelope.Error.Message)
	}
	var errorData map[string]string
	if err := json.Unmarshal(errorEnvelope.Error.Data, &errorData); err != nil {
		t.Fatalf("structured error data is invalid JSON after scrubbing: %v (%s)", err, errorEnvelope.Error.Data)
	}
	if errorData["echo"] != "[redacted]" {
		t.Fatalf("structured error data echo = %q, want [redacted]", errorData["echo"])
	}

	code, stdout, stderr = runCLI("--socket", socket, "--json", "session", "force-stop", "sess-target")
	if code != 0 {
		t.Fatalf("session force-stop exit %d: %s", code, stderr)
	}
	if strings.Contains(stdout, mgmtTok) {
		t.Fatalf("session force-stop leaked management token in stdout: %s", stdout)
	}

	mu.Lock()
	defer mu.Unlock()
	if len(authTokens) != 3 {
		t.Fatalf("auth token count = %d, want 3; methods = %v", len(authTokens), methods)
	}
	for _, tok := range authTokens {
		if tok != mgmtTok {
			t.Fatalf("management command authenticated with %q, want token file value; tokens=%v", tok, authTokens)
		}
	}
	for _, want := range []string{"handoff.complete", "session.force_stop"} {
		found := false
		for _, method := range methods {
			found = found || method == want
		}
		if !found {
			t.Fatalf("missing method %q in %v", want, methods)
		}
	}
}

func TestManagementRunCommandsRejectUnsafeTokenFiles(t *testing.T) {
	runtimeDir := testserver.Runtime(t)
	t.Setenv("STRATACAT_SESSION", "")
	t.Setenv("STRATACAT_SESSION_TOKEN", "ambient-session-token")
	t.Setenv("STRATACAT_MANAGEMENT_TOKEN", "")

	var mu sync.Mutex
	serverHits := 0
	socket := testserver.Start(t, runtimeDir, "mgmtsec", "mgmtsecprof", func(r testserver.Request) (any, *protocol.Error) {
		mu.Lock()
		serverHits++
		mu.Unlock()
		return map[string]bool{"ok": true}, nil
	})

	tmp := t.TempDir()
	secureFile := filepath.Join(tmp, "management.token")
	if err := os.WriteFile(secureFile, []byte("file-management-token-abcdef123456\n"), 0600); err != nil {
		t.Fatal(err)
	}

	reject := func(path string) {
		t.Helper()
		t.Setenv("STRATACAT_MANAGEMENT_TOKEN_FILE", path)
		var out, errOut bytes.Buffer
		code := Run(context.Background(), []string{"--socket", socket, "--json", "handoff", "complete", "ho-1"}, strings.NewReader(""), &out, &errOut)
		if code == 0 {
			t.Fatalf("expected token file %s to be rejected", path)
		}
	}

	if runtime.GOOS != "windows" {
		insecureFile := filepath.Join(tmp, "insecure.token")
		if err := os.WriteFile(insecureFile, []byte("file-management-token-abcdef123456\n"), 0644); err != nil {
			t.Fatal(err)
		}
		if err := os.Chmod(insecureFile, 0644); err != nil {
			t.Fatal(err)
		}
		reject(insecureFile)
	}

	symlinkFile := filepath.Join(tmp, "management-link")
	if err := os.Symlink(secureFile, symlinkFile); err != nil {
		if runtime.GOOS != "windows" {
			t.Fatalf("create symlink: %v", err)
		}
	} else {
		reject(symlinkFile)
	}

	mu.Lock()
	defer mu.Unlock()
	if serverHits != 0 {
		t.Fatalf("unsafe management token files reached server %d times", serverHits)
	}
}
