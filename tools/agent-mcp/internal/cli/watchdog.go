package cli

import (
	"context"
	"errors"
	"fmt"
	"net"
	"os"
	"strconv"
	"strings"
	"time"

	"brandbrowser-agent/internal/client"
)

type watchdogConfig struct {
	interval     time.Duration
	probeTimeout time.Duration
	maxFailures  int
	once         bool
}

func defaultWatchdogInterval() time.Duration {
	if raw := strings.TrimSpace(os.Getenv("WATCHDOG_USEC")); raw != "" {
		if usec, err := strconv.ParseInt(raw, 10, 64); err == nil && usec > 0 {
			interval := time.Duration(usec/2) * time.Microsecond
			return interval
		}
	}
	return 5 * time.Second
}

func sdNotifySocketPath(raw string) string {
	if raw == "" {
		return ""
	}
	if strings.HasPrefix(raw, "@") {
		return "\x00" + raw[1:]
	}
	return raw
}

func sanitizeSDNotifyValue(s string) string {
	cleaned := strings.Map(func(r rune) rune {
		switch r {
		case '\r', '\n', '\x00':
			return ' '
		default:
			return r
		}
	}, s)
	return strings.TrimSpace(cleaned)
}

func sendSDNotify(payload string) error {
	socket := sdNotifySocketPath(os.Getenv("NOTIFY_SOCKET"))
	if socket == "" {
		return nil
	}
	addr := &net.UnixAddr{Name: socket, Net: "unixgram"}
	conn, err := net.DialUnix("unixgram", nil, addr)
	if err != nil {
		return fmt.Errorf("connect NOTIFY_SOCKET: %w", err)
	}
	defer conn.Close()
	if _, err := conn.Write([]byte(payload)); err != nil {
		return fmt.Errorf("write sd_notify datagram: %w", err)
	}
	return nil
}

func probeWatchdogHealth(ctx context.Context, target client.Target) (string, error) {
	conn, err := client.Connect(ctx, target, "")
	if err != nil {
		return "", err
	}
	defer conn.Close()
	var health struct {
		OK                bool   `json:"ok"`
		Version           string `json:"version"`
		BrowserVersion    string `json:"browser_version"`
		Sessions          int    `json:"sessions"`
		Tabs              int    `json:"tabs"`
		LastError         string `json:"last_error"`
		ContentProcesses  int    `json:"content_processes"`
		AdditionalMessage string `json:"message"`
	}
	if err := conn.Call(ctx, "agent.health", map[string]any{}, &health); err != nil {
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

func runWatchdog(ctx context.Context, target client.Target, cfg watchdogConfig) error {
	if cfg.interval <= 0 {
		return invalidParamsError(errors.New("watchdog --interval must be positive"))
	}
	if cfg.probeTimeout <= 0 {
		return invalidParamsError(errors.New("watchdog --probe-timeout must be positive"))
	}
	if cfg.maxFailures <= 0 {
		return invalidParamsError(errors.New("watchdog --max-failures must be positive"))
	}

	readySent := false
	consecutiveFailures := 0
	notify := func(parts ...string) error {
		if len(parts) == 0 {
			return nil
		}
		return sendSDNotify(strings.Join(parts, "\n"))
	}

	for {
		probeCtx, cancel := context.WithTimeout(ctx, cfg.probeTimeout)
		status, err := probeWatchdogHealth(probeCtx, target)
		cancel()
		if err != nil {
			consecutiveFailures++
			notifyErr := notify("STATUS=" + sanitizeSDNotifyValue("agent probe failed: "+err.Error()))
			if notifyErr != nil {
				return notifyErr
			}
			if cfg.once || consecutiveFailures >= cfg.maxFailures {
				return withErrorCode("internal_error", fmt.Errorf("agent watchdog probe failed %d time(s): %w", consecutiveFailures, err))
			}
		} else {
			consecutiveFailures = 0
			parts := []string{}
			if !readySent {
				parts = append(parts, "READY=1")
			}
			parts = append(parts, "STATUS="+sanitizeSDNotifyValue(status), "WATCHDOG=1")
			if err := notify(parts...); err != nil {
				return err
			}
			readySent = true
			if cfg.once {
				return nil
			}
		}

		timer := time.NewTimer(cfg.interval)
		select {
		case <-ctx.Done():
			timer.Stop()
			_ = notify("STOPPING=1")
			return nil
		case <-timer.C:
		}
	}
}
