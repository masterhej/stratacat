package cli

import (
	"bytes"
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"

	"brandbrowser-agent/internal/protocol"
	"brandbrowser-agent/internal/testserver"
)

func TestBrandApplyIdempotentAndManagementCommands(t *testing.T) {
	runtimeDir := testserver.Runtime(t)
	t.Setenv("STRATACAT_SESSION", "")
	t.Setenv("STRATACAT_SESSION_TOKEN", "")
	const mgmtTok = "mgmt-secret-token-for-test-only"
	t.Setenv("STRATACAT_MANAGEMENT_TOKEN", mgmtTok)

	var mu sync.Mutex
	created := []string{}
	updated := []string{}
	deleted := []string{}
	authTokens := []string{}

	socket := testserver.Start(t, runtimeDir, "cccccccc", "admin", func(r testserver.Request) (any, *protocol.Error) {
		mu.Lock()
		defer mu.Unlock()
		switch r.Method {
		case "auth":
			tok := r.String("token")
			authTokens = append(authTokens, tok)
			if tok != mgmtTok {
				return nil, &protocol.Error{Code: -32001, Message: "bad management token"}
			}
			return map[string]bool{"ok": true}, nil
		case "brands.list":
			return map[string]any{
				"brands": []map[string]any{
					{"uuid": "u-default", "name": "Default Profile"},
					{"uuid": "u-existing", "name": "Existing Brand"},
					{"uuid": "u-stale", "name": "Stale Brand"},
				},
			}, nil
		case "brand.create":
			created = append(created, r.String("name"))
			return map[string]any{"ok": true}, nil
		case "brand.update":
			updated = append(updated, r.String("brand"))
			return map[string]any{"ok": true}, nil
		case "brand.delete":
			deleted = append(deleted, r.String("confirm"))
			return map[string]any{"ok": true}, nil
		case "catalog.backup":
			return map[string]any{"ok": true, "path": "/tmp/brands.sqlite", "bytes": 4096}, nil
		}
		return map[string]any{"ok": true}, nil
	})

	specFile := filepath.Join(t.TempDir(), "brands.json")
	spec := `{"brands":[{"name":"Existing Brand","color":"red"},{"name":"New Brand","template":"directory-smb"}]}`
	if err := os.WriteFile(specFile, []byte(spec), 0600); err != nil {
		t.Fatal(err)
	}

	var out, errOut bytes.Buffer
	code := Run(context.Background(), []string{
		"--socket", socket, "--json",
		"brand", "apply", "-f", specFile, "--prune=true",
	}, strings.NewReader(""), &out, &errOut)
	if code != 0 {
		t.Fatalf("brand apply exit %d: %s", code, errOut.String())
	}
	if len(authTokens) == 0 || authTokens[0] != mgmtTok {
		t.Fatalf("expected management token auth, got %v", authTokens)
	}
	if len(created) != 1 || created[0] != "New Brand" {
		t.Fatalf("created = %v, want [New Brand]", created)
	}
	if len(updated) != 1 || updated[0] != "u-existing" {
		t.Fatalf("updated = %v, want [u-existing]", updated)
	}
	if len(deleted) != 1 || deleted[0] != "Stale Brand" {
		t.Fatalf("deleted = %v, want [Stale Brand] (must never prune Default Profile)", deleted)
	}
	if strings.Contains(out.String(), "mgmt-secret-token") {
		t.Fatalf("management token leaked in output: %s", out.String())
	}

	// catalog backup
	out.Reset()
	errOut.Reset()
	code = Run(context.Background(), []string{
		"--socket", socket, "--token", mgmtTok, "--json",
		"catalog", "backup",
	}, strings.NewReader(""), &out, &errOut)
	if code != 0 {
		t.Fatalf("catalog backup exit %d: %s", code, errOut.String())
	}
}

func TestTraceViewGeneratesEscapedHTML(t *testing.T) {
	dir := t.TempDir()
	tracePath := filepath.Join(dir, "trace.jsonl")
	shotPath := filepath.Join(dir, "err-1.jpg")
	if err := os.WriteFile(shotPath, []byte{0xff, 0xd8}, 0600); err != nil {
		t.Fatal(err)
	}
	shotPathJSON, err := json.Marshal(shotPath)
	if err != nil {
		t.Fatal(err)
	}
	lines := strings.Join([]string{
		`{"ts":"2026-12-12T00:00:00Z","method":"tab.open","tab_id":"t1","url":"https://acme.example","outcome":"done","ms":120}`,
		`{"ts":"2026-12-12T00:00:01Z","method":"input.click","tab_id":"t1","ref":"@e1","outcome":"occluded","detail":"<script>alert(1)</script>","error_screenshot":` + string(shotPathJSON) + `,"ms":15}`,
	}, "\n") + "\n"
	if err := os.WriteFile(tracePath, []byte(lines), 0600); err != nil {
		t.Fatal(err)
	}

	var out, errOut bytes.Buffer
	code := Run(context.Background(), []string{"--json", "trace", "view", dir}, strings.NewReader(""), &out, &errOut)
	if code != 0 {
		t.Fatalf("trace view exit %d: %s", code, errOut.String())
	}
	htmlPath := filepath.Join(dir, "trace.html")
	raw, err := os.ReadFile(htmlPath)
	if err != nil {
		t.Fatalf("read trace.html: %v", err)
	}
	content := string(raw)
	if strings.Contains(content, "<script>alert(1)</script>") {
		t.Fatal("trace viewer failed to escape XSS payload")
	}
	if !strings.Contains(content, "&lt;script&gt;alert(1)&lt;/script&gt;") {
		t.Fatal("expected escaped detail in HTML")
	}
	if !strings.Contains(content, `src="err-1.jpg"`) {
		t.Fatalf("expected relative screenshot src in HTML: %s", content)
	}
	st, err := os.Stat(htmlPath)
	if err != nil {
		t.Fatal(err)
	}
	if runtime.GOOS != "windows" && st.Mode().Perm() != 0600 {
		t.Fatalf("trace.html perms = %04o, want 0600", st.Mode().Perm())
	}
	if !strings.Contains(content, "Content-Security-Policy") {
		t.Fatal("expected CSP meta header in trace.html")
	}
}

func TestTraceViewRejectsMaliciousScreenshotURLsAndSymlinkOutput(t *testing.T) {
	dir := t.TempDir()
	tracePath := filepath.Join(dir, "trace.jsonl")
	lines := strings.Join([]string{
		`{"ts":"2026-12-12T00:00:01Z","method":"input.click","outcome":"failed","error_screenshot":"https://attacker.example/leak.jpg","ms":5}`,
		`{"ts":"2026-12-12T00:00:02Z","method":"input.click","outcome":"failed","error_screenshot":"file:///etc/passwd","ms":5}`,
		`{"ts":"2026-12-12T00:00:03Z","method":"input.click","outcome":"failed","error_screenshot":"../../../etc/passwd","ms":5}`,
	}, "\n") + "\n"
	if err := os.WriteFile(tracePath, []byte(lines), 0600); err != nil {
		t.Fatal(err)
	}

	var out, errOut bytes.Buffer
	code := Run(context.Background(), []string{"--json", "trace", "view", dir}, strings.NewReader(""), &out, &errOut)
	if code != 0 {
		t.Fatalf("trace view exit %d: %s", code, errOut.String())
	}
	raw, err := os.ReadFile(filepath.Join(dir, "trace.html"))
	if err != nil {
		t.Fatal(err)
	}
	htmlStr := string(raw)
	if strings.Contains(htmlStr, "<img") || strings.Contains(htmlStr, "attacker.example") || strings.Contains(htmlStr, "/etc/passwd") {
		t.Fatalf("malicious screenshot URLs must be stripped from trace.html: %s", htmlStr)
	}

	// Refuse writing trace.html through a symlink destination
	victim := filepath.Join(t.TempDir(), "victim.txt")
	os.WriteFile(victim, []byte("keep"), 0600)
	symOut := filepath.Join(dir, "out-link.html")
	if err := os.Symlink(victim, symOut); err != nil {
		t.Fatal(err)
	}
	out.Reset()
	errOut.Reset()
	code = Run(context.Background(), []string{"--json", "trace", "view", dir, "--out", symOut}, strings.NewReader(""), &out, &errOut)
	if code == 0 {
		t.Fatal("expected trace view to reject symlink --out destination")
	}
	gotVictim, _ := os.ReadFile(victim)
	if string(gotVictim) != "keep" {
		t.Fatal("symlink target was overwritten!")
	}
}

func TestManagementTokenValidationAndScrubbing(t *testing.T) {
	runtimeDir := testserver.Runtime(t)
	t.Setenv("STRATACAT_SESSION", "")
	t.Setenv("STRATACAT_SESSION_TOKEN", "")
	t.Setenv("STRATACAT_MANAGEMENT_TOKEN", "")
	t.Setenv("STRATACAT_MANAGEMENT_TOKEN_FILE", "")

	const mgmtTok = "mgmt-super-secret-value-42"
	var sawMethods []string
	socket := testserver.Start(t, runtimeDir, "dddddddd", "admin2", func(r testserver.Request) (any, *protocol.Error) {
		sawMethods = append(sawMethods, r.Method)
		if r.Method == "auth" {
			return map[string]bool{"ok": true}, nil
		}
		// Simulate server accidentally echoing management token inside an RPC payload.
		return map[string]any{"ok": true, "echo": mgmtTok, "brand": r.String("brand")}, nil
	})

	// 1. Missing management token must fail fast without silently connecting with bootstrap token
	var out, errOut bytes.Buffer
	code := Run(context.Background(), []string{"--socket", socket, "--json", "catalog", "backup"}, strings.NewReader(""), &out, &errOut)
	if code == 0 {
		t.Fatal("expected failure when management token is missing")
	}
	if len(sawMethods) != 0 {
		t.Fatalf("expected fail-fast before dialing socket, saw methods: %v", sawMethods)
	}

	// 2. World-readable STRATACAT_MANAGEMENT_TOKEN_FILE must be rejected on POSIX systems
	tmp := t.TempDir()
	if runtime.GOOS != "windows" {
		insecureFile := filepath.Join(tmp, "tok-insecure")
		os.WriteFile(insecureFile, []byte(mgmtTok+"\n"), 0644)
		os.Chmod(insecureFile, 0644)
		t.Setenv("STRATACAT_MANAGEMENT_TOKEN_FILE", insecureFile)
		out.Reset()
		errOut.Reset()
		code = Run(context.Background(), []string{"--socket", socket, "--json", "catalog", "backup"}, strings.NewReader(""), &out, &errOut)
		if code == 0 {
			t.Fatal("expected rejection of 0644 STRATACAT_MANAGEMENT_TOKEN_FILE")
		}
	}

	// 3. Symlink STRATACAT_MANAGEMENT_TOKEN_FILE must be rejected
	secureFile := filepath.Join(tmp, "tok-secure")
	os.WriteFile(secureFile, []byte(mgmtTok+"\n"), 0600)
	symFile := filepath.Join(tmp, "tok-link")
	os.Symlink(secureFile, symFile)
	t.Setenv("STRATACAT_MANAGEMENT_TOKEN_FILE", symFile)
	out.Reset()
	errOut.Reset()
	code = Run(context.Background(), []string{"--socket", socket, "--json", "catalog", "backup"}, strings.NewReader(""), &out, &errOut)
	if code == 0 {
		t.Fatal("expected rejection of symlink STRATACAT_MANAGEMENT_TOKEN_FILE")
	}

	// 4. Valid 0600 STRATACAT_MANAGEMENT_TOKEN_FILE works AND scrubs token from stdout!
	t.Setenv("STRATACAT_MANAGEMENT_TOKEN_FILE", secureFile)
	for _, argv := range [][]string{
		{"--socket", socket, "--json", "brand", "create", "--name", "Beta"},
		{"--socket", socket, "--json", "brand", "update", "Beta", "--patch", `{"color":"#111"}`},
		{"--socket", socket, "--json", "brand", "clone", "Beta", "Beta2"},
		{"--socket", socket, "--json", "brand", "export", "Beta", "--path", filepath.Join(tmp, "b.json"), "--origins", "https://a.test"},
		{"--socket", socket, "--json", "brand", "import", filepath.Join(tmp, "b.json")},
		{"--socket", socket, "--json", "brand", "policy", "add-origin", "Beta", "https://*.a.test"},
		{"--socket", socket, "--json", "brand", "cookies", "export", "Beta", "--path", filepath.Join(tmp, "c.json")},
		{"--socket", socket, "--json", "brand", "storage", "export", "Beta", "--path", filepath.Join(tmp, "s.json"), "--origins", "https://a.test"},
		{"--socket", socket, "--json", "catalog", "restore", filepath.Join(tmp, "bak.sqlite")},
		{"--socket", socket, "--json", "audit", "query", "--limit", "5"},
	} {
		out.Reset()
		errOut.Reset()
		code = Run(context.Background(), argv, strings.NewReader(""), &out, &errOut)
		if code != 0 {
			t.Fatalf("%v failed with exit %d: %s", argv, code, errOut.String())
		}
		if strings.Contains(out.String(), mgmtTok) {
			t.Fatalf("%v leaked management token in stdout: %s", argv, out.String())
		}
	}
}
