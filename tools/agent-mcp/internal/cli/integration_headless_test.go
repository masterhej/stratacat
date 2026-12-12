package cli

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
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

	// Local fixture server with HTML form, password field, and application/json document.
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/json":
			w.Header().Set("Content-Type", "application/json")
			fmt.Fprint(w, `{"status":"ok","items":["alpha","beta"],"version":"1.2.0"}`)
		default:
			w.Header().Set("Content-Type", "text/html; charset=utf-8")
			fmt.Fprint(w, `<!doctype html><html><head><title>Headless Fixture</title></head><body>
				<h1>Stratacat Live Test</h1>
				<form id="login">
					<label for="u">Username</label><input id="u" type="text" name="username">
					<label for="p">Password</label><input id="p" type="password" name="password">
					<button id="go" type="button" onclick="document.getElementById('out').textContent='pwlen='+document.getElementById('p').value.length">Submit</button>
				</form>
				<div id="out">idle</div>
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
	os.MkdirAll(profileDir, 0700)
	os.MkdirAll(sockDir, 0700)

	mgmtFile := filepath.Join(profileDir, "agent-management.token")

	const secretPassword = "E2E_LIVE_SECRET_PASSWORD_12345!"
	t.Setenv("E2E_TEST_PASS", secretPassword)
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

	ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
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
		if strings.Contains(out.String(), secretPassword) || strings.Contains(errBuf.String(), secretPassword) {
			t.Fatalf("SECRET LEAKED during %v!", args)
		}
		return out.String()
	}

	// 1. Create an agent-enabled brand headlessly via Tier-3 management CLI (#11).
	agentCfg, _ := json.Marshal(map[string]any{
		"enabled":        true,
		"navigate_allow": []string{srv.URL},
	})
	runCLI("brand", "create", "--name", "E2E Brand", "--agent", string(agentCfg))

	// 2. Start session.
	runCLI("session", "start", "--brand", "E2E Brand", "--client-name", "e2e-test")

	// 3. Open HTML fixture, take compact snapshot, inject secret via fill-secret (#12), click Submit!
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
	findJSON := runCLI("find", opened.TabID, "--name", "Password")
	var found struct {
		Matches []struct {
			Ref string `json:"ref"`
		} `json:"matches"`
	}
	if err := json.Unmarshal([]byte(findJSON), &found); err != nil || len(found.Matches) == 0 {
		t.Fatalf("could not find Password field: %s", findJSON)
	}
	runCLI("fill-secret", opened.TabID, found.Matches[0].Ref, "e2e/login")

	goJSON := runCLI("find", opened.TabID, "--name", "Submit")
	var goFound struct {
		Matches []struct {
			Ref string `json:"ref"`
		} `json:"matches"`
	}
	if err := json.Unmarshal([]byte(goJSON), &goFound); err != nil || len(goFound.Matches) == 0 {
		t.Fatalf("could not find Submit button: %s", goJSON)
	}
	runCLI("click", opened.TabID, goFound.Matches[0].Ref)
	extHTML := runCLI("extract", opened.TabID, "--mode", "markdown")
	wantLen := fmt.Sprintf("pwlen=%d", len(secretPassword))
	if !strings.Contains(extHTML, wantLen) {
		t.Fatalf("expected %q in extracted page text, got: %s", wantLen, extHTML)
	}

	// 4. Navigate to application/json endpoint and verify extract works (#6)!
	runCLI("navigate", opened.TabID, srv.URL+"/json")
	runCLI("wait", opened.TabID, "--state", "complete", "--timeout-ms", "10000")
	extJSON := runCLI("extract", opened.TabID, "--mode", "markdown")
	if !strings.Contains(extJSON, "alpha") || !strings.Contains(extJSON, "1.2.0") {
		t.Fatalf("expected JSON body in extract output (#6), got: %s", extJSON)
	}

	// 5. Stop session cleanly.
	runCLI("session", "stop")
}
