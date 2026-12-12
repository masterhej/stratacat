package cli

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"

	"brandbrowser-agent/internal/browser"
	"brandbrowser-agent/internal/client"
)

type cachedSession struct {
	browser.SessionHandle
	Socket  string `json:"socket_path"`
	Brand   string `json:"brand,omitempty"`
	SavedAt int64  `json:"saved_at,omitempty"`
}

func (c cachedSession) brandLabel() string {
	if c.Brand != "" {
		return c.Brand
	}
	if c.BrandName != "" {
		return c.BrandName
	}
	if c.BrandUUID != "" {
		return c.BrandUUID
	}
	return "default"
}

func sanitizeCacheSegment(raw string) string {
	var b strings.Builder
	for _, r := range strings.ToLower(strings.TrimSpace(raw)) {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') || r == '-' || r == '_' {
			b.WriteRune(r)
		} else if b.Len() > 0 {
			b.WriteByte('-')
		}
	}
	s := strings.Trim(b.String(), "-_")
	if s == "" {
		return "default"
	}
	if len(s) > 48 {
		sum := sha256.Sum256([]byte(raw))
		return s[:32] + "-" + hex.EncodeToString(sum[:6])
	}
	return s
}

// resolveCacheKey isolates concurrent shells/bots sharing HOME (#7).
// Precedence is intentionally fixed and auditable: explicit --cache-key,
// STRATACAT_AGENT_PROFILE, XDG_RUNTIME_DIR, DISPLAY, then the parent shell PID.
func resolveCacheKey(explicit string) string {
	if explicit = strings.TrimSpace(explicit); explicit != "" {
		return sanitizeCacheSegment(explicit)
	}
	if prof := strings.TrimSpace(os.Getenv("STRATACAT_AGENT_PROFILE")); prof != "" {
		return sanitizeCacheSegment(prof)
	}
	if runtimeDir := strings.TrimSpace(os.Getenv("XDG_RUNTIME_DIR")); runtimeDir != "" {
		return sanitizeCacheSegment(runtimeDir)
	}
	if display := strings.TrimSpace(os.Getenv("DISPLAY")); display != "" {
		return sanitizeCacheSegment(display)
	}
	return "ppid-" + strconv.Itoa(os.Getppid())
}

func sessionDirectoryForKey(cacheKey string) (string, error) {
	base, err := os.UserCacheDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(base, "stratacat-agent", "sessions", resolveCacheKey(cacheKey)), nil
}

func brandCacheFilename(brand string) string {
	trimmed := strings.ToLower(strings.TrimSpace(brand))
	slug := sanitizeCacheSegment(trimmed)
	if trimmed != "" && slug != trimmed {
		sum := sha256.Sum256([]byte(trimmed))
		return slug + "-" + hex.EncodeToString(sum[:4]) + ".json"
	}
	return slug + ".json"
}

func (o *options) useCachedSession(stderr io.Writer) error {
	dir, err := sessionDirectoryForKey(o.cacheKey)
	if err != nil {
		return nil // The CLI can use explicit handles when no cache directory exists.
	}
	entries, err := listSessionsInDir(dir)
	if errors.Is(err, os.ErrNotExist) || len(entries) == 0 {
		return nil
	}
	if err != nil {
		return fmt.Errorf("read CLI session cache: %w", err)
	}

	// Pick matching entry by --brand or explicit --session or sole entry.
	var cached *cachedSession
	if o.brand != "" {
		want := strings.ToLower(strings.TrimSpace(o.brand))
		wantFile := brandCacheFilename(o.brand)
		for i := range entries {
			e := &entries[i]
			if strings.ToLower(e.brandLabel()) == want ||
				strings.ToLower(e.BrandName) == want ||
				strings.ToLower(e.BrandUUID) == want ||
				brandCacheFilename(e.brandLabel()) == wantFile {
				cached = e
				break
			}
		}
		if cached == nil {
			return nil
		}
	} else if o.session.ID != "" {
		for i := range entries {
			if entries[i].ID == o.session.ID {
				cached = &entries[i]
				break
			}
		}
		if cached == nil {
			if o.envSession && !o.compact && stderr != nil {
				fmt.Fprintf(stderr, "warning: STRATACAT_SESSION=%q disagrees with cached session(s) in %s (use --no-cache or unset STRATACAT_SESSION)\n",
					o.session.ID, dir)
			}
			return nil
		}
	} else if len(entries) == 1 {
		cached = &entries[0]
	} else {
		var labels []string
		for _, e := range entries {
			labels = append(labels, fmt.Sprintf("%s (%s)", e.brandLabel(), e.ID))
		}
		return withErrorCode("invalid_params", fmt.Errorf("multiple cached sessions exist (%s); select one with --brand or --session",
			strings.Join(labels, ", ")))
	}

	if o.session.ID != "" && o.session.ID != cached.ID {
		if o.envSession && !o.compact && stderr != nil {
			fmt.Fprintf(stderr, "warning: STRATACAT_SESSION=%q disagrees with cached session %q for brand %q (using env var)\n",
				o.session.ID, cached.ID, cached.brandLabel())
		}
		return nil
	}
	if o.target != (client.Target{}) || client.AgentSocketEnv() != "" {
		target, err := o.target.Resolve()
		if err != nil {
			return err
		}
		if target.Address() != cached.Socket {
			return nil
		}
	}
	o.target.Socket = cached.Socket
	o.session.ID = cached.ID
	if o.session.Token == "" {
		o.session.Token = cached.Token
	}
	return nil
}

// The lock covers both replacement and the compare-and-remove on session stop.
func updateSession(cacheKey string, create bool, update func(string) error) error {
	dir, err := sessionDirectoryForKey(cacheKey)
	if err != nil {
		return err
	}
	if create {
		if err := os.MkdirAll(dir, 0700); err != nil {
			return err
		}
	}
	lock, err := lockCacheDir(dir)
	if errors.Is(err, os.ErrNotExist) && !create {
		return nil
	}
	if err != nil {
		return err
	}
	defer lock.Close()
	return update(dir)
}

func readSessionFile(dir, filename string) (cachedSession, error) {
	var cached cachedSession
	parent, err := openCacheDir(dir)
	if err != nil {
		return cached, err
	}
	defer parent.Close()

	f, err := openCacheFile(parent, filename)
	if err != nil {
		return cached, err
	}
	defer f.Close()
	const maxSize = 64 << 10
	data, err := io.ReadAll(io.LimitReader(f, maxSize+1))
	if err != nil {
		return cached, err
	}
	if len(data) > maxSize {
		return cachedSession{}, fmt.Errorf("cached session file exceeds %d bytes", maxSize)
	}
	if err := json.Unmarshal(data, &cached); err != nil {
		return cachedSession{}, fmt.Errorf("parse cached session JSON: %w", err)
	}
	if cached.ID == "" || cached.Token == "" ||
		(!filepath.IsAbs(cached.Socket) && !client.IsLoopbackEndpoint(cached.Socket)) {
		return cachedSession{}, errors.New("invalid cached session handle")
	}
	return cached, nil
}

func listSessionsInDir(dir string) ([]cachedSession, error) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return nil, err
	}
	var out []cachedSession
	for _, entry := range entries {
		name := entry.Name()
		if entry.IsDir() || !strings.HasSuffix(name, ".json") || strings.HasPrefix(name, ".") {
			continue
		}
		cached, err := readSessionFile(dir, name)
		if err != nil {
			continue
		}
		out = append(out, cached)
	}
	sort.Slice(out, func(i, j int) bool {
		return out[i].brandLabel() < out[j].brandLabel()
	})
	return out, nil
}

func listCachedSessions(cacheKey string) ([]cachedSession, string, error) {
	dir, err := sessionDirectoryForKey(cacheKey)
	if err != nil {
		return nil, "", err
	}
	sessions, err := listSessionsInDir(dir)
	if errors.Is(err, os.ErrNotExist) {
		return []cachedSession{}, dir, nil
	}
	return sessions, dir, err
}

func saveSession(cacheKey string, cached cachedSession) error {
	if cached.SavedAt == 0 {
		cached.SavedAt = time.Now().UnixMilli()
	}
	filename := brandCacheFilename(cached.brandLabel())
	return updateSession(cacheKey, true, func(dir string) error {
		f, err := os.CreateTemp(dir, ".session-*")
		if err != nil {
			return err
		}
		defer os.Remove(f.Name())
		encodeErr := json.NewEncoder(f).Encode(cached)
		if err := errors.Join(encodeErr, f.Close()); err != nil {
			return err
		}
		return os.Rename(f.Name(), filepath.Join(dir, filename))
	})
}

func clearSession(cacheKey, id, socket string) error {
	return updateSession(cacheKey, false, func(dir string) error {
		entries, err := os.ReadDir(dir)
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		if err != nil {
			return err
		}
		for _, entry := range entries {
			name := entry.Name()
			if entry.IsDir() || !strings.HasSuffix(name, ".json") || strings.HasPrefix(name, ".") {
				continue
			}
			cached, err := readSessionFile(dir, name)
			if err != nil {
				continue
			}
			if cached.ID == id && (socket == "" || cached.Socket == socket) {
				if err := os.Remove(filepath.Join(dir, name)); err != nil && !errors.Is(err, os.ErrNotExist) {
					return err
				}
			}
		}
		return nil
	})
}

func forgetCachedSessions(cacheKey, brand string, all bool) (int, error) {
	removed := 0
	err := updateSession(cacheKey, false, func(dir string) error {
		entries, err := os.ReadDir(dir)
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		if err != nil {
			return err
		}
		wantFile := brandCacheFilename(brand)
		wantLower := strings.ToLower(strings.TrimSpace(brand))
		for _, entry := range entries {
			name := entry.Name()
			if entry.IsDir() || !strings.HasSuffix(name, ".json") || strings.HasPrefix(name, ".") {
				continue
			}
			match := all
			if !match && brand != "" {
				if name == wantFile {
					match = true
				} else if cached, err := readSessionFile(dir, name); err == nil {
					match = strings.ToLower(cached.brandLabel()) == wantLower ||
						strings.ToLower(cached.BrandName) == wantLower ||
						strings.ToLower(cached.BrandUUID) == wantLower
				}
			}
			if match {
				if err := os.Remove(filepath.Join(dir, name)); err == nil {
					removed++
				}
			}
		}
		return nil
	})
	return removed, err
}
