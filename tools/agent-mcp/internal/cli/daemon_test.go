package cli

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"brandbrowser-agent/internal/client"
	"brandbrowser-agent/internal/protocol"
	"brandbrowser-agent/internal/testserver"
)

func TestDaemonUserJSCompactMemoryBlockPreservation(t *testing.T) {
	profileDir := t.TempDir()
	userJS := filepath.Join(profileDir, "user.js")

	initial := "// Existing user prefs\nuser_pref(\"privacy.resistFingerprinting\", false);\n"
	if err := os.WriteFile(userJS, []byte(initial), 0o600); err != nil {
		t.Fatal(err)
	}

	if err := syncDaemonMemoryProfileUserJS(profileDir, "compact"); err != nil {
		t.Fatalf("sync compact failed: %v", err)
	}
	firstRaw, err := os.ReadFile(userJS)
	if err != nil {
		t.Fatal(err)
	}
	first := string(firstRaw)
	for _, want := range []string{
		`user_pref("privacy.resistFingerprinting", false);`,
		managedUserJSStart,
		`user_pref("dom.ipc.processCount", 4);`,
		`user_pref("browser.sessionhistory.max_total_viewers", 1);`,
		`user_pref("browser.cache.memory.capacity", 65536);`,
		`user_pref("stratacat.unloader.interval_ms", 30000);`,
		`user_pref("stratacat.unloader.idle_minutes", 5);`,
		`user_pref("stratacat.memory.profile", "compact");`,
		managedUserJSEnd,
	} {
		if !strings.Contains(first, want) {
			t.Fatalf("compact user.js missing %q:\n%s", want, first)
		}
	}

	// Append a trailing user pref and re-sync: both before and after prefs remain intact with a single managed block.
	trailing := `user_pref("browser.startup.homepage", "about:blank");` + "\n"
	if err := os.WriteFile(userJS, []byte(first+trailing), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := syncDaemonMemoryProfileUserJS(profileDir, "compact"); err != nil {
		t.Fatalf("second sync compact failed: %v", err)
	}
	secondRaw, err := os.ReadFile(userJS)
	if err != nil {
		t.Fatal(err)
	}
	second := string(secondRaw)
	if strings.Count(second, managedUserJSStart) != 1 || strings.Count(second, managedUserJSEnd) != 1 {
		t.Fatalf("managed block duplicated on idempotent sync:\n%s", second)
	}
	if !strings.Contains(second, `user_pref("privacy.resistFingerprinting", false);`) ||
		!strings.Contains(second, `user_pref("browser.startup.homepage", "about:blank");`) {
		t.Fatalf("user prefs outside managed block were lost:\n%s", second)
	}

	// Switching to standard removes the managed block while preserving both user prefs.
	if err := syncDaemonMemoryProfileUserJS(profileDir, "standard"); err != nil {
		t.Fatalf("sync standard failed: %v", err)
	}
	standardRaw, err := os.ReadFile(userJS)
	if err != nil {
		t.Fatal(err)
	}
	standard := string(standardRaw)
	if strings.Contains(standard, managedUserJSStart) || strings.Contains(standard, "stratacat.memory.profile") {
		t.Fatalf("standard profile left managed block behind:\n%s", standard)
	}
	if !strings.Contains(standard, `user_pref("privacy.resistFingerprinting", false);`) ||
		!strings.Contains(standard, `user_pref("browser.startup.homepage", "about:blank");`) {
		t.Fatalf("standard sync damaged user prefs:\n%s", standard)
	}

	// Symlink user.js is rejected.
	if runtime.GOOS != "windows" {
		symDir := t.TempDir()
		target := filepath.Join(t.TempDir(), "target.js")
		if err := os.WriteFile(target, []byte("// target\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(target, filepath.Join(symDir, "user.js")); err != nil {
			t.Fatal(err)
		}
		if err := syncDaemonMemoryProfileUserJS(symDir, "compact"); err == nil || !strings.Contains(err.Error(), "symlink") {
			t.Fatalf("expected symlink rejection for user.js, got: %v", err)
		}
	}
}

func TestDaemonHeadlessAutoDetectionAndEnv(t *testing.T) {
	t.Setenv("DISPLAY", "")
	t.Setenv("WAYLAND_DISPLAY", "")

	// No DISPLAY or WAYLAND_DISPLAY -> headless by default.
	headless, err := resolveDaemonHeadless(daemonConfig{})
	if err != nil || !headless {
		t.Fatalf("no display -> headless=(%v, %v), want (true, nil)", headless, err)
	}
	args := buildDaemonChildArgs(daemonConfig{
		profileDir:          "/tmp/prof",
		instanceName:        "agentd",
		management:          true,
		requireClientTokens: true,
	}, headless)
	joined := strings.Join(args, " ")
	for _, want := range []string{"--agent", "--no-first-run", "--no-remote", "--profile /tmp/prof", "--agent-instance agentd", "--headless", "--agent-management", "--agent-require-client-tokens"} {
		if !strings.Contains(joined, want) {
			t.Fatalf("child args %q missing %q", joined, want)
		}
	}
	env := buildDaemonChildEnv([]string{"PATH=/usr/bin", "NOTIFY_SOCKET=/run/notify.sock"}, daemonConfig{
		instanceName:  "agentd",
		socketDir:     "/tmp/sock",
		memoryProfile: "compact",
	}, true)
	envMap := envSliceToMap(env)
	if envMap["MOZ_HEADLESS"] != "1" || envMap["STRATACAT_MEMORY_PROFILE"] != "compact" || envMap["STRATACAT_AGENT_SOCKET_DIR"] != "/tmp/sock" {
		t.Fatalf("unexpected headless child env: %v", envMap)
	}
	if _, leaked := envMap["NOTIFY_SOCKET"]; leaked {
		t.Fatalf("NOTIFY_SOCKET must not be forwarded to child: %v", envMap)
	}

	// DISPLAY set -> headful unless --headless is explicitly set.
	t.Setenv("DISPLAY", ":99")
	headless, err = resolveDaemonHeadless(daemonConfig{})
	if err != nil || headless {
		t.Fatalf("DISPLAY=:99 -> headless=(%v, %v), want (false, nil)", headless, err)
	}
	headfulArgs := buildDaemonChildArgs(daemonConfig{profileDir: "/tmp/prof", instanceName: "agentd"}, headless)
	if strings.Contains(strings.Join(headfulArgs, " "), "--headless") {
		t.Fatalf("headful args unexpectedly included --headless: %v", headfulArgs)
	}
	headfulEnv := envSliceToMap(buildDaemonChildEnv([]string{"MOZ_HEADLESS=1"}, daemonConfig{instanceName: "agentd", memoryProfile: "standard"}, false))
	if _, stillSet := headfulEnv["MOZ_HEADLESS"]; stillSet {
		t.Fatalf("headful mode must unset MOZ_HEADLESS: %v", headfulEnv)
	}

	// Explicit --headless overrides DISPLAY.
	headless, err = resolveDaemonHeadless(daemonConfig{headless: true})
	if err != nil || !headless {
		t.Fatalf("DISPLAY=:99 with --headless -> (%v, %v), want (true, nil)", headless, err)
	}

	// WAYLAND_DISPLAY alone -> headful.
	t.Setenv("DISPLAY", "")
	t.Setenv("WAYLAND_DISPLAY", "wayland-0")
	headless, err = resolveDaemonHeadless(daemonConfig{})
	if err != nil || headless {
		t.Fatalf("WAYLAND_DISPLAY -> headless=(%v, %v), want (false, nil)", headless, err)
	}

	// Both --headless and --headful -> error.
	if _, err := resolveDaemonHeadless(daemonConfig{headless: true, headful: true}); err == nil {
		t.Fatal("expected mutually exclusive error for headless+headful")
	}
}

func TestDaemonStartupPreAuthHealthSDNotifyAndCleanShutdown(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("unix process group and shell helper test")
	}
	t.Setenv("DISPLAY", "")
	t.Setenv("WAYLAND_DISPLAY", "")
	t.Setenv("STRATACAT_CLIENT_TOKEN", "")
	t.Setenv("STRATACAT_CLIENT_TOKEN_FILE", "")

	runtimeDir := testserver.Runtime(t)
	socket := testserver.Start(t, runtimeDir, "daem0001", "daemonprof", func(r testserver.Request) (any, *protocol.Error) {
		if r.Method == "agent.health" {
			return map[string]any{"ok": true, "browser_version": "128.4-daemon", "sessions": 1, "tabs": 3}, nil
		}
		return nil, &protocol.Error{Code: -32601, Message: "unexpected " + r.Method}
	})

	// Tag instance_name and require_client_tokens=true (no auth_token) to verify pre-auth health monitoring.
	metaPath := strings.TrimSuffix(socket, ".sock") + ".json"
	rawMeta, err := os.ReadFile(metaPath)
	if err != nil {
		t.Fatal(err)
	}
	var doc map[string]any
	if err := json.Unmarshal(rawMeta, &doc); err != nil {
		t.Fatal(err)
	}
	doc["instance_name"] = "agentd-test"
	doc["require_client_tokens"] = true
	delete(doc, "auth_token")
	encodedMeta, err := json.Marshal(doc)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(metaPath, encodedMeta, 0o600); err != nil {
		t.Fatal(err)
	}

	// Set up sd_notify unixgram listener.
	notifyDir, err := os.MkdirTemp("/tmp", "sc-daemon-sdn-*")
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

	var notifyMu sync.Mutex
	var notifications []string
	notifyDone := make(chan struct{})
	go func() {
		defer close(notifyDone)
		buf := make([]byte, 4096)
		for {
			n, _, rerr := notifyConn.ReadFromUnix(buf)
			if rerr != nil {
				return
			}
			notifyMu.Lock()
			notifications = append(notifications, string(buf[:n]))
			notifyMu.Unlock()
		}
	}()

	tmp := t.TempDir()
	profileDir := filepath.Join(tmp, "profile")
	sockDir := filepath.Join(tmp, "sockets")
	pidFile := filepath.Join(tmp, "daemon.pid")
	argsFile := filepath.Join(tmp, "args.txt")
	envFile := filepath.Join(tmp, "env.txt")
	pidsFile := filepath.Join(tmp, "child_pids.txt")
	pidsTmp := filepath.Join(tmp, "child_pids.tmp")

	fakeBin := filepath.Join(tmp, "fake-stratacat.sh")
	script := "#!/bin/sh\n" +
		"printf '%s\\n' \"$@\" > \"" + argsFile + "\"\n" +
		"printf 'MOZ_HEADLESS=%s\\nSTRATACAT_MEMORY_PROFILE=%s\\nSTRATACAT_INSTANCE=%s\\n' \"$MOZ_HEADLESS\" \"$STRATACAT_MEMORY_PROFILE\" \"$STRATACAT_INSTANCE\" > \"" + envFile + "\"\n" +
		"sleep 30 >/dev/null 2>&1 &\n" +
		"GRANDCHILD=$!\n" +
		"printf '%s\\n%s\\n' \"$$\" \"$GRANDCHILD\" > \"" + pidsTmp + "\"\n" +
		"mv \"" + pidsTmp + "\" \"" + pidsFile + "\"\n" +
		"while true; do sleep 1; done\n"
	if err := os.WriteFile(fakeBin, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	var out, errBuf bytes.Buffer
	done := make(chan error, 1)
	go func() {
		done <- runDaemon(ctx, daemonConfig{
			stratacatBin:        fakeBin,
			profileDir:          profileDir,
			instanceName:        "agentd-test",
			socketDir:           sockDir,
			management:          true,
			requireClientTokens: true,
			memoryProfile:       "compact",
			healthInterval:      50 * time.Millisecond,
			probeTimeout:        1 * time.Second,
			startupTimeout:      5 * time.Second,
			maxFailures:         3,
			backoffMin:          20 * time.Millisecond,
			backoffMax:          100 * time.Millisecond,
			pidFile:             pidFile,
			gracefulStopTimeout: 3 * time.Second,
		}, &out, &errBuf)
	}()

	// Wait for READY=1 notification and child PIDs file.
	deadline := time.Now().Add(5 * time.Second)
	for {
		notifyMu.Lock()
		joined := strings.Join(notifications, "\n---\n")
		notifyMu.Unlock()
		if strings.Contains(joined, "READY=1") && strings.Contains(joined, "WATCHDOG=1") {
			if _, err := os.Stat(pidsFile); err == nil {
				break
			}
		}
		if time.Now().After(deadline) {
			cancel()
			<-done
			t.Fatalf("timed out waiting for READY=1 and child startup; notifications=%q stderr=%q", joined, errBuf.String())
		}
		time.Sleep(20 * time.Millisecond)
	}

	// Verify profileDir and socketDir mode 0700, pidFile exists, and user.js written.
	if st, err := os.Stat(profileDir); err != nil || st.Mode().Perm() != 0o700 {
		t.Fatalf("profileDir stat = (%v, %v), want mode 0700", st, err)
	}
	if st, err := os.Stat(sockDir); err != nil || st.Mode().Perm() != 0o700 {
		t.Fatalf("socketDir stat = (%v, %v), want mode 0700", st, err)
	}
	if pidBytes, err := os.ReadFile(pidFile); err != nil || strings.TrimSpace(string(pidBytes)) != strconv.Itoa(os.Getpid()) {
		t.Fatalf("pidFile = (%q, %v), want %d", string(pidBytes), err, os.Getpid())
	}
	if userJS, err := os.ReadFile(filepath.Join(profileDir, "user.js")); err != nil || !strings.Contains(string(userJS), `user_pref("dom.ipc.processCount", 4);`) {
		t.Fatalf("compact user.js not written: %q (%v)", string(userJS), err)
	}

	// Cancel context (simulating SIGTERM/SIGINT under tini).
	cancel()
	select {
	case runErr := <-done:
		if runErr != nil {
			t.Fatalf("runDaemon returned error on clean shutdown: %v", runErr)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("runDaemon did not shut down cleanly")
	}

	// pidFile must be removed on exit.
	if _, err := os.Stat(pidFile); !os.IsNotExist(err) {
		t.Fatalf("pidFile survived shutdown: %v", err)
	}

	// Verify STOPPING=1 was sent via sd_notify (allow brief scheduling window for unixgram read).
	stopDeadline := time.Now().Add(500 * time.Millisecond)
	var allNotify string
	for {
		notifyMu.Lock()
		allNotify = strings.Join(notifications, "\n---\n")
		notifyMu.Unlock()
		if strings.Contains(allNotify, "STOPPING=1") || time.Now().After(stopDeadline) {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	notifyConn.Close()
	<-notifyDone
	notifyMu.Lock()
	allNotify = strings.Join(notifications, "\n---\n")
	notifyMu.Unlock()
	if !strings.Contains(allNotify, "STOPPING=1") {
		t.Fatalf("expected STOPPING=1 sd_notify on shutdown, got: %q", allNotify)
	}

	// Verify child argv and env.
	argsRaw, err := os.ReadFile(argsFile)
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"--agent", "--no-first-run", "--no-remote", "--headless", "--agent-management", "--agent-require-client-tokens", "agentd-test"} {
		if !strings.Contains(string(argsRaw), want) {
			t.Fatalf("fake binary args missing %q:\n%s", want, string(argsRaw))
		}
	}
	envRaw, err := os.ReadFile(envFile)
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"MOZ_HEADLESS=1", "STRATACAT_MEMORY_PROFILE=compact", "STRATACAT_INSTANCE=agentd-test"} {
		if !strings.Contains(string(envRaw), want) {
			t.Fatalf("fake binary env missing %q:\n%s", want, string(envRaw))
		}
	}

	// Verify both child AND background grandchild processes are dead (zero leaked processes).
	pidsRaw, err := os.ReadFile(pidsFile)
	if err != nil {
		t.Fatal(err)
	}
	for _, line := range strings.Split(strings.TrimSpace(string(pidsRaw)), "\n") {
		pid, err := strconv.Atoi(strings.TrimSpace(line))
		if err != nil || pid <= 0 {
			t.Fatalf("invalid recorded PID %q", line)
		}
		waitProcessDead(t, pid, 2*time.Second)
	}
}

func TestDaemonCrashRestartExponentialBackoff(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("unix shell helper test")
	}
	t.Setenv("NOTIFY_SOCKET", "")

	tmp := t.TempDir()
	logFile := filepath.Join(tmp, "launches.log")
	fakeBin := filepath.Join(tmp, "crash.sh")
	script := "#!/bin/sh\necho launch >> \"" + logFile + "\"\nexit 1\n"
	if err := os.WriteFile(fakeBin, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	var out, errBuf bytes.Buffer
	done := make(chan error, 1)
	start := time.Now()
	go func() {
		done <- runDaemon(ctx, daemonConfig{
			stratacatBin:   fakeBin,
			profileDir:     filepath.Join(tmp, "prof"),
			instanceName:   "crash-test",
			headless:       true,
			healthInterval: 20 * time.Millisecond,
			probeTimeout:   50 * time.Millisecond,
			startupTimeout: 1 * time.Second,
			backoffMin:     40 * time.Millisecond,
			backoffMax:     160 * time.Millisecond,
			healthProbe: func(context.Context, client.Target) (string, error) {
				return "", errors.New("not ready")
			},
		}, &out, &errBuf)
	}()

	// Wait for at least 3 crash-restarts (backoff: 40ms + 80ms = >=120ms).
	deadline := time.Now().Add(4 * time.Second)
	for {
		raw, err := os.ReadFile(logFile)
		if err == nil && len(strings.Split(strings.TrimSpace(string(raw)), "\n")) >= 3 {
			break
		}
		if time.Now().After(deadline) {
			cancel()
			<-done
			t.Fatalf("expected >=3 launches, got %q (stderr=%q)", string(raw), errBuf.String())
		}
		time.Sleep(15 * time.Millisecond)
	}
	elapsed := time.Since(start)
	cancel()
	if err := <-done; err != nil {
		t.Fatalf("runDaemon returned error on cancel: %v", err)
	}
	if elapsed < 100*time.Millisecond {
		t.Fatalf("restarts happened too fast (%s), exponential backoff was not applied", elapsed)
	}
	if !strings.Contains(errBuf.String(), "restarting in 40ms") || !strings.Contains(errBuf.String(), "restarting in 80ms") {
		t.Fatalf("stderr missing exponential backoff progression:\n%s", errBuf.String())
	}
}

func TestDaemonHealthFailureRestart(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("unix shell helper test")
	}
	t.Setenv("NOTIFY_SOCKET", "")

	tmp := t.TempDir()
	pidsFile := filepath.Join(tmp, "pids.log")
	fakeBin := filepath.Join(tmp, "stay.sh")
	script := "#!/bin/sh\necho \"$$\" >> \"" + pidsFile + "\"\nwhile true; do sleep 1; done\n"
	if err := os.WriteFile(fakeBin, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}

	var probes atomic.Int32
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	var out, errBuf bytes.Buffer
	done := make(chan error, 1)
	go func() {
		done <- runDaemon(ctx, daemonConfig{
			stratacatBin:        fakeBin,
			profileDir:          filepath.Join(tmp, "prof"),
			instanceName:        "health-restart",
			headless:            true,
			healthInterval:      25 * time.Millisecond,
			probeTimeout:        100 * time.Millisecond,
			startupTimeout:      2 * time.Second,
			maxFailures:         2,
			backoffMin:          20 * time.Millisecond,
			backoffMax:          80 * time.Millisecond,
			gracefulStopTimeout: 2 * time.Second,
			healthProbe: func(context.Context, client.Target) (string, error) {
				raw, _ := os.ReadFile(pidsFile)
				pidLines := 0
				for _, l := range strings.Split(strings.TrimSpace(string(raw)), "\n") {
					if strings.TrimSpace(l) != "" {
						pidLines++
					}
				}
				if pidLines == 0 {
					return "", errors.New("child starting")
				}
				if pidLines >= 2 {
					return "agent healthy (test)", nil
				}
				if probes.Add(1) == 1 {
					return "agent healthy (test)", nil
				}
				return "", errors.New("simulated hung browser")
			},
		}, &out, &errBuf)
	}()

	// Wait until a second child PID has been spawned after maxFailures=2 consecutive probe failures.
	deadline := time.Now().Add(5 * time.Second)
	var pids []int
	for {
		raw, err := os.ReadFile(pidsFile)
		if err == nil {
			lines := strings.Split(strings.TrimSpace(string(raw)), "\n")
			if len(lines) >= 2 {
				pids = pids[:0]
				for _, l := range lines {
					if p, perr := strconv.Atoi(strings.TrimSpace(l)); perr == nil && p > 0 {
						pids = append(pids, p)
					}
				}
				if len(pids) >= 2 && pids[0] != pids[1] {
					break
				}
			}
		}
		if time.Now().After(deadline) {
			cancel()
			<-done
			t.Fatalf("expected daemon to restart hung child; pids=%v stderr=%q", pids, errBuf.String())
		}
		time.Sleep(20 * time.Millisecond)
	}

	cancel()
	if err := <-done; err != nil {
		t.Fatalf("runDaemon returned error: %v", err)
	}
	for _, pid := range pids {
		waitProcessDead(t, pid, 2*time.Second)
	}
	if !strings.Contains(errBuf.String(), "consecutive health probe failures") {
		t.Fatalf("stderr missing health failure restart log:\n%s", errBuf.String())
	}
}

func envSliceToMap(env []string) map[string]string {
	m := make(map[string]string, len(env))
	for _, entry := range env {
		if k, v, ok := strings.Cut(entry, "="); ok {
			m[k] = v
		}
	}
	return m
}

func waitProcessDead(t *testing.T, pid int, timeout time.Duration) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for {
		proc, err := os.FindProcess(pid)
		if err != nil {
			return
		}
		if err := proc.Signal(syscall.Signal(0)); err != nil {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("process %d is still alive after shutdown", pid)
		}
		time.Sleep(20 * time.Millisecond)
	}
}
