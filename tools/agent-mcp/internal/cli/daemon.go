package cli

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"

	"brandbrowser-agent/internal/browser"
	"brandbrowser-agent/internal/client"
)

const (
	managedUserJSStart = "// BEGIN STRATACAT MANAGED MEMORY PROFILE (do not edit between markers)"
	managedUserJSEnd   = "// END STRATACAT MANAGED MEMORY PROFILE"
)

type daemonConfig struct {
	stratacatBin        string
	profileDir          string
	instanceName        string
	socketDir           string
	headless            bool
	headful             bool
	management          bool
	requireClientTokens bool
	memoryProfile       string
	healthInterval      time.Duration
	probeTimeout        time.Duration
	startupTimeout      time.Duration
	maxFailures         int
	backoffMin          time.Duration
	backoffMax          time.Duration
	pidFile             string
	extraArgs           []string
	jsonOutput          bool
	scrubTokens         []string

	// Optional internal overrides for testing; zero values use production defaults.
	gracefulStopTimeout time.Duration
	healthyResetAfter   time.Duration
	healthProbe         func(ctx context.Context, target client.Target) (string, error)
}

// Serialize child and supervisor records even when both streams share a writer.
type daemonLogger struct {
	mu         sync.Mutex
	jsonOutput bool
	tokens     []string
}

func (l *daemonLogger) emit(w io.Writer, event, message string, err error) error {
	if w == nil {
		return nil
	}
	message = browser.ScrubSensitiveText(message, l.tokens...)
	var detail string
	if err != nil {
		detail = browser.ScrubSensitiveText(err.Error(), l.tokens...)
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.jsonOutput {
		return json.NewEncoder(w).Encode(map[string]string{"event": event, "message": message, "error": detail})
	}
	if event != "child_stdout" && event != "child_stderr" {
		message = "stratacat-agent daemon: " + message
		if detail != "" {
			message += ": " + detail
		}
	}
	_, writeErr := fmt.Fprintln(w, message)
	return writeErr
}

// Pipe writes can split a token anywhere. Scrub complete lines and discard
// oversized records instead of leaking a prefix or buffering without bound.
type daemonChildWriter struct {
	mu      sync.Mutex
	log     *daemonLogger
	dest    io.Writer
	event   string
	line    []byte
	discard bool
}

func (w *daemonChildWriter) Write(p []byte) (int, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	n := len(p)
	for len(p) > 0 {
		part, rest, newline := bytes.Cut(p, []byte{'\n'})
		if len(w.line)+len(part) > 1<<20 {
			w.discard = true
		}
		if !w.discard {
			w.line = append(w.line, part...)
		}
		if newline {
			if err := w.flushLine(); err != nil {
				return n - len(p), err
			}
		}
		p = rest
	}
	return n, nil
}

// Called under the writer lock or after cmd.Wait has drained both pipes.
func (w *daemonChildWriter) flushLine() error {
	message := string(w.line)
	if w.discard {
		message = "[oversized child output line omitted]"
	}
	w.line = w.line[:0]
	w.discard = false
	return w.log.emit(w.dest, w.event, message, nil)
}

func (w *daemonChildWriter) finish() {
	if len(w.line) > 0 || w.discard {
		_ = w.flushLine()
	}
}

func isExecutableFile(path string) bool {
	info, err := os.Stat(path)
	if err != nil || info.IsDir() || !info.Mode().IsRegular() {
		return false
	}
	if runtime.GOOS == "windows" {
		return true
	}
	return info.Mode().Perm()&0o111 != 0
}

func resolveStratacatBinary(explicit string) string {
	if trimmed := strings.TrimSpace(explicit); trimmed != "" {
		return trimmed
	}
	if envBin := strings.TrimSpace(os.Getenv("STRATACAT_BIN")); envBin != "" {
		return envBin
	}
	if path, err := exec.LookPath("stratacat"); err == nil && path != "" {
		return path
	}
	if exe, err := os.Executable(); err == nil && exe != "" {
		siblingName := "stratacat"
		if runtime.GOOS == "windows" {
			siblingName = "stratacat.exe"
		}
		sibling := filepath.Join(filepath.Dir(exe), siblingName)
		if isExecutableFile(sibling) {
			return sibling
		}
	}
	if runtime.GOOS != "windows" && isExecutableFile("/opt/stratacat/stratacat") {
		return "/opt/stratacat/stratacat"
	}
	return "stratacat"
}

func resolveDaemonHeadless(cfg daemonConfig) (bool, error) {
	if cfg.headless && cfg.headful {
		return false, invalidParamsError(errors.New("daemon --headless and --headful are mutually exclusive"))
	}
	if cfg.headless {
		return true, nil
	}
	if cfg.headful {
		return false, nil
	}
	if strings.TrimSpace(os.Getenv("DISPLAY")) != "" || strings.TrimSpace(os.Getenv("WAYLAND_DISPLAY")) != "" {
		return false, nil
	}
	return true, nil
}

func normalizeDaemonConfig(cfg daemonConfig) (daemonConfig, bool, error) {
	useHeadless, err := resolveDaemonHeadless(cfg)
	if err != nil {
		return cfg, false, err
	}
	cfg.stratacatBin = resolveStratacatBinary(cfg.stratacatBin)
	cfg.instanceName = strings.TrimSpace(cfg.instanceName)
	if cfg.instanceName == "" {
		cfg.instanceName = "agentd"
	}
	cfg.profileDir = strings.TrimSpace(cfg.profileDir)
	if cfg.profileDir == "" {
		if stateHome := strings.TrimSpace(os.Getenv("XDG_STATE_HOME")); filepath.IsAbs(stateHome) {
			cfg.profileDir = filepath.Join(stateHome, "stratacat", "profiles", cfg.instanceName)
		} else if home, herr := os.UserHomeDir(); herr == nil && filepath.IsAbs(home) {
			cfg.profileDir = filepath.Join(home, ".local", "state", "stratacat", "profiles", cfg.instanceName)
		} else {
			return cfg, false, invalidParamsError(errors.New("daemon requires --profile-dir"))
		}
	}
	cfg.profileDir = filepath.Clean(cfg.profileDir)
	cfg.socketDir = strings.TrimSpace(cfg.socketDir)
	if cfg.socketDir != "" {
		cfg.socketDir = filepath.Clean(cfg.socketDir)
	}
	cfg.pidFile = strings.TrimSpace(cfg.pidFile)
	cfg.memoryProfile = strings.ToLower(strings.TrimSpace(cfg.memoryProfile))
	if cfg.memoryProfile == "" {
		cfg.memoryProfile = "compact"
	}
	if cfg.memoryProfile != "compact" && cfg.memoryProfile != "standard" {
		return cfg, false, invalidParamsError(fmt.Errorf("daemon --memory-profile must be compact or standard, got %q", cfg.memoryProfile))
	}
	if cfg.healthInterval == 0 {
		cfg.healthInterval = 5 * time.Second
	} else if cfg.healthInterval < 0 {
		return cfg, false, invalidParamsError(errors.New("daemon --health-interval must be positive"))
	}
	if cfg.probeTimeout == 0 {
		cfg.probeTimeout = 2 * time.Second
	} else if cfg.probeTimeout < 0 {
		return cfg, false, invalidParamsError(errors.New("daemon --probe-timeout must be positive"))
	}
	if cfg.startupTimeout == 0 {
		cfg.startupTimeout = 60 * time.Second
	} else if cfg.startupTimeout < 0 {
		return cfg, false, invalidParamsError(errors.New("daemon --startup-timeout must be positive"))
	}
	if cfg.maxFailures == 0 {
		cfg.maxFailures = 6
	} else if cfg.maxFailures < 0 {
		return cfg, false, invalidParamsError(errors.New("daemon --max-failures must be positive"))
	}
	if cfg.backoffMin == 0 {
		cfg.backoffMin = 1 * time.Second
	} else if cfg.backoffMin < 0 {
		return cfg, false, invalidParamsError(errors.New("daemon --backoff-min must be positive"))
	}
	if cfg.backoffMax == 0 {
		cfg.backoffMax = max(30*time.Second, cfg.backoffMin)
	} else if cfg.backoffMax < 0 {
		return cfg, false, invalidParamsError(errors.New("daemon --backoff-max must be positive"))
	}
	if cfg.backoffMax < cfg.backoffMin {
		return cfg, false, invalidParamsError(errors.New("daemon --backoff-max must be >= --backoff-min"))
	}
	if cfg.gracefulStopTimeout <= 0 {
		cfg.gracefulStopTimeout = 15 * time.Second
	}
	if cfg.healthyResetAfter <= 0 {
		cfg.healthyResetAfter = 60 * time.Second
	}
	return cfg, useHeadless, nil
}

func ensureDaemonPrivateDir(dir string) (string, error) {
	abs, err := filepath.Abs(dir)
	if err != nil {
		return "", err
	}
	if info, err := os.Lstat(abs); err == nil {
		if info.Mode()&os.ModeSymlink != 0 {
			return "", withErrorCode("symlink_rejected", fmt.Errorf("refusing symlink directory: %s", abs))
		}
		if !info.IsDir() {
			return "", invalidParamsError(fmt.Errorf("path is not a directory: %s", abs))
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return "", err
	}
	if err := os.MkdirAll(abs, 0o700); err != nil {
		return "", err
	}
	if runtime.GOOS != "windows" {
		if err := os.Chmod(abs, 0o700); err != nil {
			return "", err
		}
	}
	return abs, nil
}

func writeDaemonFileAtomic(path string, data []byte, perm os.FileMode) error {
	if info, err := os.Lstat(path); err == nil {
		if info.Mode()&os.ModeSymlink != 0 {
			return withErrorCode("symlink_rejected", fmt.Errorf("refusing symlink file: %s", path))
		}
		if !info.Mode().IsRegular() {
			return invalidParamsError(fmt.Errorf("target path is not a regular file: %s", path))
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return err
	}
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(dir, ".stratacat-tmp-*")
	if err != nil {
		return err
	}
	tmpPath := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpPath)
		}
	}()
	if runtime.GOOS != "windows" {
		if err := tmp.Chmod(perm); err != nil {
			_ = tmp.Close()
			return err
		}
	}
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmpPath, path); err != nil {
		return err
	}
	cleanup = false
	return nil
}

func compactMemoryUserJSBlock() string {
	return strings.Join([]string{
		managedUserJSStart,
		`user_pref("dom.ipc.processCount", 4);`,
		`user_pref("browser.sessionhistory.max_total_viewers", 1);`,
		`user_pref("browser.cache.memory.capacity", 65536);`,
		`user_pref("stratacat.unloader.interval_ms", 30000);`,
		`user_pref("stratacat.unloader.idle_minutes", 5);`,
		`user_pref("stratacat.memory.profile", "compact");`,
		managedUserJSEnd,
	}, "\n")
}

func syncDaemonMemoryProfileUserJS(profileDir, memoryProfile string) error {
	userJSPath := filepath.Join(profileDir, "user.js")
	var existing string
	if info, err := os.Lstat(userJSPath); err == nil {
		if info.Mode()&os.ModeSymlink != 0 {
			return withErrorCode("symlink_rejected", fmt.Errorf("refusing symlink user.js: %s", userJSPath))
		}
		if !info.Mode().IsRegular() {
			return invalidParamsError(fmt.Errorf("user.js must be a regular file: %s", userJSPath))
		}
		raw, err := os.ReadFile(userJSPath)
		if err != nil {
			return err
		}
		existing = string(raw)
	} else if !errors.Is(err, os.ErrNotExist) {
		return err
	}

	startIdx := strings.Index(existing, managedUserJSStart)
	endRel := -1
	if startIdx >= 0 {
		endRel = strings.Index(existing[startIdx:], managedUserJSEnd)
	}

	var updated string
	if startIdx >= 0 && endRel >= 0 {
		before := existing[:startIdx]
		afterIdx := startIdx + endRel + len(managedUserJSEnd)
		if afterIdx < len(existing) && existing[afterIdx] == '\r' {
			afterIdx++
		}
		if afterIdx < len(existing) && existing[afterIdx] == '\n' {
			afterIdx++
		}
		after := existing[afterIdx:]
		if memoryProfile == "compact" {
			updated = before + compactMemoryUserJSBlock() + "\n" + after
		} else {
			updated = before + after
		}
	} else {
		if memoryProfile != "compact" {
			return nil
		}
		if existing != "" && !strings.HasSuffix(existing, "\n") {
			existing += "\n"
		}
		updated = existing + compactMemoryUserJSBlock() + "\n"
	}

	if updated == existing && existing != "" {
		return nil
	}
	return writeDaemonFileAtomic(userJSPath, []byte(updated), 0o600)
}

func buildDaemonChildArgs(cfg daemonConfig, useHeadless bool) []string {
	args := []string{
		"--agent",
		"--no-first-run",
		"--no-remote",
		"--profile", cfg.profileDir,
		"--agent-instance", cfg.instanceName,
	}
	if useHeadless {
		args = append(args, "--headless")
	}
	if cfg.management {
		args = append(args, "--agent-management")
	}
	if cfg.requireClientTokens {
		args = append(args, "--agent-require-client-tokens")
	}
	if len(cfg.extraArgs) > 0 {
		args = append(args, cfg.extraArgs...)
	}
	return args
}

func setEnvKey(env []string, key, value string) []string {
	prefix := key + "="
	for i, entry := range env {
		if strings.HasPrefix(entry, prefix) {
			env[i] = prefix + value
			return env
		}
	}
	return append(env, prefix+value)
}

func unsetEnvKey(env []string, key string) []string {
	prefix := key + "="
	out := env[:0]
	for _, entry := range env {
		if !strings.HasPrefix(entry, prefix) {
			out = append(out, entry)
		}
	}
	return out
}

func buildDaemonChildEnv(baseEnv []string, cfg daemonConfig, useHeadless bool) []string {
	env := make([]string, len(baseEnv))
	copy(env, baseEnv)
	// The supervisor owns sd_notify; never pass NOTIFY_SOCKET to the browser child.
	env = unsetEnvKey(env, "NOTIFY_SOCKET")
	env = setEnvKey(env, "STRATACAT_ENABLE_AGENT", "1")
	env = setEnvKey(env, "STRATACAT_INSTANCE", cfg.instanceName)
	env = setEnvKey(env, "STRATACAT_INSTANCE_NAME", cfg.instanceName)
	if cfg.socketDir != "" {
		env = setEnvKey(env, "STRATACAT_AGENT_SOCKET_DIR", cfg.socketDir)
	}
	if useHeadless {
		env = setEnvKey(env, "MOZ_HEADLESS", "1")
	} else {
		env = unsetEnvKey(env, "MOZ_HEADLESS")
	}
	if cfg.memoryProfile != "" {
		env = setEnvKey(env, "STRATACAT_MEMORY_PROFILE", cfg.memoryProfile)
	}
	return env
}

func probeDaemonHealth(ctx context.Context, target client.Target, requireClientTokens bool) (string, error) {
	if !requireClientTokens {
		status, err := probeWatchdogHealth(ctx, target)
		if err == nil || !errors.Is(err, client.ErrClientTokenRequired) {
			return status, err
		}
	}
	health, err := client.ProbeHealth(ctx, target)
	if err != nil {
		return "", err
	}
	if !health.OK {
		if health.LastError != "" {
			return "", errors.New("agent.health reports not ok: " + health.LastError)
		}
		return "", errors.New("agent.health reports not ok")
	}
	version := health.Version
	if version == "" {
		version = health.BrowserVersion
	}
	if version == "" {
		version = "unknown-version"
	}
	return sanitizeSDNotifyValue(fmt.Sprintf("agent healthy (%s), sessions=%d tabs=%d", version, health.Sessions, health.Tabs)), nil
}

func runDaemon(ctx context.Context, cfg daemonConfig, out, stderr io.Writer) error {
	cfg, useHeadless, err := normalizeDaemonConfig(cfg)
	if err != nil {
		return err
	}
	profileDir, err := ensureDaemonPrivateDir(cfg.profileDir)
	if err != nil {
		return err
	}
	cfg.profileDir = profileDir
	if cfg.socketDir != "" {
		socketDir, err := ensureDaemonPrivateDir(cfg.socketDir)
		if err != nil {
			return err
		}
		cfg.socketDir = socketDir
	}
	if err := syncDaemonMemoryProfileUserJS(cfg.profileDir, cfg.memoryProfile); err != nil {
		return err
	}

	if cfg.pidFile != "" {
		if err := writeDaemonFileAtomic(cfg.pidFile, []byte(strconv.Itoa(os.Getpid())+"\n"), 0o600); err != nil {
			return err
		}
		defer func() {
			_ = os.Remove(cfg.pidFile)
		}()
	}

	log := &daemonLogger{jsonOutput: cfg.jsonOutput, tokens: cfg.scrubTokens}
	resolved, _ := client.ResolveClientToken("")
	log.tokens = append(log.tokens, resolved, os.Getenv("STRATACAT_CLIENT_TOKEN"),
		os.Getenv("STRATACAT_SESSION_TOKEN"), os.Getenv("BRANDBROWSER_SESSION_TOKEN"),
		os.Getenv("STRATACAT_MANAGEMENT_TOKEN"))
	diagnostic := func(event, message string, err error) {
		_ = log.emit(stderr, event, message, err)
	}
	defer diagnostic("stopping", "stopping", nil)

	probeTarget := client.Target{
		Instance:  cfg.instanceName,
		SocketDir: cfg.socketDir,
	}
	probeFn := cfg.healthProbe
	if probeFn == nil {
		probeFn = func(pctx context.Context, target client.Target) (string, error) {
			return probeDaemonHealth(pctx, target, cfg.requireClientTokens)
		}
	}

	notify := func(parts ...string) {
		if len(parts) == 0 {
			return
		}
		if nerr := sendSDNotify(browser.ScrubSensitiveText(strings.Join(parts, "\n"), log.tokens...)); nerr != nil {
			diagnostic("sd_notify_warning", "sd_notify warning", nerr)
		}
	}

	childArgs := buildDaemonChildArgs(cfg, useHeadless)
	backoff := cfg.backoffMin
	readySent := false
	startupPoll := min(cfg.healthInterval, 250*time.Millisecond)
	if startupPoll <= 0 {
		startupPoll = 50 * time.Millisecond
	}

	for {
		if ctx.Err() != nil {
			notify("STOPPING=1")
			return nil
		}

		cmd := exec.Command(cfg.stratacatBin, childArgs...)
		configureDaemonProcessGroup(cmd)
		cmd.Env = buildDaemonChildEnv(os.Environ(), cfg, useHeadless)
		outW := &daemonChildWriter{log: log, dest: out, event: "child_stdout"}
		errW := &daemonChildWriter{log: log, dest: stderr, event: "child_stderr"}
		cmd.Stdout = outW
		cmd.Stderr = errW

		if err := cmd.Start(); err != nil {
			diagnostic("start_failed", "failed to start "+cfg.stratacatBin, err)
			notify("STATUS=" + sanitizeSDNotifyValue("agent start failed: "+err.Error()))
			if !waitDaemonBackoff(ctx, backoff) {
				notify("STOPPING=1")
				return nil
			}
			backoff = nextDaemonBackoff(backoff, cfg.backoffMax)
			continue
		}

		waitDone := make(chan error, 1)
		go func() {
			err := cmd.Wait()
			outW.finish()
			errW.finish()
			waitDone <- err
		}()

		startedAt := time.Now()
		startupDeadline := startedAt.Add(cfg.startupTimeout)
		var becameHealthyAt time.Time
		childHealthy := false
		consecutiveFailures := 0
		nextProbeDelay := min(startupPoll, 100*time.Millisecond)

		monitorChild := func() (stopSupervisor bool) {
			timer := time.NewTimer(nextProbeDelay)
			defer timer.Stop()

			for {
				select {
				case <-ctx.Done():
					notify("STOPPING=1")
					_ = stopDaemonChild(cmd, waitDone, cfg.gracefulStopTimeout)
					return true

				case exitErr := <-waitDone:
					diagnostic("child_exit", "child exited", exitErr)
					if !becameHealthyAt.IsZero() && time.Since(becameHealthyAt) >= cfg.healthyResetAfter {
						backoff = cfg.backoffMin
					}
					return false

				case <-timer.C:
					timeout := cfg.probeTimeout
					if !childHealthy {
						remaining := time.Until(startupDeadline)
						if remaining <= 0 {
							diagnostic("startup_timeout", fmt.Sprintf("startup health check timed out after %s, restarting", cfg.startupTimeout), nil)
							notify("STATUS=" + sanitizeSDNotifyValue("agent startup timed out"))
							_ = stopDaemonChild(cmd, waitDone, cfg.gracefulStopTimeout)
							return false
						}
						if remaining < timeout {
							timeout = remaining
						}
					}

					probeCtx, cancel := context.WithTimeout(ctx, timeout)
					status, probeErr := probeFn(probeCtx, probeTarget)
					cancel()

					if ctx.Err() != nil {
						notify("STOPPING=1")
						_ = stopDaemonChild(cmd, waitDone, cfg.gracefulStopTimeout)
						return true
					}

					if probeErr == nil {
						consecutiveFailures = 0
						if !childHealthy {
							childHealthy = true
							diagnostic("healthy", status, nil)
							becameHealthyAt = time.Now()
						}
						if time.Since(becameHealthyAt) >= cfg.healthyResetAfter {
							backoff = cfg.backoffMin
						}
						parts := make([]string, 0, 3)
						if !readySent {
							parts = append(parts, "READY=1")
							readySent = true
						}
						parts = append(parts, "STATUS="+sanitizeSDNotifyValue(status), "WATCHDOG=1")
						notify(parts...)
						timer.Reset(cfg.healthInterval)
						continue
					}

					if !childHealthy {
						if time.Now().After(startupDeadline) {
							diagnostic("startup_timeout", "startup health check timed out", probeErr)
							notify("STATUS=" + sanitizeSDNotifyValue("agent startup timed out: "+probeErr.Error()))
							_ = stopDaemonChild(cmd, waitDone, cfg.gracefulStopTimeout)
							return false
						}
						timer.Reset(startupPoll)
						continue
					}

					consecutiveFailures++
					notify("STATUS=" + sanitizeSDNotifyValue("agent probe failed: "+probeErr.Error()))
					if consecutiveFailures >= cfg.maxFailures {
						diagnostic("health_restart", fmt.Sprintf("%d consecutive health probe failures, restarting", consecutiveFailures), probeErr)
						if !becameHealthyAt.IsZero() && time.Since(becameHealthyAt) >= cfg.healthyResetAfter {
							backoff = cfg.backoffMin
						}
						_ = stopDaemonChild(cmd, waitDone, cfg.gracefulStopTimeout)
						return false
					}
					timer.Reset(cfg.healthInterval)
				}
			}
		}

		if monitorChild() {
			return nil
		}

		if ctx.Err() != nil {
			notify("STOPPING=1")
			return nil
		}
		diagnostic("restarting", "restarting in "+backoff.String(), nil)
		if !waitDaemonBackoff(ctx, backoff) {
			notify("STOPPING=1")
			return nil
		}
		backoff = nextDaemonBackoff(backoff, cfg.backoffMax)
	}
}

func waitDaemonBackoff(ctx context.Context, d time.Duration) bool {
	if d <= 0 {
		return ctx.Err() == nil
	}
	timer := time.NewTimer(d)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return false
	case <-timer.C:
		return true
	}
}

func nextDaemonBackoff(cur, maxBackoff time.Duration) time.Duration {
	if cur <= 0 {
		return maxBackoff
	}
	next := cur * 2
	if next > maxBackoff || next < cur {
		return maxBackoff
	}
	return next
}
