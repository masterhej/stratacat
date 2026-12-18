package client

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"
)

type Discovery struct {
	Version             int             `json:"version"`
	Transport           string          `json:"transport,omitempty"`
	Endpoint            string          `json:"endpoint,omitempty"`
	PID                 int             `json:"pid"`
	ProfileHash         string          `json:"profile_hash"`
	ProfileName         string          `json:"profile_name"`
	ProfilePath         string          `json:"profile_path,omitempty"`
	ProfileDir          string          `json:"profile_dir,omitempty"`
	InstanceName        string          `json:"instance_name,omitempty"`
	VersionString       string          `json:"version_string,omitempty"`
	ProtocolVersion     string          `json:"protocol_version,omitempty"`
	ManagementEnabled   bool            `json:"management_enabled,omitempty"`
	RequireClientTokens bool            `json:"require_client_tokens,omitempty"`
	SocketPath          string          `json:"socket_path"`
	AuthToken           string          `json:"-"`
	StartedAt           json.RawMessage `json:"started_at"`
}

func (d Discovery) Address() string {
	if d.Transport == "tcp" {
		return d.Endpoint
	}
	return d.SocketPath
}

// EffectiveProfileDir returns the instance profile directory advertised by
// discovery, preferring the canonical profile_path over the legacy profile_dir.
func (d Discovery) EffectiveProfileDir() string {
	if strings.TrimSpace(d.ProfilePath) != "" {
		return filepath.Clean(strings.TrimSpace(d.ProfilePath))
	}
	if strings.TrimSpace(d.ProfileDir) != "" {
		return filepath.Clean(strings.TrimSpace(d.ProfileDir))
	}
	return ""
}

func (d Discovery) DisplayInstance() string {
	if d.InstanceName != "" {
		return d.InstanceName
	}
	if d.ProfileName != "" {
		return d.ProfileName
	}
	return d.ProfileHash
}

// IsLoopbackEndpoint accepts only a numeric IPv4 loopback address and port.
func IsLoopbackEndpoint(endpoint string) bool {
	port, ok := strings.CutPrefix(endpoint, "127.0.0.1:")
	if !ok || len(port) == 0 || len(port) > 5 {
		return false
	}
	n, err := strconv.ParseUint(port, 10, 16)
	return err == nil && n != 0 && strconv.FormatUint(n, 10) == port
}

type Target struct {
	Socket      string
	Profile     string
	Instance    string
	SocketDir   string
	ClientToken string
}

type clientTokenError struct {
	code string
	msg  string
}

func (e *clientTokenError) Error() string     { return e.msg }
func (e *clientTokenError) AgentCode() string { return e.code }

// ErrClientTokenRequired is returned when a Stratacat instance requires
// per-bot client token authentication and no client token was resolved.
var ErrClientTokenRequired error = &clientTokenError{
	code: "unauthorized_scope",
	msg:  "this Stratacat instance requires a per-bot client token (set STRATACAT_CLIENT_TOKEN_FILE, STRATACAT_CLIENT_TOKEN, or --client-token)",
}

// ResolveClientToken resolves a per-bot client ACL token with precedence:
// (1) explicit value, (2) STRATACAT_CLIENT_TOKEN_FILE (must be a non-symlink
// regular file owned by the current user with mode 0600 on Unix; supports raw
// token text or JSON {"token":"..."}), (3) STRATACAT_CLIENT_TOKEN.
func ResolveClientToken(explicit string) (string, error) {
	if tok := strings.TrimSpace(explicit); tok != "" {
		return tok, nil
	}
	if tokFile := strings.TrimSpace(os.Getenv("STRATACAT_CLIENT_TOKEN_FILE")); tokFile != "" {
		return readClientTokenFile(tokFile)
	}
	if tok := strings.TrimSpace(os.Getenv("STRATACAT_CLIENT_TOKEN")); tok != "" {
		return tok, nil
	}
	return "", nil
}

func readClientTokenFile(path string) (string, error) {
	linfo, err := os.Lstat(path)
	if err != nil {
		return "", &clientTokenError{
			code: "not_found",
			msg:  fmt.Sprintf("read STRATACAT_CLIENT_TOKEN_FILE: %v", err),
		}
	}
	if linfo.Mode()&os.ModeSymlink != 0 {
		return "", &clientTokenError{
			code: "symlink_rejected",
			msg:  fmt.Sprintf("refusing symlink client token file: %s", path),
		}
	}
	if !linfo.Mode().IsRegular() {
		return "", &clientTokenError{
			code: "invalid_params",
			msg:  fmt.Sprintf("client token file must be a regular file: %s", path),
		}
	}

	f, err := openDiscovery(path)
	if err != nil {
		return "", &clientTokenError{
			code: "not_found",
			msg:  fmt.Sprintf("open STRATACAT_CLIENT_TOKEN_FILE: %v", err),
		}
	}
	defer f.Close()

	info, err := f.Stat()
	if err != nil {
		return "", &clientTokenError{
			code: "not_found",
			msg:  fmt.Sprintf("stat STRATACAT_CLIENT_TOKEN_FILE: %v", err),
		}
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return "", &clientTokenError{
			code: "symlink_rejected",
			msg:  fmt.Sprintf("refusing symlink client token file: %s", path),
		}
	}
	if !info.Mode().IsRegular() {
		return "", &clientTokenError{
			code: "invalid_params",
			msg:  fmt.Sprintf("client token file must be a regular file: %s", path),
		}
	}
	if !validDiscoveryFile(info) {
		if runtime.GOOS != "windows" {
			return "", &clientTokenError{
				code: "unauthorized_scope",
				msg:  fmt.Sprintf("client token file %s has insecure permissions %04o or wrong owner (must be owned by current user with mode 0600)", path, info.Mode().Perm()),
			}
		}
		return "", &clientTokenError{
			code: "symlink_rejected",
			msg:  fmt.Sprintf("refusing symlink or reparse point client token file: %s", path),
		}
	}

	const maxClientTokenFile = 64 << 10
	if info.Size() > maxClientTokenFile {
		return "", &clientTokenError{
			code: "invalid_params",
			msg:  fmt.Sprintf("client token file exceeds maximum size: %s", path),
		}
	}
	data, err := io.ReadAll(io.LimitReader(f, maxClientTokenFile+1))
	if err != nil {
		return "", &clientTokenError{
			code: "not_found",
			msg:  fmt.Sprintf("read STRATACAT_CLIENT_TOKEN_FILE: %v", err),
		}
	}
	if len(data) > maxClientTokenFile {
		return "", &clientTokenError{
			code: "invalid_params",
			msg:  fmt.Sprintf("client token file exceeds maximum size: %s", path),
		}
	}

	trimmed := strings.TrimSpace(string(data))
	if trimmed == "" {
		return "", &clientTokenError{
			code: "invalid_params",
			msg:  fmt.Sprintf("client token file is empty: %s", path),
		}
	}
	if strings.HasPrefix(trimmed, "{") {
		var doc struct {
			Token string `json:"token"`
		}
		if err := json.Unmarshal([]byte(trimmed), &doc); err != nil {
			return "", &clientTokenError{
				code: "invalid_params",
				msg:  fmt.Sprintf("invalid JSON in client token file: %s", path),
			}
		}
		tok := strings.TrimSpace(doc.Token)
		if tok == "" {
			return "", &clientTokenError{
				code: "invalid_params",
				msg:  fmt.Sprintf("client token JSON file missing non-empty token field: %s", path),
			}
		}
		return tok, nil
	}
	if strings.ContainsAny(trimmed, "\r\n") {
		return "", &clientTokenError{
			code: "invalid_params",
			msg:  fmt.Sprintf("client token file must contain a single-line token or JSON object: %s", path),
		}
	}
	return trimmed, nil
}

// AgentSocketEnv returns STRATACAT_AGENT_SOCK, or BRANDBROWSER_AGENT_SOCK when
// the Stratacat variable is unset or empty.
func AgentSocketEnv() string {
	if value := os.Getenv("STRATACAT_AGENT_SOCK"); value != "" {
		return value
	}
	return os.Getenv("BRANDBROWSER_AGENT_SOCK")
}

// AgentSocketDirEnv returns STRATACAT_AGENT_SOCKET_DIR if set.
func AgentSocketDirEnv() string {
	return os.Getenv("STRATACAT_AGENT_SOCKET_DIR")
}

// AgentInstanceEnv returns STRATACAT_INSTANCE if set.
func AgentInstanceEnv() string {
	if value := os.Getenv("STRATACAT_INSTANCE"); value != "" {
		return value
	}
	return os.Getenv("STRATACAT_INSTANCE_NAME")
}

// Resolve selects a profile/instance, an explicit Unix socket, or a discovered TCP
// endpoint. A Unix socket's sidecar supplies its bootstrap token if present.
func (target Target) Resolve() (Discovery, error) {
	socket := target.Socket
	instance := target.Instance
	if instance == "" {
		instance = AgentInstanceEnv()
	}
	socketDir := target.SocketDir
	if socketDir == "" {
		socketDir = AgentSocketDirEnv()
	}
	if socket == "" && target.Profile == "" && instance == "" {
		socket = AgentSocketEnv()
	}
	if socket != "" && (runtime.GOOS != "windows" || !IsLoopbackEndpoint(socket)) {
		path, err := filepath.Abs(socket)
		if err != nil {
			return Discovery{}, err
		}
		if err := verifySocket(path); err != nil {
			return Discovery{}, err
		}
		d := Discovery{SocketPath: path}
		if strings.HasSuffix(path, ".sock") {
			sidecar := strings.TrimSuffix(path, ".sock") + ".json"
			if _, err := os.Lstat(sidecar); !errors.Is(err, os.ErrNotExist) {
				d, err = readDiscovery(sidecar)
				if err != nil {
					return Discovery{}, err
				}
				if d.SocketPath != path {
					return Discovery{}, errors.New("discovery sidecar does not describe the specified Unix socket")
				}
			}
		}
		if err := probe(d); err != nil {
			return Discovery{}, err
		}
		return d, nil
	}

	var matches []Discovery
	for _, d := range DiscoverInDirs(socketDir) {
		if socket != "" && (d.Transport != "tcp" || d.Endpoint != socket) {
			continue
		}
		if target.Profile != "" &&
			target.Profile != d.ProfileName &&
			target.Profile != d.ProfileHash &&
			target.Profile != d.ProfilePath {
			continue
		}
		if instance != "" &&
			instance != d.InstanceName &&
			instance != d.ProfileName {
			continue
		}
		matches = append(matches, d)
	}
	switch len(matches) {
	case 0:
		if socket != "" {
			return Discovery{}, fmt.Errorf("no live Stratacat agent at %s", socket)
		}
		if instance != "" {
			return Discovery{}, fmt.Errorf("no live Stratacat agent for instance %q", instance)
		}
		if target.Profile != "" {
			return Discovery{}, fmt.Errorf("no live Stratacat agent for profile %q", target.Profile)
		}
		return Discovery{}, errors.New("no live Stratacat agent sockets found (ensure Stratacat is running with --agent or STRATACAT_ENABLE_AGENT=1; run 'stratacat-agent doctor' to inspect searched paths)")
	case 1:
		return matches[0], nil
	default:
		var lines []string
		for _, m := range matches {
			lines = append(lines, fmt.Sprintf("  - instance=%q pid=%d profile=%q started_at=%s address=%s",
				m.DisplayInstance(), m.PID, m.ProfileName, strings.TrimSpace(string(m.StartedAt)), m.Address()))
		}
		return Discovery{}, fmt.Errorf("multiple live Stratacat agent sockets match; select one with --instance, --profile, or --socket:\n%s",
			strings.Join(lines, "\n"))
	}
}

// DiscoveryDirs returns the ordered, deduplicated list of directories searched
// for Stratacat agent discovery sidecars.
func DiscoveryDirs(explicitDir string) []string {
	var raw []string
	if explicitDir == "" {
		explicitDir = AgentSocketDirEnv()
	}
	if explicitDir != "" && filepath.IsAbs(explicitDir) {
		raw = append(raw, explicitDir)
	}
	raw = append(raw, platformDiscoveryDirs()...)

	dirs := make([]string, 0, len(raw))
	seen := make(map[string]bool, len(raw))
	for _, dir := range raw {
		if dir == "" {
			continue
		}
		cleaned := filepath.Clean(dir)
		if !seen[cleaned] {
			seen[cleaned] = true
			dirs = append(dirs, cleaned)
		}
	}
	return dirs
}

// Discover ignores stale and untrusted records and returns each socket once.
func Discover() []Discovery {
	return DiscoverInDirs("")
}

// DiscoverInDirs discovers live Stratacat instances starting with explicitDir
// (if non-empty) followed by the standard state, runtime, and fallback dirs.
func DiscoverInDirs(explicitDir string) []Discovery {
	dirs := DiscoveryDirs(explicitDir)
	found := make([]Discovery, 0)
	seen := make(map[string]bool)
	for _, dir := range dirs {
		if verifyPrivateDir(dir) != nil {
			continue
		}
		entries, err := os.ReadDir(dir)
		if err != nil {
			continue
		}
		for _, entry := range entries {
			if !strings.HasSuffix(entry.Name(), ".json") {
				continue
			}
			d, err := readDiscovery(filepath.Join(dir, entry.Name()))
			// A production TCP record is published only on Windows. Unix
			// discovery continues to require a local socket and peer checks.
			if err != nil || (d.Transport == "tcp" && runtime.GOOS != "windows") {
				continue
			}
			address := d.Address()
			if !seen[address] && probe(d) == nil {
				found = append(found, d)
				seen[address] = true
			}
		}
	}
	return found
}

func probe(d Discovery) error {
	ctx, cancel := context.WithTimeout(context.Background(), 250*time.Millisecond)
	defer cancel()
	conn, err := d.dial(ctx)
	if err != nil {
		return err
	}
	conn.Close()
	return nil
}

func readDiscovery(path string) (Discovery, error) {
	var wire struct {
		Discovery
		Token string `json:"auth_token"`
	}
	if err := verifyPrivateDir(filepath.Dir(path)); err != nil {
		return Discovery{}, err
	}
	f, err := openDiscovery(path)
	if err != nil {
		return Discovery{}, fmt.Errorf("open discovery %s: %w", path, err)
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return Discovery{}, err
	}
	const maxDiscovery = 64 << 10
	if !validDiscoveryFile(info) || info.Size() > maxDiscovery {
		return Discovery{}, fmt.Errorf("invalid discovery permissions or size: %s", path)
	}
	data, err := io.ReadAll(io.LimitReader(f, maxDiscovery+1))
	if err != nil {
		return Discovery{}, err
	}
	if len(data) > maxDiscovery || json.Unmarshal(data, &wire) != nil {
		return Discovery{}, fmt.Errorf("invalid discovery JSON: %s", path)
	}
	d := wire.Discovery
	d.AuthToken = wire.Token
	if d.Version != 1 || d.PID <= 0 || (d.AuthToken == "" && !d.RequireClientTokens) {
		return Discovery{}, fmt.Errorf("invalid discovery record: %s", path)
	}
	switch d.Transport {
	case "", "unix":
		if d.SocketPath != strings.TrimSuffix(path, ".json")+".sock" || d.Endpoint != "" {
			return Discovery{}, fmt.Errorf("invalid Unix socket in discovery record: %s", path)
		}
		if err := verifySocket(d.SocketPath); err != nil {
			return Discovery{}, err
		}
	case "tcp":
		if d.SocketPath != "" || !IsLoopbackEndpoint(d.Endpoint) {
			return Discovery{}, fmt.Errorf("invalid IPv4 loopback endpoint in discovery record: %s", path)
		}
	default:
		return Discovery{}, fmt.Errorf("unknown agent transport in discovery record: %s", path)
	}
	if err := checkDiscoveryPID(d.PID); err != nil {
		return Discovery{}, fmt.Errorf("discovery PID %d is unavailable: %w", d.PID, err)
	}
	return d, nil
}
