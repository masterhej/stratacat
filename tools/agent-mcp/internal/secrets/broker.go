package secrets

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"
)

// Error represents a structured secret-broker error with a canonical Stratacat error code.
type Error struct {
	Code    string
	Message string
}

func (e *Error) Error() string {
	return e.Message
}

// AgentCode implements the canonical Stratacat error code interface consumed by browser.DescribeError.
func (e *Error) AgentCode() string {
	return e.Code
}

// Config is the schema of ~/.config/stratacat/secrets.json (must be mode 0600).
type Config struct {
	Version int                   `json:"version"`
	Aliases map[string]AliasEntry `json:"aliases"`
}

// AliasEntry defines a single operator-configured credential alias.
// Arbitrary shell commands are intentionally unsupported; only fixed sources
// (env, file, keepassxc, totp) are allowed.
type AliasEntry struct {
	Source         string            `json:"source"` // env | file | keepassxc | totp
	AllowedOrigins []string          `json:"allowed_origins"`
	Env            string            `json:"env,omitempty"`
	UsernameEnv    string            `json:"username_env,omitempty"`
	PasswordEnv    string            `json:"password_env,omitempty"` // env var for password or KeePassXC DB master password
	TOTPEnv        string            `json:"totp_env,omitempty"`
	File           string            `json:"file,omitempty"`
	FieldMap       map[string]string `json:"field_map,omitempty"`
	Database       string            `json:"database,omitempty"`
	Entry          string            `json:"entry,omitempty"`
	Keyfile        string            `json:"keyfile,omitempty"`
	TOTPSecret     string            `json:"totp_secret,omitempty"`
	TOTPSecretEnv  string            `json:"totp_secret_env,omitempty"`
	TOTPPeriod     int               `json:"totp_period,omitempty"`
	TOTPDigits     int               `json:"totp_digits,omitempty"`
	TOTPAlgorithm  string            `json:"totp_algorithm,omitempty"`
}

// Broker resolves credentials from operator-configured local sources without
// ever exposing secret values to the LLM or allowing arbitrary command execution.
type Broker struct {
	ConfigPath   string
	SecretDirs   []string
	KeePassXCBin string
	Now          func() time.Time
}

// DefaultBroker creates a broker configured from standard Stratacat environment variables.
func DefaultBroker() *Broker {
	var dirs []string
	if raw := os.Getenv("STRATACAT_SECRET_DIRS"); strings.TrimSpace(raw) != "" {
		for _, part := range filepath.SplitList(raw) {
			if p := strings.TrimSpace(part); p != "" {
				dirs = append(dirs, p)
			}
		}
	}
	bin := strings.TrimSpace(os.Getenv("STRATACAT_KEEPASSXC_CLI"))
	if bin == "" {
		bin = "keepassxc-cli"
	}
	return &Broker{
		ConfigPath:   DefaultConfigPath(),
		SecretDirs:   dirs,
		KeePassXCBin: bin,
		Now:          time.Now,
	}
}

// DefaultConfigPath returns STRATACAT_SECRETS_FILE or ~/.config/stratacat/secrets.json.
func DefaultConfigPath() string {
	if explicit := strings.TrimSpace(os.Getenv("STRATACAT_SECRETS_FILE")); explicit != "" {
		return explicit
	}
	if xdg := strings.TrimSpace(os.Getenv("XDG_CONFIG_HOME")); xdg != "" {
		return filepath.Join(xdg, "stratacat", "secrets.json")
	}
	if home, err := os.UserHomeDir(); err == nil && home != "" {
		return filepath.Join(home, ".config", "stratacat", "secrets.json")
	}
	return ""
}

func checkPrivateRegularFile(path, label string) error {
	info, err := os.Lstat(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return &Error{Code: "secret_not_found", Message: fmt.Sprintf("%s not found: %s", label, path)}
		}
		return &Error{Code: "secret_not_found", Message: fmt.Sprintf("unable to stat %s: %v", label, err)}
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return &Error{Code: "symlink_rejected", Message: fmt.Sprintf("refusing symlink %s: %s", label, path)}
	}
	if !info.Mode().IsRegular() {
		return &Error{Code: "secret_target_invalid", Message: fmt.Sprintf("%s must be a regular file: %s", label, path)}
	}
	if runtime.GOOS != "windows" && info.Mode().Perm()&0o077 != 0 {
		return &Error{
			Code:    "secret_target_invalid",
			Message: fmt.Sprintf("%s %s has insecure permissions %04o (must be 0600)", label, path, info.Mode().Perm()),
		}
	}
	return nil
}

// LoadConfig loads and validates the operator's 0600 secrets.json alias table.
func (b *Broker) LoadConfig() (*Config, error) {
	path := b.ConfigPath
	if path == "" {
		path = DefaultConfigPath()
	}
	if path == "" {
		return nil, &Error{Code: "secret_not_found", Message: "unable to locate Stratacat secrets.json (set STRATACAT_SECRETS_FILE)"}
	}
	raw, err := readPrivateFileNoFollow(path, "secrets config")
	if err != nil {
		return nil, err
	}
	var cfg Config
	if err := json.Unmarshal(raw, &cfg); err != nil {
		return nil, &Error{Code: "secret_target_invalid", Message: fmt.Sprintf("invalid secrets.json: %v", err)}
	}
	if cfg.Aliases == nil {
		cfg.Aliases = map[string]AliasEntry{}
	}
	return &cfg, nil
}

// Resolve resolves a single field ("password", "username", or "totp") for alias,
// enforcing allowed_origins against targetOrigin BEFORE reading any secret material.
func (b *Broker) Resolve(ctx context.Context, alias, field, targetOrigin string) (string, error) {
	alias = strings.TrimSpace(alias)
	if alias == "" {
		return "", &Error{Code: "secret_not_found", Message: "secret_ref alias is required"}
	}
	field = normalizeField(field)
	if field == "" {
		return "", &Error{Code: "invalid_params", Message: "field must be password, username, or totp"}
	}
	cfg, err := b.LoadConfig()
	if err != nil {
		return "", err
	}
	entry, ok := cfg.Aliases[alias]
	if !ok {
		return "", &Error{Code: "secret_not_found", Message: fmt.Sprintf("unknown secret_ref alias %q", alias)}
	}
	// CRITICAL (#12): verify targetOrigin against allowed_origins BEFORE touching
	// env vars, files, or KeePassXC so mismatched origins never trigger secret reads.
	if !MatchOrigin(targetOrigin, entry.AllowedOrigins) {
		return "", &Error{
			Code:    "secret_origin_mismatch",
			Message: fmt.Sprintf("secret alias %q is not permitted on origin %q", alias, targetOrigin),
		}
	}

	switch strings.ToLower(strings.TrimSpace(entry.Source)) {
	case "env":
		return b.resolveEnv(entry, field)
	case "file":
		return b.resolveFile(entry, field)
	case "keepassxc":
		return b.resolveKeePassXC(ctx, entry, field)
	case "totp":
		return b.resolveTOTP(entry, field)
	default:
		return "", &Error{
			Code:    "secret_target_invalid",
			Message: fmt.Sprintf("unsupported secret source %q for alias %q", entry.Source, alias),
		}
	}
}

func normalizeField(field string) string {
	switch strings.ToLower(strings.TrimSpace(field)) {
	case "", "password":
		return "password"
	case "username":
		return "username"
	case "totp":
		return "totp"
	default:
		return ""
	}
}

func (b *Broker) nowTime() time.Time {
	if b.Now != nil {
		return b.Now()
	}
	return time.Now()
}

func (b *Broker) resolveEnv(entry AliasEntry, field string) (string, error) {
	var varName string
	switch field {
	case "password":
		varName = firstNonEmpty(entry.Env, entry.PasswordEnv)
	case "username":
		varName = entry.UsernameEnv
	case "totp":
		varName = firstNonEmpty(entry.TOTPEnv, entry.TOTPSecretEnv)
	}
	if strings.TrimSpace(varName) == "" {
		return "", &Error{Code: "secret_not_found", Message: fmt.Sprintf("env source has no variable configured for field %q", field)}
	}
	val, exists := os.LookupEnv(varName)
	if !exists || val == "" {
		return "", &Error{Code: "secret_not_found", Message: fmt.Sprintf("environment variable %s is unset or empty", varName)}
	}
	if field == "totp" {
		code, err := GenerateTOTP(val, b.nowTime(), TOTPParams{
			Period:    entry.TOTPPeriod,
			Digits:    entry.TOTPDigits,
			Algorithm: entry.TOTPAlgorithm,
		})
		if err != nil {
			return "", &Error{Code: "secret_target_invalid", Message: "invalid TOTP seed in configured environment variable"}
		}
		return code, nil
	}
	return val, nil
}

func (b *Broker) resolveFile(entry AliasEntry, field string) (string, error) {
	rawPath := strings.TrimSpace(entry.File)
	if rawPath == "" {
		return "", &Error{Code: "secret_not_found", Message: "file secret alias is missing file path"}
	}
	if len(b.SecretDirs) == 0 {
		return "", &Error{
			Code:    "secret_target_invalid",
			Message: "file secret source requires STRATACAT_SECRET_DIRS to confine readable secret directories",
		}
	}
	absPath, err := filepath.Abs(rawPath)
	if err != nil {
		return "", &Error{Code: "secret_not_found", Message: "invalid secret file path"}
	}
	if err := checkPrivateRegularFile(absPath, "secret file"); err != nil {
		return "", err
	}
	realFile, err := filepath.EvalSymlinks(absPath)
	if err != nil {
		return "", &Error{Code: "secret_not_found", Message: "cannot resolve secret file path"}
	}
	confined := false
	for _, dir := range b.SecretDirs {
		absDir, err := filepath.Abs(dir)
		if err != nil {
			continue
		}
		realDir, err := filepath.EvalSymlinks(absDir)
		if err != nil {
			continue
		}
		rel, err := filepath.Rel(realDir, realFile)
		if err == nil && rel != "" && rel != "." && !filepath.IsAbs(rel) && rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
			confined = true
			break
		}
	}
	if !confined {
		return "", &Error{Code: "secret_target_invalid", Message: "secret file is outside STRATACAT_SECRET_DIRS"}
	}
	data, err := readPrivateFileNoFollow(realFile, "secret file")
	if err != nil {
		return "", err
	}
	val, err := extractSecretFieldFromBytes(data, field, entry.FieldMap)
	if err != nil {
		return "", err
	}
	if field == "totp" {
		code, err := GenerateTOTP(val, b.nowTime(), TOTPParams{
			Period:    entry.TOTPPeriod,
			Digits:    entry.TOTPDigits,
			Algorithm: entry.TOTPAlgorithm,
		})
		if err != nil {
			return "", &Error{Code: "secret_target_invalid", Message: "invalid TOTP seed in secret file"}
		}
		return code, nil
	}
	return val, nil
}

func extractSecretFieldFromBytes(data []byte, field string, fieldMap map[string]string) (string, error) {
	trimmed := strings.TrimSpace(string(data))
	if trimmed == "" {
		return "", &Error{Code: "secret_not_found", Message: "secret file is empty"}
	}
	targetKey := field
	if mapped := strings.TrimSpace(fieldMap[field]); mapped != "" {
		targetKey = mapped
	}
	// JSON object support
	if strings.HasPrefix(trimmed, "{") {
		var obj map[string]any
		if err := json.Unmarshal([]byte(trimmed), &obj); err != nil {
			return "", &Error{Code: "secret_target_invalid", Message: "malformed JSON secret file"}
		}
		if rawVal, ok := obj[targetKey]; ok {
			if s, ok := rawVal.(string); ok && s != "" {
				return s, nil
			}
		}
		return "", &Error{Code: "secret_not_found", Message: fmt.Sprintf("field %q missing in secret file", field)}
	}
	// key=value lines support
	lines := strings.Split(trimmed, "\n")
	kvFound := false
	for _, line := range lines {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		if eq := strings.IndexByte(line, '='); eq > 0 {
			kvFound = true
			k := strings.TrimSpace(line[:eq])
			v := strings.TrimSpace(line[eq+1:])
			if strings.EqualFold(k, targetKey) && v != "" {
				return v, nil
			}
		}
	}
	if kvFound {
		return "", &Error{Code: "secret_not_found", Message: fmt.Sprintf("field %q missing in key=value secret file", field)}
	}
	// Single-line plaintext secret (password or totp seed)
	if field == "password" || field == "totp" {
		return lines[0], nil
	}
	return "", &Error{Code: "secret_not_found", Message: fmt.Sprintf("plaintext secret file does not provide %q", field)}
}

func (b *Broker) resolveTOTP(entry AliasEntry, field string) (string, error) {
	if field != "totp" && field != "password" {
		return "", &Error{Code: "secret_not_found", Message: "totp source only provides totp codes"}
	}
	var seed string
	if entry.TOTPSecretEnv != "" {
		seed = os.Getenv(entry.TOTPSecretEnv)
	} else if entry.TOTPEnv != "" {
		seed = os.Getenv(entry.TOTPEnv)
	} else if entry.File != "" {
		return b.resolveFile(entry, "totp")
	} else {
		seed = entry.TOTPSecret
	}
	if strings.TrimSpace(seed) == "" {
		return "", &Error{Code: "secret_not_found", Message: "TOTP secret seed is unavailable"}
	}
	code, err := GenerateTOTP(seed, b.nowTime(), TOTPParams{
		Period:    entry.TOTPPeriod,
		Digits:    entry.TOTPDigits,
		Algorithm: entry.TOTPAlgorithm,
	})
	if err != nil {
		return "", &Error{Code: "secret_target_invalid", Message: "invalid TOTP secret seed"}
	}
	return code, nil
}

// resolveKeePassXC invokes the fixed keepassxc-cli binary with argv array (zero shell),
// passing master password over stdin from an env var (#50).
func (b *Broker) resolveKeePassXC(ctx context.Context, entry AliasEntry, field string) (string, error) {
	dbPath := strings.TrimSpace(entry.Database)
	entryPath := strings.TrimSpace(entry.Entry)
	if dbPath == "" || entryPath == "" {
		return "", &Error{Code: "secret_target_invalid", Message: "keepassxc alias requires database and entry"}
	}
	// Reject argument injection via leading '-' on database, keyfile, or entry path.
	if strings.HasPrefix(dbPath, "-") || strings.HasPrefix(entryPath, "-") {
		return "", &Error{Code: "secret_target_invalid", Message: "keepassxc database and entry paths must not start with '-'"}
	}
	if err := checkPrivateRegularFile(dbPath, "keepassxc database"); err != nil {
		return "", err
	}
	args := []string{"show", "-q"}
	if field == "totp" {
		args = append(args, "-t")
	} else {
		attr := "Password"
		if field == "username" {
			attr = "UserName"
		}
		args = append(args, "-s", "-a", attr)
	}
	if keyfile := strings.TrimSpace(entry.Keyfile); keyfile != "" {
		if strings.HasPrefix(keyfile, "-") {
			return "", &Error{Code: "secret_target_invalid", Message: "keepassxc keyfile path must not start with '-'"}
		}
		if err := checkPrivateRegularFile(keyfile, "keepassxc keyfile"); err != nil {
			return "", err
		}
		args = append(args, "-k", keyfile)
	}
	var stdinRaw []byte
	if entry.PasswordEnv != "" {
		pw, ok := os.LookupEnv(entry.PasswordEnv)
		if !ok || pw == "" {
			return "", &Error{Code: "secret_not_found", Message: fmt.Sprintf("keepassxc password_env %s is unset", entry.PasswordEnv)}
		}
		stdinRaw = append([]byte(pw), '\n')
		defer func() {
			for i := range stdinRaw {
				stdinRaw[i] = 0
			}
		}()
	} else {
		args = append(args, "--no-password")
	}
	args = append(args, "--", dbPath, entryPath)

	callCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	bin := b.KeePassXCBin
	if bin == "" {
		bin = "keepassxc-cli"
	}
	cmd := exec.CommandContext(callCtx, bin, args...)
	cmd.Stdin = bytes.NewReader(stdinRaw)
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		// Never echo stderr verbatim in case keepassxc printed sensitive metadata.
		return "", &Error{Code: "secret_not_found", Message: fmt.Sprintf("keepassxc-cli failed for field %q", field)}
	}
	val := strings.TrimRight(stdout.String(), "\r\n")
	if val == "" {
		return "", &Error{Code: "secret_not_found", Message: fmt.Sprintf("keepassxc entry returned empty %q", field)}
	}
	return val, nil
}

// MatchOrigin validates targetOrigin against operator-configured allowed_origins.
// Empty allowed_origins fails closed (returns false).
func MatchOrigin(targetOrigin string, allowed []string) bool {
	if len(allowed) == 0 {
		return false
	}
	tu, err := url.Parse(strings.TrimSpace(targetOrigin))
	if err != nil || (tu.Scheme != "http" && tu.Scheme != "https") || tu.Hostname() == "" {
		return false
	}
	if tu.User != nil || (tu.Path != "" && tu.Path != "/") || tu.RawQuery != "" || tu.Fragment != "" {
		return false
	}
	tScheme := strings.ToLower(tu.Scheme)
	tHost := strings.TrimSuffix(strings.ToLower(tu.Hostname()), ".")
	tPort := canonicalPort(tScheme, tu.Port())

	for _, rawPat := range allowed {
		pat := strings.TrimSpace(rawPat)
		if pat == "" {
			continue
		}
		if strings.Contains(pat, "://*.") {
			idx := strings.Index(pat, "://*.")
			pScheme := strings.ToLower(pat[:idx])
			if pScheme != tScheme {
				continue
			}
			rest := pat[idx+len("://*."):]
			if slash := strings.IndexByte(rest, '/'); slash >= 0 {
				rest = rest[:slash]
			}
			if strings.ContainsAny(rest, "@?#/\\ \t\r\n") {
				continue
			}
			pHost, pPort := splitHostPortSafe(rest, pScheme)
			pHost = strings.TrimSuffix(strings.ToLower(pHost), ".")
			if !isSafeWildcardBase(pHost) {
				continue
			}
			if pPort != tPort {
				continue
			}
			// Strict subdomain match (aligns with BrandAgentAllowlist.mjs: *.example.com does NOT match apex example.com).
			if strings.HasSuffix(tHost, "."+pHost) && len(tHost) > len(pHost)+1 {
				return true
			}
			continue
		}
		pu, err := url.Parse(pat)
		if err != nil || pu.Hostname() == "" || pu.User != nil {
			continue
		}
		pScheme := strings.ToLower(pu.Scheme)
		if pScheme != tScheme {
			continue
		}
		pHost := strings.TrimSuffix(strings.ToLower(pu.Hostname()), ".")
		if pHost == tHost && canonicalPort(pScheme, pu.Port()) == tPort {
			return true
		}
	}
	return false
}

func canonicalPort(scheme, port string) string {
	if port != "" {
		return port
	}
	if scheme == "https" {
		return "443"
	}
	if scheme == "http" {
		return "80"
	}
	return ""
}

func splitHostPortSafe(hostport, scheme string) (string, string) {
	u, err := url.Parse(scheme + "://" + hostport)
	if err != nil || u.User != nil {
		return "", ""
	}
	return u.Hostname(), canonicalPort(scheme, u.Port())
}

// isSafeWildcardBase blocks single-label TLDs (*.com) and well-known public/multi-tenant suffixes.
func isSafeWildcardBase(host string) bool {
	if host == "" || strings.Contains(host, "*") {
		return false
	}
	parts := strings.Split(host, ".")
	if len(parts) < 2 {
		return false
	}
	for _, p := range parts {
		if p == "" {
			return false
		}
	}
	if len(parts) == 2 {
		publicSuffixes := map[string]bool{
			"co.uk": true, "org.uk": true, "ac.uk": true, "gov.uk": true,
			"com.au": true, "net.au": true, "org.au": true, "gov.au": true, "edu.au": true,
			"co.jp": true, "or.jp": true, "ne.jp": true,
			"co.nz": true, "com.br": true, "com.mx": true, "com.cn": true,
			"com.sg": true, "com.hk": true, "com.tw": true, "com.ar": true,
			"co.in": true, "com.in": true, "co.za": true, "co.kr": true,
			"co.id": true, "co.il": true, "co.th": true,
			"github.io": true, "gitlab.io": true, "pages.dev": true,
			"vercel.app": true, "netlify.app": true, "herokuapp.com": true,
			"appspot.com": true, "amazonaws.com": true, "cloudfront.net": true,
			"azurewebsites.net": true, "firebaseapp.com": true, "web.app": true,
			"workers.dev": true, "fly.dev": true, "onrender.com": true,
		}
		if publicSuffixes[host] {
			return false
		}
	}
	return true
}

func firstNonEmpty(values ...string) string {
	for _, v := range values {
		if strings.TrimSpace(v) != "" {
			return v
		}
	}
	return ""
}
