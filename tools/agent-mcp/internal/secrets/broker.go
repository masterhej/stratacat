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
	"path"
	"path/filepath"
	"runtime"
	"strings"
	"time"
	"unicode"

	"brandbrowser-agent/internal/browser"
)

const (
	maxCommandOutputBytes = 1 << 20
	maxSecretFileBytes    = 1 << 20 // 1 MiB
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
// Arbitrary shell commands are intentionally unsupported; command sources use
// an exact argv vector without a shell and remain disabled unless the operator
// configures STRATACAT_SECRET_COMMAND_ALLOW.
type AliasEntry struct {
	Source         string            `json:"source"` // env | file | keepassxc | totp | command
	Brand          string            `json:"brand,omitempty"`
	Brands         []string          `json:"brands,omitempty"`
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
	KeyfileEnv     string            `json:"keyfile_env,omitempty"`
	Argv           []string          `json:"argv,omitempty"`
	TOTPSecret     string            `json:"totp_secret,omitempty"`
	TOTPSecretEnv  string            `json:"totp_secret_env,omitempty"`
	TOTPPeriod     int               `json:"totp_period,omitempty"`
	TOTPDigits     int               `json:"totp_digits,omitempty"`
	TOTPAlgorithm  string            `json:"totp_algorithm,omitempty"`
}

// InlineSecret is the caller-supplied local source descriptor accepted by
// fill_secret and fill_http_auth. Unlike secrets.json aliases, inline sources
// are not trusted merely because they were supplied by the MCP caller: env and
// command resolution require explicit operator allowlists, files are confined
// to STRATACAT_SECRET_DIRS, and origins are mandatory.
type InlineSecret struct {
	Source      string   `json:"source"`
	Name        string   `json:"name,omitempty"`
	Env         string   `json:"env,omitempty"`
	UsernameEnv string   `json:"username_env,omitempty"`
	Path        string   `json:"path,omitempty"`
	Field       string   `json:"field,omitempty"`
	Entry       string   `json:"entry,omitempty"`
	Database    string   `json:"database,omitempty"`
	Keyfile     string   `json:"keyfile,omitempty"`
	KeyfileEnv  string   `json:"keyfile_env,omitempty"`
	PasswordEnv string   `json:"password_env,omitempty"`
	SeedEnv     string   `json:"seed_env,omitempty"`
	Argv        []string `json:"argv,omitempty"`
	Origins     []string `json:"origins,omitempty"`
	Length      int      `json:"length,omitempty"`
	Rotate      bool     `json:"rotate,omitempty"`
	Username    string   `json:"username,omitempty"`
}

// Broker resolves credentials from operator-configured local sources without
// exposing secret values to the LLM. Command execution is exact-argv only and
// never involves a shell.
type Broker struct {
	ConfigPath         string
	GeneratedVaultPath string
	ProfileDir         string
	ConnectedInstance  bool
	SecretDirs         []string
	KeePassXCBin       string
	KeePassXCDB        string
	EnvAllowlist       []string
	CommandAllowlist   []string
	Now                func() time.Time

	brandScopeRequired bool
	brandContext       []string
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
		ConfigPath:         DefaultConfigPath(),
		GeneratedVaultPath: strings.TrimSpace(os.Getenv("STRATACAT_GENERATED_SECRETS_FILE")),
		SecretDirs:         dirs,
		KeePassXCBin:       bin,
		KeePassXCDB:        strings.TrimSpace(os.Getenv("STRATACAT_KEEPASSXC_DB")),
		EnvAllowlist:       commaList(os.Getenv("STRATACAT_SECRET_ENV_ALLOW")),
		CommandAllowlist:   commaList(os.Getenv("STRATACAT_SECRET_COMMAND_ALLOW")),
		Now:                time.Now,
	}
}

// BrandScopedBroker creates a default broker pinned to the active session's brand
// identifiers. Both MCP and CLI MUST construct secret brokers through this helper
// so brand-partitioning rules are identical across surfaces.
func BrandScopedBroker(brands ...string) *Broker {
	return DefaultBroker().WithBrandContext(brands...)
}

// WithBrandContext returns a copy of the broker that enforces brand isolation
// across KeePassXC entries, brand-prefixed aliases (<brand>/<site>), explicit
// alias brand filters, and generated vault keys.
func (b *Broker) WithBrandContext(brands ...string) *Broker {
	if b == nil {
		b = DefaultBroker()
	}
	clone := *b
	clone.brandScopeRequired = true
	clone.brandContext = make([]string, 0, len(brands))
	seen := make(map[string]bool, len(brands))
	for _, brand := range brands {
		brand = strings.TrimSpace(brand)
		if brand == "" {
			continue
		}
		key := strings.ToLower(brand)
		if !seen[key] {
			seen[key] = true
			clone.brandContext = append(clone.brandContext, brand)
		}
	}
	return &clone
}

// WithProfileDir returns a copy of the broker bound to a connected instance's
// profile directory for generated-secret vault resolution.
func (b *Broker) WithProfileDir(profileDir string, connected bool) *Broker {
	if b == nil {
		b = DefaultBroker()
	}
	clone := *b
	clone.ProfileDir = strings.TrimSpace(profileDir)
	clone.ConnectedInstance = connected
	return &clone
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

func commaList(raw string) []string {
	if strings.TrimSpace(raw) == "" {
		return nil
	}
	parts := strings.Split(raw, ",")
	out := make([]string, 0, len(parts))
	for _, part := range parts {
		if value := strings.TrimSpace(part); value != "" {
			out = append(out, value)
		}
	}
	return out
}

func checkPrivateRegularFile(path, label string) error {
	return checkPrivateRegularFileWithEcho(path, label, true)
}

func checkPrivateRegularFileWithEcho(path, label string, echoPath bool) error {
	formatPath := func(prefix, detail string) string {
		if echoPath {
			if detail != "" {
				return fmt.Sprintf("%s %s %s", prefix, path, detail)
			}
			return fmt.Sprintf("%s: %s", prefix, path)
		}
		if detail != "" {
			return fmt.Sprintf("%s %s", prefix, detail)
		}
		return prefix
	}
	info, err := os.Lstat(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return &Error{Code: "secret_not_found", Message: formatPath(label+" not found", "")}
		}
		if echoPath {
			return &Error{Code: "secret_not_found", Message: fmt.Sprintf("unable to stat %s: %v", label, err)}
		}
		return &Error{Code: "secret_not_found", Message: fmt.Sprintf("unable to access %s", label)}
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return &Error{Code: "symlink_rejected", Message: formatPath("refusing symlink "+label, "")}
	}
	if !info.Mode().IsRegular() {
		return &Error{Code: "secret_target_invalid", Message: formatPath(label+" must be a regular file", "")}
	}
	if runtime.GOOS != "windows" && info.Mode().Perm()&0o077 != 0 {
		return &Error{
			Code:    "secret_target_invalid",
			Message: formatPath(label, fmt.Sprintf("has insecure permissions %04o (must be 0600)", info.Mode().Perm())),
		}
	}
	return nil
}

func relInsideDir(base, target string) (string, bool) {
	rel, err := filepath.Rel(base, target)
	if err != nil || rel == "" || rel == "." || filepath.IsAbs(rel) || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return "", false
	}
	return filepath.ToSlash(rel), true
}

// confinePathToDirs checks lexical containment under operator-configured
// STRATACAT_SECRET_DIRS before touching rawPath on the filesystem, eliminating
// existence/mode/symlink probing outside allowed directories.
func confinePathToDirs(rawPath string, dirs []string, label string) (string, string, error) {
	if len(dirs) == 0 {
		return "", "", &Error{
			Code:    "secret_source_denied",
			Message: fmt.Sprintf("%s requires STRATACAT_SECRET_DIRS to confine readable secret directories", label),
		}
	}
	absPath, err := filepath.Abs(rawPath)
	if err != nil {
		return "", "", &Error{Code: "secret_not_found", Message: fmt.Sprintf("invalid %s path", label)}
	}
	for _, dir := range dirs {
		absDir, err := filepath.Abs(dir)
		if err != nil {
			continue
		}
		realDir, err := filepath.EvalSymlinks(absDir)
		if err != nil {
			continue
		}
		if rel, ok := relInsideDir(absDir, absPath); ok {
			return realDir, rel, nil
		}
		if rel, ok := relInsideDir(realDir, absPath); ok {
			return realDir, rel, nil
		}
	}
	return "", "", &Error{Code: "secret_source_denied", Message: fmt.Sprintf("%s is outside STRATACAT_SECRET_DIRS", label)}
}

func verifyNoIntermediateSymlinks(rootDir, relPath, label string) error {
	parts := strings.Split(filepath.ToSlash(relPath), "/")
	cur := rootDir
	for i := 0; i < len(parts)-1; i++ {
		if parts[i] == "" || parts[i] == "." || parts[i] == ".." {
			return &Error{Code: "secret_source_denied", Message: fmt.Sprintf("%s path escapes confined directory", label)}
		}
		cur = filepath.Join(cur, parts[i])
		info, err := os.Lstat(cur)
		if err != nil {
			if errors.Is(err, os.ErrNotExist) {
				return &Error{Code: "secret_not_found", Message: fmt.Sprintf("%s not found", label)}
			}
			return &Error{Code: "secret_not_found", Message: fmt.Sprintf("unable to access %s", label)}
		}
		if info.Mode()&os.ModeSymlink != 0 {
			return &Error{Code: "symlink_rejected", Message: fmt.Sprintf("refusing symlink directory component in %s", label)}
		}
	}
	return nil
}

func matchesOperatorPath(rawPath, operatorPath string) bool {
	if strings.TrimSpace(operatorPath) == "" {
		return false
	}
	absCandidate, err := filepath.Abs(rawPath)
	if err != nil {
		return false
	}
	absOp, err := filepath.Abs(operatorPath)
	if err != nil {
		return false
	}
	if absCandidate == absOp {
		return true
	}
	if realOp, err := filepath.EvalSymlinks(absOp); err == nil && absCandidate == realOp {
		return true
	}
	return false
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
	if err := b.validateAliasBrand(alias, entry); err != nil {
		return "", err
	}
	// CRITICAL (#12): verify targetOrigin against allowed_origins BEFORE touching
	// env vars, files, commands, or KeePassXC so mismatched origins never trigger
	// secret reads.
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
		return b.resolveKeePassXC(ctx, entry, field, false)
	case "totp":
		return b.resolveTOTP(entry, field)
	case "command":
		return b.resolveCommand(ctx, entry.Argv, field)
	default:
		return "", &Error{
			Code:    "secret_target_invalid",
			Message: fmt.Sprintf("unsupported secret source %q for alias %q", entry.Source, alias),
		}
	}
}

// ParseInlineSecret decodes and minimally validates an inline secret descriptor.
func ParseInlineSecret(raw json.RawMessage) (InlineSecret, error) {
	var secret InlineSecret
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) || trimmed[0] != '{' {
		return secret, &Error{Code: "invalid_params", Message: "inline secret must be an object"}
	}
	if err := json.Unmarshal(trimmed, &secret); err != nil {
		return secret, &Error{Code: "invalid_params", Message: "invalid inline secret descriptor"}
	}
	if strings.TrimSpace(secret.Source) == "" {
		return secret, &Error{Code: "invalid_params", Message: "inline secret requires source"}
	}
	return secret, nil
}

// ResolveInline resolves a caller-supplied inline source after enforcing its
// mandatory origins and the operator policy appropriate to the source backend.
// Origin policy is checked before any environment variable, file, command, or
// KeePassXC database is touched.
func (b *Broker) ResolveInline(ctx context.Context, secret InlineSecret, field, targetOrigin string) (string, error) {
	requestedField := normalizeField(field)
	if requestedField == "" {
		return "", &Error{Code: "invalid_params", Message: "field must be password, username, or totp"}
	}
	if strings.TrimSpace(field) == "" && strings.TrimSpace(secret.Field) != "" {
		requestedField = normalizeField(secret.Field)
		if requestedField == "" {
			return "", &Error{Code: "invalid_params", Message: "inline secret field must be password, username, or totp"}
		}
	}
	src := strings.ToLower(strings.TrimSpace(secret.Source))
	if src == "generate" {
		val, _, err := b.ResolveGenerated(secret, requestedField, targetOrigin)
		return val, err
	}
	// Inline origins are fail-closed: absent or mismatched origins are always
	// secret_origin_mismatch, and this check precedes all secret backend access.
	if len(secret.Origins) == 0 || !MatchOrigin(targetOrigin, secret.Origins) {
		return "", &Error{
			Code:    "secret_origin_mismatch",
			Message: "inline secret origins are missing or do not permit the target origin",
		}
	}

	entry := AliasEntry{
		Source:        secret.Source,
		Env:           firstNonEmpty(secret.Name, secret.Env),
		UsernameEnv:   secret.UsernameEnv,
		PasswordEnv:   secret.PasswordEnv,
		File:          secret.Path,
		Database:      secret.Database,
		Entry:         secret.Entry,
		Keyfile:       secret.Keyfile,
		KeyfileEnv:    secret.KeyfileEnv,
		Argv:          append([]string(nil), secret.Argv...),
		TOTPSecretEnv: secret.SeedEnv,
	}
	switch src {
	case "env":
		return b.resolveInlineEnv(secret, requestedField)
	case "file":
		return b.resolveFile(entry, requestedField)
	case "keepassxc":
		return b.resolveKeePassXC(ctx, entry, requestedField, true)
	case "totp":
		return b.resolveInlineTOTP(secret, requestedField)
	case "command":
		return b.resolveCommand(ctx, secret.Argv, requestedField)
	default:
		return "", &Error{Code: "secret_target_invalid", Message: fmt.Sprintf("unsupported inline secret source %q", secret.Source)}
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

func (b *Broker) envAllowlist() []string {
	if len(b.EnvAllowlist) != 0 {
		return b.EnvAllowlist
	}
	return commaList(os.Getenv("STRATACAT_SECRET_ENV_ALLOW"))
}

func (b *Broker) commandAllowlist() []string {
	if len(b.CommandAllowlist) != 0 {
		return b.CommandAllowlist
	}
	return commaList(os.Getenv("STRATACAT_SECRET_COMMAND_ALLOW"))
}

func (b *Broker) secretDirs() []string {
	if len(b.SecretDirs) != 0 {
		return b.SecretDirs
	}
	raw := os.Getenv("STRATACAT_SECRET_DIRS")
	if strings.TrimSpace(raw) == "" {
		return nil
	}
	var dirs []string
	for _, part := range filepath.SplitList(raw) {
		if dir := strings.TrimSpace(part); dir != "" {
			dirs = append(dirs, dir)
		}
	}
	return dirs
}

func (b *Broker) envNameAllowed(name string) bool {
	name = strings.TrimSpace(name)
	if name == "" {
		return false
	}
	for _, pattern := range b.envAllowlist() {
		if pattern == name {
			return true
		}
		if strings.ContainsAny(pattern, "*?[") {
			if matched, err := path.Match(pattern, name); err == nil && matched {
				return true
			}
		}
	}
	return false
}

func lookupSecretEnv(name string) (string, error) {
	val, exists := os.LookupEnv(name)
	if !exists || val == "" {
		return "", &Error{Code: "secret_not_found", Message: fmt.Sprintf("environment variable %s is unset or empty", name)}
	}
	return val, nil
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
	val, err := lookupSecretEnv(varName)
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
			return "", &Error{Code: "secret_target_invalid", Message: "invalid TOTP seed in configured environment variable"}
		}
		return code, nil
	}
	return val, nil
}

func inlineEnvVarName(secret InlineSecret, field string) string {
	switch field {
	case "password":
		return firstNonEmpty(secret.Name, secret.Env, secret.PasswordEnv)
	case "username":
		return firstNonEmpty(secret.UsernameEnv, secret.Name, secret.Env)
	case "totp":
		return firstNonEmpty(secret.SeedEnv, secret.Name, secret.Env)
	}
	return ""
}

func (b *Broker) resolveInlineEnv(secret InlineSecret, field string) (string, error) {
	varName := strings.TrimSpace(inlineEnvVarName(secret, field))
	if varName == "" {
		return "", &Error{Code: "secret_not_found", Message: fmt.Sprintf("inline env source has no variable configured for field %q", field)}
	}
	if !b.envNameAllowed(varName) {
		return "", &Error{Code: "secret_source_denied", Message: fmt.Sprintf("environment variable %s is not allowed by STRATACAT_SECRET_ENV_ALLOW", varName)}
	}
	val, err := lookupSecretEnv(varName)
	if err != nil {
		return "", err
	}
	if field == "totp" {
		code, err := GenerateTOTP(val, b.nowTime(), TOTPParams{})
		if err != nil {
			return "", &Error{Code: "secret_target_invalid", Message: "invalid TOTP seed in inline environment variable"}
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
	// Confine lexically BEFORE touching rawPath on disk to prevent filesystem
	// existence/mode oracles outside STRATACAT_SECRET_DIRS.
	rootDir, relPath, err := confinePathToDirs(rawPath, b.secretDirs(), "secret file")
	if err != nil {
		return "", err
	}
	data, err := readConfinedPrivateFile(rootDir, relPath, "secret file")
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

func isSecretKVKey(k string) bool {
	if k == "" {
		return false
	}
	for i, r := range k {
		if i == 0 {
			if !((r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || r == '_') {
				return false
			}
			continue
		}
		if !((r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '_' || r == '-' || r == '.') {
			return false
		}
	}
	return true
}

func isKnownKVKey(k, targetKey string, fieldMap map[string]string) bool {
	if strings.EqualFold(k, targetKey) {
		return true
	}
	switch strings.ToLower(k) {
	case "username", "password", "totp":
		return true
	}
	for _, mapped := range fieldMap {
		if mapped != "" && strings.EqualFold(k, strings.TrimSpace(mapped)) {
			return true
		}
	}
	return false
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
	// Collect non-empty, non-comment lines.
	rawLines := strings.Split(trimmed, "\n")
	activeLines := make([]string, 0, len(rawLines))
	for _, line := range rawLines {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		activeLines = append(activeLines, line)
	}
	if len(activeLines) == 0 {
		return "", &Error{Code: "secret_not_found", Message: "secret file is empty"}
	}
	// key=value lines support (ignoring padded Base32/Base64 plaintext such as GEZDGNBVGY3TQOJQ======)
	kvFound := false
	for _, line := range activeLines {
		eq := strings.IndexByte(line, '=')
		if eq <= 0 {
			continue
		}
		k := strings.TrimSpace(line[:eq])
		v := strings.TrimSpace(line[eq+1:])
		if !isSecretKVKey(k) || v == "" || strings.Trim(v, "=") == "" {
			continue
		}
		if len(activeLines) == 1 && !isKnownKVKey(k, targetKey, fieldMap) {
			continue
		}
		kvFound = true
		if strings.EqualFold(k, targetKey) {
			return v, nil
		}
	}
	if kvFound {
		return "", &Error{Code: "secret_not_found", Message: fmt.Sprintf("field %q missing in key=value secret file", field)}
	}
	// Single-line plaintext secret (password or totp seed)
	if field == "password" || field == "totp" {
		return activeLines[0], nil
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

func (b *Broker) resolveInlineTOTP(secret InlineSecret, field string) (string, error) {
	if field != "totp" && field != "password" {
		return "", &Error{Code: "secret_not_found", Message: "inline totp source only provides totp codes"}
	}
	varName := strings.TrimSpace(firstNonEmpty(secret.SeedEnv, secret.Name, secret.Env))
	if varName == "" {
		return "", &Error{Code: "secret_not_found", Message: "inline totp source requires seed_env"}
	}
	if !b.envNameAllowed(varName) {
		return "", &Error{Code: "secret_source_denied", Message: fmt.Sprintf("environment variable %s is not allowed by STRATACAT_SECRET_ENV_ALLOW", varName)}
	}
	seed, err := lookupSecretEnv(varName)
	if err != nil {
		return "", err
	}
	code, err := GenerateTOTP(seed, b.nowTime(), TOTPParams{})
	if err != nil {
		return "", &Error{Code: "secret_target_invalid", Message: "invalid TOTP secret seed"}
	}
	return code, nil
}

type cappedBuffer struct {
	limit    int
	buf      bytes.Buffer
	overflow bool
}

func (b *cappedBuffer) Write(p []byte) (int, error) {
	remaining := b.limit - b.buf.Len()
	if remaining > 0 {
		if len(p) <= remaining {
			_, _ = b.buf.Write(p)
		} else {
			_, _ = b.buf.Write(p[:remaining])
			b.overflow = true
		}
	} else if len(p) != 0 {
		b.overflow = true
	}
	return len(p), nil
}

func (b *cappedBuffer) String() string { return b.buf.String() }

// resolveCommand executes an exact argv vector without a shell. The backend is
// disabled unless STRATACAT_SECRET_COMMAND_ALLOW explicitly permits argv[0]:
// bare basename allowlist entries only permit bare basename argv[0] resolved
// through trusted PATH, while path-qualified argv[0] must match a canonicalized
// absolute path entry in STRATACAT_SECRET_COMMAND_ALLOW.
func (b *Broker) resolveCommand(ctx context.Context, argv []string, field string) (string, error) {
	allowlist := b.commandAllowlist()
	if len(allowlist) == 0 {
		return "", &Error{Code: "secret_command_disabled", Message: "command secret resolution is disabled; configure STRATACAT_SECRET_COMMAND_ALLOW"}
	}
	if len(argv) == 0 || strings.TrimSpace(argv[0]) == "" {
		return "", &Error{Code: "invalid_params", Message: "command secret source requires a non-empty argv vector"}
	}
	rawExe := strings.TrimSpace(argv[0])
	exeHasSep := strings.ContainsAny(rawExe, `/\`)
	resolvedExe := ""
	for _, candidate := range allowlist {
		candidate = strings.TrimSpace(candidate)
		if candidate == "" || candidate == "." || candidate == ".." {
			continue
		}
		candHasSep := strings.ContainsAny(candidate, `/\`)
		if !candHasSep {
			if exeHasSep || rawExe != candidate {
				continue
			}
			lookedUp, err := exec.LookPath(rawExe)
			if err != nil {
				return "", &Error{Code: "secret_not_found", Message: "allowed secret command executable was not found in PATH"}
			}
			resolvedExe = lookedUp
			break
		}
		if !filepath.IsAbs(candidate) {
			continue
		}
		canonCand, err := filepath.EvalSymlinks(filepath.Clean(candidate))
		if err != nil {
			continue
		}
		target := rawExe
		if !exeHasSep {
			lookedUp, err := exec.LookPath(rawExe)
			if err != nil {
				continue
			}
			target = lookedUp
		} else if !filepath.IsAbs(target) {
			continue
		}
		canonExe, err := filepath.EvalSymlinks(filepath.Clean(target))
		if err != nil {
			continue
		}
		if canonExe == canonCand {
			resolvedExe = canonExe
			break
		}
	}
	if resolvedExe == "" {
		return "", &Error{Code: "secret_source_denied", Message: "command executable is not allowed by STRATACAT_SECRET_COMMAND_ALLOW"}
	}

	callCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	cmd := exec.CommandContext(callCtx, resolvedExe, argv[1:]...)
	stdout := &cappedBuffer{limit: maxCommandOutputBytes}
	stderr := &cappedBuffer{limit: 4096}
	cmd.Stdout = stdout
	cmd.Stderr = stderr
	if err := cmd.Run(); err != nil {
		if errors.Is(callCtx.Err(), context.DeadlineExceeded) {
			return "", &Error{Code: "timeout", Message: fmt.Sprintf("secret command timed out for field %q", field)}
		}
		// Never echo stderr verbatim in case the command printed sensitive material.
		return "", &Error{Code: "secret_not_found", Message: fmt.Sprintf("secret command failed for field %q", field)}
	}
	if stdout.overflow {
		return "", &Error{Code: "too_large", Message: "secret command output exceeds the secret size limit"}
	}
	val := strings.TrimRight(stdout.String(), "\r\n")
	if val == "" {
		return "", &Error{Code: "secret_not_found", Message: fmt.Sprintf("secret command returned empty output for field %q", field)}
	}
	return val, nil
}

func (b *Broker) effectiveKeePassXCDB() string {
	if strings.TrimSpace(b.KeePassXCDB) != "" {
		return strings.TrimSpace(b.KeePassXCDB)
	}
	return strings.TrimSpace(os.Getenv("STRATACAT_KEEPASSXC_DB"))
}

// resolveKeePassXC invokes the fixed keepassxc-cli binary with argv array (zero shell),
// passing the master password over stdin from an env var (#50).
// When inline is true, caller-supplied env var names must pass STRATACAT_SECRET_ENV_ALLOW,
// and caller-supplied database/keyfile paths must be confined to STRATACAT_SECRET_DIRS
// (or match STRATACAT_KEEPASSXC_DB for database).
func (b *Broker) resolveKeePassXC(ctx context.Context, entry AliasEntry, field string, inline bool) (string, error) {
	defaultDB := b.effectiveKeePassXCDB()
	explicitDB := strings.TrimSpace(entry.Database)
	dbPath := explicitDB
	if dbPath == "" {
		dbPath = defaultDB
	}
	entryPath := strings.TrimSpace(entry.Entry)
	if dbPath == "" || entryPath == "" {
		return "", &Error{Code: "secret_target_invalid", Message: "keepassxc secret requires database (or STRATACAT_KEEPASSXC_DB) and entry"}
	}
	// Reject argument injection via leading '-' on database, keyfile, or entry path.
	if strings.HasPrefix(dbPath, "-") || strings.HasPrefix(entryPath, "-") {
		return "", &Error{Code: "secret_target_invalid", Message: "keepassxc database and entry paths must not start with '-'"}
	}
	if err := b.validateKeePassXCEntry(entryPath); err != nil {
		return "", err
	}
	if inline && explicitDB != "" && !matchesOperatorPath(explicitDB, defaultDB) {
		rootDir, relPath, err := confinePathToDirs(explicitDB, b.secretDirs(), "keepassxc database")
		if err != nil {
			return "", err
		}
		if err := verifyNoIntermediateSymlinks(rootDir, relPath, "keepassxc database"); err != nil {
			return "", err
		}
		dbPath = filepath.Join(rootDir, filepath.FromSlash(relPath))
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
	keyfile := strings.TrimSpace(entry.Keyfile)
	keyfileFromEnv := false
	if keyfile == "" && strings.TrimSpace(entry.KeyfileEnv) != "" {
		keyfileEnv := strings.TrimSpace(entry.KeyfileEnv)
		if inline && !b.envNameAllowed(keyfileEnv) {
			return "", &Error{Code: "secret_source_denied", Message: fmt.Sprintf("environment variable %s is not allowed by STRATACAT_SECRET_ENV_ALLOW", keyfileEnv)}
		}
		value, ok := os.LookupEnv(keyfileEnv)
		if !ok || strings.TrimSpace(value) == "" {
			return "", &Error{Code: "secret_not_found", Message: fmt.Sprintf("keepassxc keyfile_env %s is unset", keyfileEnv)}
		}
		keyfile = strings.TrimSpace(value)
		keyfileFromEnv = true
	}
	if keyfile != "" {
		if strings.HasPrefix(keyfile, "-") {
			return "", &Error{Code: "secret_target_invalid", Message: "keepassxc keyfile path must not start with '-'"}
		}
		if inline {
			rootDir, relPath, err := confinePathToDirs(keyfile, b.secretDirs(), "keepassxc keyfile")
			if err != nil {
				return "", err
			}
			if err := verifyNoIntermediateSymlinks(rootDir, relPath, "keepassxc keyfile"); err != nil {
				return "", err
			}
			keyfile = filepath.Join(rootDir, filepath.FromSlash(relPath))
		}
		// Never echo keyfile_env-derived values in error messages.
		if err := checkPrivateRegularFileWithEcho(keyfile, "keepassxc keyfile", !keyfileFromEnv); err != nil {
			return "", err
		}
		args = append(args, "-k", keyfile)
	}
	var stdinRaw []byte
	if pwEnv := strings.TrimSpace(entry.PasswordEnv); pwEnv != "" {
		if inline && !b.envNameAllowed(pwEnv) {
			return "", &Error{Code: "secret_source_denied", Message: fmt.Sprintf("environment variable %s is not allowed by STRATACAT_SECRET_ENV_ALLOW", pwEnv)}
		}
		pw, ok := os.LookupEnv(pwEnv)
		if !ok || pw == "" {
			return "", &Error{Code: "secret_not_found", Message: fmt.Sprintf("keepassxc password_env %s is unset", pwEnv)}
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

func (b *Broker) validateAliasBrand(alias string, entry AliasEntry) error {
	if !b.brandScopeRequired {
		return nil
	}
	explicitBrands := make([]string, 0, 1+len(entry.Brands))
	if strings.TrimSpace(entry.Brand) != "" {
		explicitBrands = append(explicitBrands, strings.TrimSpace(entry.Brand))
	}
	for _, br := range entry.Brands {
		if trimmed := strings.TrimSpace(br); trimmed != "" {
			explicitBrands = append(explicitBrands, trimmed)
		}
	}
	if len(explicitBrands) > 0 {
		for _, allowed := range explicitBrands {
			if allowed == "*" {
				return nil
			}
		}
		if len(b.brandContext) == 0 {
			return &Error{Code: "secret_source_denied", Message: "active session brand is unknown; refusing brand-scoped secret alias"}
		}
		for _, allowed := range explicitBrands {
			if brandScopeMatches(allowed, b.brandContext) {
				return nil
			}
		}
		return &Error{Code: "secret_source_denied", Message: fmt.Sprintf("secret alias %q is not permitted for the active brand", alias)}
	}
	if slash := strings.IndexByte(alias, '/'); slash > 0 && len(b.brandContext) > 0 {
		prefix := strings.TrimSpace(alias[:slash])
		if prefix != "" && !strings.EqualFold(prefix, "shared") && !brandScopeMatches(prefix, b.brandContext) {
			return &Error{Code: "secret_source_denied", Message: fmt.Sprintf("secret alias %q belongs to a different brand", alias)}
		}
	}
	return nil
}

func (b *Broker) validateKeePassXCEntry(entryPath string) error {
	trimmed := strings.TrimSpace(entryPath)
	if trimmed == "" || strings.ContainsAny(trimmed, "\\\x00\r\n") {
		return &Error{Code: "secret_target_invalid", Message: "keepassxc entries must use the Stratacat/<brand>/<site> layout"}
	}
	trimmed = strings.TrimPrefix(trimmed, "/")
	parts := strings.Split(trimmed, "/")
	if len(parts) < 3 || parts[0] != "Stratacat" {
		return &Error{Code: "secret_target_invalid", Message: "keepassxc entries must use the Stratacat/<brand>/<site> layout"}
	}
	for _, part := range parts {
		if part == "" || part == "." || part == ".." || strings.TrimSpace(part) != part {
			return &Error{Code: "secret_target_invalid", Message: "keepassxc entries must not contain empty, '.', or '..' path segments"}
		}
	}
	if !b.brandScopeRequired {
		return nil
	}
	if len(b.brandContext) == 0 {
		return &Error{Code: "secret_source_denied", Message: "active session brand is unknown; refusing KeePassXC resolution"}
	}
	if !brandScopeMatches(parts[1], b.brandContext) {
		return &Error{Code: "secret_source_denied", Message: "keepassxc entry brand does not match the active session brand"}
	}
	return nil
}

func brandScopeMatches(entryBrand string, candidates []string) bool {
	entryKey := normalizedBrandKey(entryBrand)
	for _, candidate := range candidates {
		candidate = strings.TrimSpace(candidate)
		if candidate == "" {
			continue
		}
		if strings.EqualFold(entryBrand, candidate) {
			return true
		}
		candidateKey := normalizedBrandKey(candidate)
		if entryKey != "" && entryKey == candidateKey {
			return true
		}
	}
	return false
}

func normalizedBrandKey(value string) string {
	var out strings.Builder
	separatorPending := false
	for _, r := range strings.ToLower(strings.TrimSpace(value)) {
		if unicode.IsLetter(r) || unicode.IsDigit(r) {
			if separatorPending && out.Len() > 0 {
				out.WriteByte('-')
			}
			separatorPending = false
			out.WriteRune(r)
		} else {
			separatorPending = true
		}
	}
	return out.String()
}

// normalizeOrigin canonicalizes an http/https origin string into
// "scheme://host" or "scheme://host:port" (omitting default ports 80/443),
// returning "" if raw is not a valid bare http/https origin.
func normalizeOrigin(raw string) string {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Hostname() == "" {
		return ""
	}
	if u.User != nil || (u.Path != "" && u.Path != "/") || u.RawQuery != "" || u.Fragment != "" {
		return ""
	}
	scheme := strings.ToLower(u.Scheme)
	host := strings.TrimSuffix(strings.ToLower(u.Hostname()), ".")
	if host == "" {
		return ""
	}
	if strings.Contains(host, ":") {
		host = "[" + host + "]"
	}
	port := u.Port()
	if port != "" && ((scheme == "https" && port == "443") || (scheme == "http" && port == "80")) {
		port = ""
	}
	if port != "" {
		return scheme + "://" + host + ":" + port
	}
	return scheme + "://" + host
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
				if rest[slash:] != "/" {
					continue
				}
				rest = rest[:slash]
			}
			if strings.ContainsAny(rest, "@?#/\\ \t\r\n") {
				continue
			}
			pHost, pPort := splitHostPortSafe(rest, pScheme)
			pHost = strings.TrimSuffix(strings.ToLower(pHost), ".")
			if pHost == "" || !isSafeWildcardBase(pHost) {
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
		if err != nil || pu.Hostname() == "" || pu.User != nil ||
			(pu.Path != "" && pu.Path != "/") || pu.RawQuery != "" || pu.Fragment != "" {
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

// isSafeWildcardBase blocks single-label TLDs (*.com) and the generated shared
// multi-label/public-suffix table used by the JavaScript enforcement layer.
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
	if _, publicSuffix := browser.MultiLabelPublicSuffixes[host]; publicSuffix {
		return false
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
