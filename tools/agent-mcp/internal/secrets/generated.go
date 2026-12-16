package secrets

import (
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"math/big"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"sync"
	"time"
)

const (
	defaultGeneratedPasswordLength = 24
	minGeneratedPasswordLength     = 12
	maxGeneratedPasswordLength     = 128
	generatedVaultVersion          = 1
	// ProfileGeneratedVaultFilename is the per-instance generated secret vault
	// stored directly inside a connected Stratacat profile directory.
	ProfileGeneratedVaultFilename = "agent-generated-secrets.json"
)

var (
	generatedVaultMu sync.Mutex

	pwUpper   = "ABCDEFGHJKLMNPQRSTUVWXYZ"
	pwLower   = "abcdefghijkmnopqrstuvwxyz"
	pwDigits  = "23456789"
	pwSymbols = "!@#$%^&*-_=+"
	pwAll     = pwUpper + pwLower + pwDigits + pwSymbols
)

// GeneratedEntry records a locally generated credential stored in the mode 0600
// vault so a bot can fill matching password + confirmation fields and the
// account owner can retrieve it later via `stratacat-agent secret show`.
type GeneratedEntry struct {
	Name      string `json:"name"`
	Brand     string `json:"brand,omitempty"`
	Origin    string `json:"origin"`
	Username  string `json:"username,omitempty"`
	Password  string `json:"password,omitempty"`
	CreatedAt string `json:"created_at"`
	UpdatedAt string `json:"updated_at"`
}

type generatedVaultFile struct {
	Version int                       `json:"version"`
	Entries map[string]GeneratedEntry `json:"entries"`
}

// DefaultGeneratedVaultPath returns STRATACAT_GENERATED_SECRETS_FILE or
// ~/.local/state/stratacat/agent/generated-secrets.json.
func DefaultGeneratedVaultPath() string {
	if explicit := strings.TrimSpace(os.Getenv("STRATACAT_GENERATED_SECRETS_FILE")); explicit != "" {
		return explicit
	}
	if xdg := strings.TrimSpace(os.Getenv("XDG_STATE_HOME")); xdg != "" {
		return filepath.Join(xdg, "stratacat", "agent", "generated-secrets.json")
	}
	if home, err := os.UserHomeDir(); err == nil && home != "" {
		return filepath.Join(home, ".local", "state", "stratacat", "agent", "generated-secrets.json")
	}
	return ""
}

// ResolveGeneratedVaultPath applies the generated vault precedence shared by
// MCP and CLI: explicit vault, STRATACAT_GENERATED_SECRETS_FILE, connected
// instance profile directory, then the offline user state fallback.
func ResolveGeneratedVaultPath(explicitVault, profileDir string, connected bool) (string, error) {
	if explicit := strings.TrimSpace(explicitVault); explicit != "" {
		return explicit, nil
	}
	if explicit := strings.TrimSpace(os.Getenv("STRATACAT_GENERATED_SECRETS_FILE")); explicit != "" {
		return explicit, nil
	}
	if connected {
		profileDir = strings.TrimSpace(profileDir)
		if profileDir == "" {
			return "", &Error{
				Code:    "secret_target_invalid",
				Message: "connected Stratacat instance did not advertise a profile directory; set STRATACAT_GENERATED_SECRETS_FILE or provide an explicit generated secrets vault path",
			}
		}
		if !filepath.IsAbs(profileDir) {
			return "", &Error{
				Code:    "secret_target_invalid",
				Message: fmt.Sprintf("connected Stratacat instance advertised relative profile directory %q; set STRATACAT_GENERATED_SECRETS_FILE or provide an explicit generated secrets vault path", profileDir),
			}
		}
		return filepath.Join(filepath.Clean(profileDir), ProfileGeneratedVaultFilename), nil
	}
	return DefaultGeneratedVaultPath(), nil
}

func (b *Broker) effectiveGeneratedVaultPath() (string, error) {
	if b == nil {
		return ResolveGeneratedVaultPath("", "", false)
	}
	return ResolveGeneratedVaultPath(b.GeneratedVaultPath, b.ProfileDir, b.ConnectedInstance)
}

func (b *Broker) primaryBrand() string {
	if b == nil {
		return ""
	}
	for _, brand := range b.brandContext {
		if trimmed := strings.TrimSpace(brand); trimmed != "" {
			return trimmed
		}
	}
	return ""
}

func generatedVaultKey(brand, origin, name string) string {
	return strings.ToLower(strings.TrimSpace(brand)) + "|" +
		strings.ToLower(strings.TrimSpace(origin)) + "|" +
		strings.TrimSpace(name)
}

func randInt(max int) (int, error) {
	if max <= 0 {
		return 0, errors.New("invalid random bound")
	}
	n, err := rand.Int(rand.Reader, big.NewInt(int64(max)))
	if err != nil {
		return 0, err
	}
	return int(n.Int64()), nil
}

func generateStrongPassword(length int) (string, error) {
	if length <= 0 {
		length = defaultGeneratedPasswordLength
	}
	if length < minGeneratedPasswordLength {
		length = minGeneratedPasswordLength
	}
	if length > maxGeneratedPasswordLength {
		length = maxGeneratedPasswordLength
	}
	buf := make([]byte, 0, length)
	requiredSets := []string{pwUpper, pwUpper, pwLower, pwLower, pwDigits, pwDigits, pwSymbols, pwSymbols}
	for _, charset := range requiredSets {
		idx, err := randInt(len(charset))
		if err != nil {
			return "", err
		}
		buf = append(buf, charset[idx])
	}
	for len(buf) < length {
		idx, err := randInt(len(pwAll))
		if err != nil {
			return "", err
		}
		buf = append(buf, pwAll[idx])
	}
	// Fisher-Yates shuffle with crypto/rand.
	for i := len(buf) - 1; i > 0; i-- {
		j, err := randInt(i + 1)
		if err != nil {
			return "", err
		}
		buf[i], buf[j] = buf[j], buf[i]
	}
	return string(buf), nil
}

func loadGeneratedVault(path string) (*generatedVaultFile, error) {
	if strings.TrimSpace(path) == "" {
		return nil, &Error{Code: "secret_target_invalid", Message: "unable to determine generated secrets vault path"}
	}
	info, err := os.Lstat(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return &generatedVaultFile{Version: generatedVaultVersion, Entries: map[string]GeneratedEntry{}}, nil
		}
		return nil, &Error{Code: "secret_target_invalid", Message: fmt.Sprintf("unable to stat generated secrets vault: %v", err)}
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return nil, &Error{Code: "symlink_rejected", Message: "refusing symlink generated secrets vault"}
	}
	if !info.Mode().IsRegular() {
		return nil, &Error{Code: "secret_target_invalid", Message: "generated secrets vault must be a regular file"}
	}
	if runtime.GOOS != "windows" && info.Mode().Perm()&0o077 != 0 {
		return nil, &Error{
			Code:    "secret_target_invalid",
			Message: fmt.Sprintf("generated secrets vault has insecure permissions %04o (must be 0600)", info.Mode().Perm()),
		}
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, &Error{Code: "secret_target_invalid", Message: fmt.Sprintf("unable to read generated secrets vault: %v", err)}
	}
	if len(strings.TrimSpace(string(data))) == 0 {
		return &generatedVaultFile{Version: generatedVaultVersion, Entries: map[string]GeneratedEntry{}}, nil
	}
	var vault generatedVaultFile
	if err := json.Unmarshal(data, &vault); err != nil {
		return nil, &Error{Code: "secret_target_invalid", Message: "malformed generated secrets vault JSON"}
	}
	if vault.Version == 0 {
		vault.Version = generatedVaultVersion
	}
	if vault.Entries == nil {
		vault.Entries = map[string]GeneratedEntry{}
	}
	return &vault, nil
}

func saveGeneratedVault(path string, vault *generatedVaultFile) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return &Error{Code: "secret_target_invalid", Message: fmt.Sprintf("unable to create generated secrets vault directory: %v", err)}
	}
	if runtime.GOOS != "windows" {
		if info, err := os.Lstat(dir); err == nil {
			if info.Mode()&os.ModeSymlink != 0 {
				return &Error{Code: "symlink_rejected", Message: "refusing symlink generated secrets vault directory"}
			}
		}
	}
	if info, err := os.Lstat(path); err == nil {
		if info.Mode()&os.ModeSymlink != 0 {
			return &Error{Code: "symlink_rejected", Message: "refusing symlink generated secrets vault"}
		}
	}
	payload, err := json.MarshalIndent(vault, "", "  ")
	if err != nil {
		return err
	}
	payload = append(payload, '\n')
	tmp, err := os.CreateTemp(dir, ".generated-secrets-*.tmp")
	if err != nil {
		return &Error{Code: "secret_target_invalid", Message: fmt.Sprintf("unable to write generated secrets vault: %v", err)}
	}
	tmpPath := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpPath)
		}
	}()
	if runtime.GOOS != "windows" {
		if err := tmp.Chmod(0o600); err != nil {
			_ = tmp.Close()
			return err
		}
	}
	if _, err := tmp.Write(payload); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Sync(); err != nil {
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

// GeneratedResult reports non-sensitive metadata from ResolveGenerated.
type GeneratedResult struct {
	Name      string
	Brand     string
	Origin    string
	Created   bool
	VaultPath string
}

// ResolveGenerated generates or reuses a strong password scoped to
// (brand, origin, name) in the mode 0600 local vault. Calling it twice with the
// same name on the same origin (e.g. Password and Confirm password) returns the
// same generated password unless secret.Rotate is true.
func (b *Broker) ResolveGenerated(secret InlineSecret, field, targetOrigin string) (string, GeneratedResult, error) {
	if field != "password" {
		return "", GeneratedResult{}, &Error{
			Code:    "invalid_params",
			Message: "generate secret source only supports field='password'",
		}
	}
	origin := normalizeOrigin(targetOrigin)
	if origin == "" {
		return "", GeneratedResult{}, &Error{
			Code:    "secret_origin_mismatch",
			Message: "generate secret source requires a valid target origin",
		}
	}
	if len(secret.Origins) > 0 && !MatchOrigin(origin, secret.Origins) {
		return "", GeneratedResult{}, &Error{
			Code:    "secret_origin_mismatch",
			Message: "inline secret origins do not permit the target origin",
		}
	}
	name := strings.TrimSpace(secret.Name)
	if name == "" {
		name = "default"
	}
	if len(name) > 128 || strings.ContainsAny(name, "\r\n|") {
		return "", GeneratedResult{}, &Error{
			Code:    "invalid_params",
			Message: "generated secret name must be 1..128 characters without newlines or '|'",
		}
	}
	if secret.Length != 0 && (secret.Length < minGeneratedPasswordLength || secret.Length > maxGeneratedPasswordLength) {
		return "", GeneratedResult{}, &Error{
			Code:    "invalid_params",
			Message: fmt.Sprintf("generated password length must be between %d and %d", minGeneratedPasswordLength, maxGeneratedPasswordLength),
		}
	}

	vaultPath, err := b.effectiveGeneratedVaultPath()
	if err != nil {
		return "", GeneratedResult{}, err
	}
	brand := b.primaryBrand()
	key := generatedVaultKey(brand, origin, name)

	generatedVaultMu.Lock()
	defer generatedVaultMu.Unlock()

	vault, err := loadGeneratedVault(vaultPath)
	if err != nil {
		return "", GeneratedResult{}, err
	}
	nowISO := b.nowTime().UTC().Format(time.RFC3339)
	if existing, ok := vault.Entries[key]; ok && !secret.Rotate && existing.Password != "" {
		if strings.TrimSpace(secret.Username) != "" && existing.Username != strings.TrimSpace(secret.Username) {
			existing.Username = strings.TrimSpace(secret.Username)
			existing.UpdatedAt = nowISO
			vault.Entries[key] = existing
			_ = saveGeneratedVault(vaultPath, vault)
		}
		return existing.Password, GeneratedResult{
			Name:      name,
			Brand:     brand,
			Origin:    origin,
			Created:   false,
			VaultPath: vaultPath,
		}, nil
	}

	pw, err := generateStrongPassword(secret.Length)
	if err != nil {
		return "", GeneratedResult{}, err
	}
	createdAt := nowISO
	username := strings.TrimSpace(secret.Username)
	if prev, ok := vault.Entries[key]; ok {
		if prev.CreatedAt != "" {
			createdAt = prev.CreatedAt
		}
		if username == "" {
			username = prev.Username
		}
	}
	vault.Entries[key] = GeneratedEntry{
		Name:      name,
		Brand:     brand,
		Origin:    origin,
		Username:  username,
		Password:  pw,
		CreatedAt: createdAt,
		UpdatedAt: nowISO,
	}
	if err := saveGeneratedVault(vaultPath, vault); err != nil {
		return "", GeneratedResult{}, err
	}
	return pw, GeneratedResult{
		Name:      name,
		Brand:     brand,
		Origin:    origin,
		Created:   true,
		VaultPath: vaultPath,
	}, nil
}

// ListGenerated returns metadata for generated credentials in vaultPath without
// exposing any password values.
func ListGenerated(vaultPath, brandFilter, originFilter string) ([]GeneratedEntry, error) {
	if strings.TrimSpace(vaultPath) == "" {
		vaultPath = DefaultGeneratedVaultPath()
	}
	generatedVaultMu.Lock()
	defer generatedVaultMu.Unlock()

	vault, err := loadGeneratedVault(vaultPath)
	if err != nil {
		return nil, err
	}
	bf := strings.ToLower(strings.TrimSpace(brandFilter))
	of := strings.ToLower(strings.TrimSpace(normalizeOrigin(originFilter)))
	if of == "" {
		of = strings.ToLower(strings.TrimSpace(originFilter))
	}
	out := make([]GeneratedEntry, 0, len(vault.Entries))
	for _, entry := range vault.Entries {
		if bf != "" && strings.ToLower(entry.Brand) != bf {
			continue
		}
		if of != "" && strings.ToLower(entry.Origin) != of {
			continue
		}
		entry.Password = ""
		out = append(out, entry)
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Origin != out[j].Origin {
			return out[i].Origin < out[j].Origin
		}
		if out[i].Brand != out[j].Brand {
			return out[i].Brand < out[j].Brand
		}
		return out[i].Name < out[j].Name
	})
	return out, nil
}

// GetGenerated looks up a generated credential entry (including password) for
// operator retrieval via CLI.
func GetGenerated(vaultPath, name, brandFilter, originFilter string) (*GeneratedEntry, error) {
	if strings.TrimSpace(vaultPath) == "" {
		vaultPath = DefaultGeneratedVaultPath()
	}
	name = strings.TrimSpace(name)
	if name == "" {
		return nil, &Error{Code: "invalid_params", Message: "secret name is required"}
	}
	generatedVaultMu.Lock()
	defer generatedVaultMu.Unlock()

	vault, err := loadGeneratedVault(vaultPath)
	if err != nil {
		return nil, err
	}
	bf := strings.ToLower(strings.TrimSpace(brandFilter))
	of := strings.ToLower(strings.TrimSpace(normalizeOrigin(originFilter)))
	if of == "" {
		of = strings.ToLower(strings.TrimSpace(originFilter))
	}
	var matches []GeneratedEntry
	for _, entry := range vault.Entries {
		if entry.Name != name {
			continue
		}
		if bf != "" && strings.ToLower(entry.Brand) != bf {
			continue
		}
		if of != "" && strings.ToLower(entry.Origin) != of {
			continue
		}
		matches = append(matches, entry)
	}
	if len(matches) == 0 {
		return nil, &Error{Code: "secret_not_found", Message: fmt.Sprintf("generated secret %q not found", name)}
	}
	if len(matches) > 1 {
		return nil, &Error{
			Code:    "invalid_params",
			Message: fmt.Sprintf("multiple generated secrets named %q; filter with --origin and/or --brand", name),
		}
	}
	e := matches[0]
	return &e, nil
}
