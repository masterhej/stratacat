package cli

import (
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"
)

type syncBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *syncBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *syncBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

func discoverStratacatBinary(t *testing.T) string {
	t.Helper()
	if env := strings.TrimSpace(os.Getenv("STRATACAT_BIN")); env != "" {
		if st, err := os.Stat(env); err == nil && !st.IsDir() {
			return env
		}
		t.Fatalf("STRATACAT_BIN=%q does not exist", env)
	}
	if os.Getenv("STRATACAT_RUN_HEADLESS_INTEGRATION") != "1" {
		t.Skip("set STRATACAT_RUN_HEADLESS_INTEGRATION=1 or STRATACAT_BIN to run live headless browser integration test")
	}
	repoRoot := filepath.Join("..", "..", "..", "..")
	if latestRaw, err := os.ReadFile(filepath.Join(repoRoot, "build", "latest-obj-dir")); err == nil {
		cand := filepath.Join(strings.TrimSpace(string(latestRaw)), "dist", "bin", "stratacat")
		if st, err := os.Stat(cand); err == nil && !st.IsDir() {
			return cand
		}
	}
	for _, pattern := range []string{
		filepath.Join(repoRoot, "build", "obj-*", "dist", "bin", "stratacat"),
		filepath.Join(repoRoot, "build", "src", "obj-*", "dist", "bin", "stratacat"),
	} {
		matches, _ := filepath.Glob(pattern)
		for _, m := range matches {
			if st, err := os.Stat(m); err == nil && !st.IsDir() {
				abs, _ := filepath.Abs(m)
				return abs
			}
		}
	}
	t.Skip("no built Stratacat binary found under build/")
	return ""
}

func TestHeadlessStratacatEndToEnd(t *testing.T) {
	bin := discoverStratacatBinary(t)

	const downloadPayload = "stratacat-silent-download-verified-payload-v12\n"
	wantDownloadHashBytes := sha256.Sum256([]byte(downloadPayload))
	wantDownloadHash := hex.EncodeToString(wantDownloadHashBytes[:])

	// Local fixture server with HTML form, password fields, download link, gzipped API, and JSON doc.
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/json":
			w.Header().Set("Content-Type", "application/json")
			fmt.Fprint(w, `{"status":"ok","items":["alpha","beta"],"version":"1.2.0"}`)
		case "/gzip":
			w.Header().Set("Content-Type", "application/json")
			w.Header().Set("Content-Encoding", "gzip")
			gz := gzip.NewWriter(w)
			_, _ = gz.Write([]byte(`{"gzip_decoded":true,"marker":"compressed-body-ok"}`))
			_ = gz.Close()
		case "/download":
			w.Header().Set("Content-Type", "text/plain; charset=utf-8")
			w.Header().Set("Content-Disposition", `attachment; filename="report.txt"`)
			fmt.Fprint(w, downloadPayload)
		default:
			w.Header().Set("Content-Type", "text/html; charset=utf-8")
			fmt.Fprint(w, `<!doctype html><html><head><title>Headless Fixture</title></head><body>
				<h1>Stratacat Live Test</h1>
				<form id="login">
					<label for="u">Username</label><input id="u" type="text" name="username">
					<label for="p">Password</label><input id="p" type="password" name="password">
					<label for="p2">Inline Secret</label><input id="p2" type="password" name="inline_secret">
					<button id="go" type="button" onclick="document.getElementById('out').textContent='pwlen='+document.getElementById('p').value.length+',inlinelen='+document.getElementById('p2').value.length">Submit</button>
				</form>
				<a id="dl-link" href="/download">Download Report</a>
				<button id="gz-btn" type="button" onclick="fetch('/gzip').then(r=>r.text()).then(t=>{document.getElementById('gz-out').textContent=t})">Fetch Gzip</button>
				<div id="out">idle</div>
				<div id="gz-out">none</div>
			</body></html>`)
		}
	}))
	defer srv.Close()

	// Use short /tmp workspace so Unix socket path stays well under 103 bytes (#19).
	workDir, err := os.MkdirTemp("/tmp", "sc-e2e-*")
	if err != nil {
		t.Fatal(err)
	}
	defer os.RemoveAll(workDir)
	os.Chmod(workDir, 0700)

	profileDir := filepath.Join(workDir, "prof")
	sockDir := filepath.Join(workDir, "sock")
	fakeHome := filepath.Join(workDir, "home")
	userDownloads := filepath.Join(fakeHome, "Downloads")
	os.MkdirAll(profileDir, 0700)
	os.MkdirAll(sockDir, 0700)
	os.MkdirAll(userDownloads, 0700)

	mgmtFile := filepath.Join(profileDir, "agent-management.token")

	const secretPassword = "E2E_LIVE_SECRET_PASSWORD_12345!"
	const inlineSecret = "E2E_INLINE_SECRET_VALUE_98765!"
	t.Setenv("E2E_TEST_PASS", secretPassword)
	t.Setenv("E2E_INLINE_PASS", inlineSecret)
	t.Setenv("STRATACAT_SECRET_ENV_ALLOW", "E2E_INLINE_PASS")
	t.Setenv("HOME", fakeHome)
	t.Setenv("XDG_DOWNLOAD_DIR", userDownloads)
	t.Setenv("XDG_CACHE_HOME", filepath.Join(workDir, "cache"))
	t.Setenv("XDG_CONFIG_HOME", filepath.Join(workDir, "config"))
	secretsFile := filepath.Join(workDir, "secrets.json")
	rawSecrets, _ := json.Marshal(map[string]any{
		"version": 1,
		"aliases": map[string]any{
			"e2e/login": map[string]any{
				"source":          "env",
				"allowed_origins": []string{srv.URL},
				"env":             "E2E_TEST_PASS",
			},
		},
	})
	os.WriteFile(secretsFile, rawSecrets, 0600)

	t.Setenv("STRATACAT_AGENT_SOCKET_DIR", sockDir)
	t.Setenv("STRATACAT_MANAGEMENT_TOKEN_FILE", mgmtFile)
	t.Setenv("STRATACAT_SECRETS_FILE", secretsFile)
	t.Setenv("STRATACAT_SESSION", "")
	t.Setenv("STRATACAT_SESSION_TOKEN", "")
	t.Setenv("XDG_STATE_HOME", filepath.Join(workDir, "state"))

	ctx, cancel := context.WithTimeout(context.Background(), 120*time.Second)
	defer cancel()

	cmd := exec.CommandContext(
		ctx,
		bin,
		"--headless",
		"--no-remote",
		"--profile", profileDir,
		"--agent",
		"--agent-socket-dir", sockDir,
		"--agent-management",
	)
	var browserLog syncBuffer
	cmd.Stdout = &browserLog
	cmd.Stderr = &browserLog
	if err := cmd.Start(); err != nil {
		t.Fatalf("start headless stratacat: %v", err)
	}
	defer func() {
		_ = cmd.Process.Kill()
		_ = cmd.Wait()
	}()

	// Poll health AND generated <profileDir>/agent-management.token until ready.
	var healthOut, healthErr bytes.Buffer
	deadline := time.Now().Add(45 * time.Second)
	ready := false
	for time.Now().Before(deadline) {
		healthOut.Reset()
		healthErr.Reset()
		if Run(ctx, []string{"--json", "health"}, strings.NewReader(""), &healthOut, &healthErr) == 0 {
			if st, err := os.Stat(mgmtFile); err == nil && st.Size() > 0 {
				ready = true
				break
			}
		}
		time.Sleep(500 * time.Millisecond)
	}
	if !ready {
		t.Fatalf("headless stratacat agent did not become ready:\nlast err: %s\nbrowser log:\n%s", healthErr.String(), browserLog.String())
	}

	runCLI := func(args ...string) string {
		t.Helper()
		var out, errBuf bytes.Buffer
		full := append([]string{"--json"}, args...)
		code := Run(ctx, full, strings.NewReader(""), &out, &errBuf)
		if code != 0 {
			t.Fatalf("CLI %v failed (exit %d):\nstdout: %s\nstderr: %s\nbrowser log:\n%s",
				args, code, out.String(), errBuf.String(), browserLog.String())
		}
		if strings.Contains(out.String(), secretPassword) || strings.Contains(errBuf.String(), secretPassword) ||
			strings.Contains(out.String(), inlineSecret) || strings.Contains(errBuf.String(), inlineSecret) {
			t.Fatalf("SECRET LEAKED during %v!", args)
		}
		return out.String()
	}

	// 1. Declarative YAML brand apply + idempotency against LIVE Gecko brands.list (#11)!
	brandsYAML := fmt.Sprintf(`brands:
  - name: E2E Brand
    color: "#2563eb"
    agent:
      enabled: true
      max_sessions_per_brand: 2
      navigate_allow:
        - %q
`, srv.URL)
	brandsYAMLPath := filepath.Join(workDir, "brands.yaml")
	if err := os.WriteFile(brandsYAMLPath, []byte(brandsYAML), 0600); err != nil {
		t.Fatal(err)
	}
	apply1 := runCLI("brand", "apply", "-f", brandsYAMLPath)
	var applyRes1 struct {
		Created   []string `json:"created"`
		Updated   []string `json:"updated"`
		Unchanged []string `json:"unchanged"`
	}
	if err := json.Unmarshal([]byte(apply1), &applyRes1); err != nil || !reflect.DeepEqual(applyRes1.Created, []string{"E2E Brand"}) {
		t.Fatalf("brand apply run 1 unexpected: %s (err=%v)", apply1, err)
	}
	apply2 := runCLI("brand", "apply", "-f", brandsYAMLPath)
	var applyRes2 struct {
		Created   []string `json:"created"`
		Updated   []string `json:"updated"`
		Unchanged []string `json:"unchanged"`
	}
	if err := json.Unmarshal([]byte(apply2), &applyRes2); err != nil ||
		len(applyRes2.Created) != 0 || len(applyRes2.Updated) != 0 || !reflect.DeepEqual(applyRes2.Unchanged, []string{"E2E Brand"}) {
		t.Fatalf("brand apply run 2 was NOT idempotent against live Gecko: %s", apply2)
	}

	// 2. Start session with --trace enabled.
	runCLI("session", "start", "--brand", "E2E Brand", "--client-name", "e2e-test", "--trace")

	// 3. Open HTML fixture, take compact snapshot, inject alias AND inline secret via fill-secret (#12), click Submit!
	openedJSON := runCLI("open", srv.URL+"/")
	var opened struct {
		TabID string `json:"tab_id"`
	}
	if err := json.Unmarshal([]byte(openedJSON), &opened); err != nil || opened.TabID == "" {
		t.Fatalf("unexpected open output: %s", openedJSON)
	}
	runCLI("wait", opened.TabID, "--selector", "#p", "--timeout-ms", "10000")
	snapJSON := runCLI("snapshot", opened.TabID, "--interactive-only")
	var snap struct {
		Tree json.RawMessage `json:"tree"`
	}
	_ = json.Unmarshal([]byte(snapJSON), &snap)
	findRef := func(name string) string {
		t.Helper()
		raw := runCLI("find", opened.TabID, "--name", name)
		var found struct {
			Matches []struct {
				Ref string `json:"ref"`
			} `json:"matches"`
		}
		if err := json.Unmarshal([]byte(raw), &found); err != nil || len(found.Matches) == 0 {
			t.Fatalf("could not find %q: %s", name, raw)
		}
		return found.Matches[0].Ref
	}
	runCLI("fill-secret", opened.TabID, findRef("Password"), "e2e/login")
	inlineDesc, _ := json.Marshal(map[string]any{
		"source":  "env",
		"name":    "E2E_INLINE_PASS",
		"origins": []string{srv.URL},
	})
	runCLI("fill-secret", opened.TabID, findRef("Inline Secret"), "--secret", string(inlineDesc))
	runCLI("click", opened.TabID, findRef("Submit"))
	extHTML := runCLI("extract", opened.TabID, "--mode", "markdown")
	wantLen := fmt.Sprintf("pwlen=%d,inlinelen=%d", len(secretPassword), len(inlineSecret))
	if !strings.Contains(extHTML, wantLen) {
		t.Fatalf("expected %q in extracted page text, got: %s", wantLen, extHTML)
	}

	// 4. Gzipped network response body capture & decompression (#28)!
	runCLI("network", "capture", opened.TabID, "--enabled", "--url-glob", "*/gzip*")
	runCLI("click", opened.TabID, findRef("Fetch Gzip"))
	runCLI("wait", opened.TabID, "--text", "compressed-body-ok", "--timeout-ms", "10000")
	netLogJSON := runCLI("network", "log", opened.TabID, "--filter", `{"url_glob":"*/gzip*"}`)
	var netLog struct {
		Entries []struct {
			ID  string `json:"id"`
			URL string `json:"url"`
		} `json:"entries"`
	}
	if err := json.Unmarshal([]byte(netLogJSON), &netLog); err != nil || len(netLog.Entries) == 0 {
		t.Fatalf("expected gzip request in network log: %s", netLogJSON)
	}
	bodyJSON := runCLI("network", "body", opened.TabID, netLog.Entries[0].ID)
	if !strings.Contains(bodyJSON, "compressed-body-ok") {
		t.Fatalf("expected decompressed gzip body from network body, got: %s", bodyJSON)
	}

	// 5. Silent agent download into download_root/<session_id>/ with SHA-256 and ZERO files in ~/Downloads (#23)!
	runCLI("click", opened.TabID, findRef("Download Report"))
	var dlID string
	dlDeadline := time.Now().Add(15 * time.Second)
	for time.Now().Before(dlDeadline) {
		listJSON := runCLI("downloads", "list")
		var dlList struct {
			Downloads []struct {
				ID     string `json:"id"`
				State  string `json:"state"`
				SHA256 string `json:"sha256"`
				Path   string `json:"path"`
			} `json:"downloads"`
		}
		if json.Unmarshal([]byte(listJSON), &dlList) == nil {
			for _, d := range dlList.Downloads {
				if d.State == "complete" && d.SHA256 != "" {
					if d.SHA256 != wantDownloadHash {
						t.Fatalf("download sha256 = %s, want %s", d.SHA256, wantDownloadHash)
					}
					dlID = d.ID
					break
				}
			}
		}
		if dlID != "" {
			break
		}
		time.Sleep(200 * time.Millisecond)
	}
	if dlID == "" {
		t.Fatalf("silent download did not complete with SHA-256 within timeout")
	}
	dlReadJSON := runCLI("downloads", "read", dlID)
	if !strings.Contains(dlReadJSON, "stratacat-silent-download-verified-payload-v12") {
		t.Fatalf("downloads read missing expected content: %s", dlReadJSON)
	}
	if entries, _ := os.ReadDir(userDownloads); len(entries) != 0 {
		t.Fatalf("silent agent download leaked into user HOME/Downloads: %v", entries)
	}

	// 6. Navigate to application/json endpoint and verify extract works (#6)!
	runCLI("navigate", opened.TabID, srv.URL+"/json")
	runCLI("wait", opened.TabID, "--state", "complete", "--timeout-ms", "10000")
	extJSON := runCLI("extract", opened.TabID, "--mode", "markdown")
	if !strings.Contains(extJSON, "alpha") || !strings.Contains(extJSON, "1.2.0") {
		t.Fatalf("expected JSON body in extract output (#6), got: %s", extJSON)
	}

	// 7. Stop session cleanly and render HTML report from the generated .zip trace (#51)!
	stopJSON := runCLI("session", "stop")
	var stopped struct {
		TraceArchive string `json:"trace_archive"`
	}
	if err := json.Unmarshal([]byte(stopJSON), &stopped); err != nil || !strings.HasSuffix(stopped.TraceArchive, ".zip") {
		t.Fatalf("session stop did not return .zip trace_archive: %s", stopJSON)
	}
	traceHTMLPath := filepath.Join(workDir, "trace-report.html")
	runCLI("trace", "view", stopped.TraceArchive, "--out", traceHTMLPath)
	htmlRaw, err := os.ReadFile(traceHTMLPath)
	if err != nil || !strings.Contains(string(htmlRaw), "Stratacat Agent Action Trace") {
		t.Fatalf("trace view did not produce valid HTML report from Gecko ZIP: err=%v", err)
	}

	// 8. Verify ZERO secret leakage across browser logs AND audit.query!
	auditJSON := runCLI("audit", "query", "--limit", "200")
	if strings.Contains(auditJSON, secretPassword) || strings.Contains(auditJSON, inlineSecret) {
		t.Fatalf("SECRET LEAKED into audit log!")
	}
	if strings.Contains(browserLog.String(), secretPassword) || strings.Contains(browserLog.String(), inlineSecret) {
		t.Fatalf("SECRET LEAKED into browser stdout/stderr log!")
	}
}
