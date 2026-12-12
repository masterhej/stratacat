package cli

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"time"

	"brandbrowser-agent/internal/client"
)

type cacheFileDiagnostic struct {
	Path        string `json:"path"`
	Error       string `json:"error"`
	Remediation string `json:"remediation"`
}

func inspectCacheFiles(dir string) ([]cacheFileDiagnostic, error) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, nil
		}
		return nil, err
	}
	var diagnostics []cacheFileDiagnostic
	for _, entry := range entries {
		name := entry.Name()
		if entry.IsDir() || !strings.HasSuffix(name, ".json") || strings.HasPrefix(name, ".") {
			continue
		}
		path := filepath.Join(dir, name)
		if _, err := readSessionFile(dir, name); err != nil {
			diagnostics = append(diagnostics, cacheFileDiagnostic{
				Path:        path,
				Error:       err.Error(),
				Remediation: "Remove or repair this cache file, then run session start again. Use session forget --all to clear the namespace safely.",
			})
		}
	}
	return diagnostics, nil
}

type discoveryFileReport struct {
	Path        string `json:"path"`
	Profile     string `json:"profile,omitempty"`
	ProfilePath string `json:"profile_path,omitempty"`
	ProfileDir  string `json:"profile_dir,omitempty"`
	Instance    string `json:"instance,omitempty"`
	Address     string `json:"address,omitempty"`
	Transport   string `json:"transport,omitempty"`
	Live        bool   `json:"live"`
	State       string `json:"state"`
	Error       string `json:"error,omitempty"`
	Remediation string `json:"remediation,omitempty"`
}

func inspectDiscoveryFiles(dirs []string) []discoveryFileReport {
	var reports []discoveryFileReport
	seen := map[string]bool{}
	for _, dir := range dirs {
		entries, err := os.ReadDir(dir)
		if err != nil {
			continue
		}
		for _, entry := range entries {
			if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".json") {
				continue
			}
			path := filepath.Join(dir, entry.Name())
			if seen[path] {
				continue
			}
			seen[path] = true
			rep := discoveryFileReport{Path: path, State: "invalid"}
			const maxDiscoveryBytes = 64 << 10
			info, statErr := os.Lstat(path)
			if statErr != nil {
				rep.Error = "stat discovery file: " + statErr.Error()
				rep.Remediation = "Verify the file is owned by this user with mode 0600, or remove it and restart Stratacat."
				reports = append(reports, rep)
				continue
			}
			if info.Mode()&os.ModeSymlink != 0 {
				rep.Error = "refusing symlink discovery file"
				rep.Remediation = "Remove the symlink discovery file and restart Stratacat so it can publish a clean descriptor."
				reports = append(reports, rep)
				continue
			}
			if !info.Mode().IsRegular() {
				rep.Error = "discovery file is not a regular file"
				rep.Remediation = "Remove the invalid discovery entry and restart Stratacat."
				reports = append(reports, rep)
				continue
			}
			f, err := os.Open(path)
			if err != nil {
				rep.Error = "read discovery file: " + err.Error()
				rep.Remediation = "Verify the file is owned by this user with mode 0600, or remove it and restart Stratacat."
				reports = append(reports, rep)
				continue
			}
			data, err := io.ReadAll(io.LimitReader(f, maxDiscoveryBytes+1))
			f.Close()
			if err != nil {
				rep.Error = "read discovery file: " + err.Error()
				rep.Remediation = "Verify the file is owned by this user with mode 0600, or remove it and restart Stratacat."
				reports = append(reports, rep)
				continue
			}
			if len(data) > maxDiscoveryBytes {
				rep.Error = "discovery file exceeds 64 KiB safety limit"
				rep.Remediation = "Remove the oversized discovery file and restart Stratacat."
				reports = append(reports, rep)
				continue
			}
			var wire struct {
				client.Discovery
				AuthToken string `json:"auth_token"`
			}
			if err := json.Unmarshal(data, &wire); err != nil {
				rep.Error = "parse discovery JSON: " + err.Error()
				rep.Remediation = "Remove the malformed discovery file and restart Stratacat so it can publish a clean descriptor."
				reports = append(reports, rep)
				continue
			}
			d := wire.Discovery
			rep.Profile = d.ProfileName
			if rep.Profile == "" {
				rep.Profile = d.ProfileHash
			}
			rep.ProfilePath = d.ProfilePath
			rep.ProfileDir = d.ProfileDir
			rep.Instance = d.InstanceName
			rep.Transport = d.Transport
			rep.Address = d.Address()
			if rep.Transport == "tcp" && runtime.GOOS != "windows" {
				rep.Error = "TCP discovery records are only supported on Windows"
				rep.Remediation = "Remove this stale or cross-platform discovery file and restart Stratacat."
				reports = append(reports, rep)
				continue
			}
			if rep.Address == "" {
				rep.Error = "discovery file does not contain a socket path or TCP endpoint"
				rep.Remediation = "Remove the incomplete discovery file and restart Stratacat."
				reports = append(reports, rep)
				continue
			}
			network := "unix"
			if rep.Transport == "tcp" {
				if !client.IsLoopbackEndpoint(rep.Address) {
					rep.Error = "refusing non-loopback TCP discovery endpoint"
					rep.Remediation = "Remove the untrusted discovery file and restart Stratacat."
					reports = append(reports, rep)
					continue
				}
				network = "tcp4"
			}
			ctx, cancel := context.WithTimeout(context.Background(), 300*time.Millisecond)
			conn, err := (&net.Dialer{}).DialContext(ctx, network, rep.Address)
			cancel()
			if err != nil {
				rep.State = "stale"
				rep.Error = err.Error()
				rep.Remediation = "The advertised agent socket is not accepting connections. Restart Stratacat, or remove the stale .json and .sock discovery files if the browser already exited."
			} else {
				conn.Close()
				rep.Live = true
				rep.State = "live"
			}
			reports = append(reports, rep)
		}
	}
	return reports
}

func parseAgentPrefValue(data string) (enabled bool, found bool) {
	for _, line := range strings.Split(data, "\n") {
		trimmed := strings.TrimSpace(line)
		if trimmed == "" || strings.HasPrefix(trimmed, "//") || strings.HasPrefix(trimmed, "/*") || strings.HasPrefix(trimmed, "*") {
			continue
		}
		if idx := strings.Index(trimmed, "//"); idx >= 0 {
			trimmed = strings.TrimSpace(trimmed[:idx])
		}
		keyIdx := strings.Index(trimmed, "stratacat.agent.enabled")
		if keyIdx < 0 {
			continue
		}
		afterKey := trimmed[keyIdx+len("stratacat.agent.enabled"):]
		if strings.Contains(afterKey, "true") {
			enabled, found = true, true
		} else if strings.Contains(afterKey, "false") {
			enabled, found = false, true
		}
	}
	return enabled, found
}

func inspectAgentEnablement(instances []client.Discovery, files []discoveryFileReport) map[string]any {
	envValue := os.Getenv("STRATACAT_ENABLE_AGENT")
	envState := "unset"
	if envValue != "" {
		switch strings.ToLower(envValue) {
		case "1", "true", "yes", "on":
			envState = "enabled"
		case "0", "false", "no", "off":
			envState = "disabled"
		default:
			envState = "unrecognized"
		}
	}

	type prefObservation struct {
		Profile string `json:"profile"`
		File    string `json:"file"`
		Enabled bool   `json:"enabled"`
	}
	var prefs []prefObservation
	profiles := map[string]bool{}
	for _, d := range instances {
		if d.ProfileDir != "" {
			profiles[d.ProfileDir] = true
		}
		if d.ProfilePath != "" {
			profiles[d.ProfilePath] = true
		}
	}
	for _, report := range files {
		if filepath.IsAbs(report.ProfilePath) {
			profiles[report.ProfilePath] = true
		}
		if filepath.IsAbs(report.ProfileDir) {
			profiles[report.ProfileDir] = true
		}
	}
	sortedProfiles := make([]string, 0, len(profiles))
	for profile := range profiles {
		sortedProfiles = append(sortedProfiles, profile)
	}
	sort.Strings(sortedProfiles)
	for _, profile := range sortedProfiles {
		for _, name := range []string{"prefs.js", "user.js"} {
			path := filepath.Join(profile, name)
			data, err := os.ReadFile(path)
			if err != nil {
				continue
			}
			if enabled, found := parseAgentPrefValue(string(data)); found {
				prefs = append(prefs, prefObservation{Profile: profile, File: path, Enabled: enabled})
			}
		}
	}

	status := "unknown"
	switch {
	case envState == "enabled":
		status = "enabled_by_environment"
	case envState == "disabled":
		status = "disabled_by_environment"
	case len(instances) > 0:
		status = "enabled_on_live_instance"
	default:
		for _, pref := range prefs {
			if pref.Enabled {
				status = "enabled_in_prefs"
			}
			if !pref.Enabled {
				status = "disabled_in_prefs"
				break
			}
		}
	}
	hints := []string{
		"Enable the runtime with stratacat --agent, STRATACAT_ENABLE_AGENT=1, or user_pref(\"stratacat.agent.enabled\", true).",
	}
	if status == "disabled_by_environment" || status == "disabled_in_prefs" {
		hints = append([]string{"Agent support appears explicitly disabled; remove the disabling environment override or preference, then restart Stratacat."}, hints...)
	}
	return map[string]any{
		"status":      status,
		"env":         envState,
		"prefs":       prefs,
		"remediation": hints,
	}
}

func summarizeAgentEnabledBrands(brands []any) (total, enabled int) {
	for _, raw := range brands {
		brand, ok := raw.(map[string]any)
		if !ok {
			continue
		}
		total++
		if allowedValue, ok := brand["agent_allowed"].(bool); ok && allowedValue {
			enabled++
			continue
		}
		if enabledValue, ok := brand["agent_enabled"].(bool); ok && enabledValue {
			enabled++
			continue
		}
		agent, ok := brand["agent"].(map[string]any)
		if !ok {
			continue
		}
		if enabledValue, ok := agent["enabled"].(bool); ok && enabledValue {
			enabled++
		}
	}
	return total, enabled
}

func describeCacheDirError(cacheDir string, err error) cacheFileDiagnostic {
	return cacheFileDiagnostic{
		Path:        cacheDir,
		Error:       fmt.Sprintf("read session cache: %v", err),
		Remediation: "Verify XDG_CACHE_HOME permissions. The directory must be owned by this user; use --no-cache or session forget --all after repairing it.",
	}
}
