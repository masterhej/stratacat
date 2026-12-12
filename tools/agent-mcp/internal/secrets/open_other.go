//go:build windows

package secrets

import (
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
)

func readPrivateFileNoFollow(path, label string) ([]byte, error) {
	linfo, err := os.Lstat(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, &Error{Code: "secret_not_found", Message: fmt.Sprintf("%s not found: %s", label, path)}
		}
		return nil, &Error{Code: "secret_not_found", Message: fmt.Sprintf("unable to stat %s: %v", label, err)}
	}
	if linfo.Mode()&os.ModeSymlink != 0 {
		return nil, &Error{Code: "symlink_rejected", Message: fmt.Sprintf("refusing symlink %s: %s", label, path)}
	}
	if !linfo.Mode().IsRegular() {
		return nil, &Error{Code: "secret_target_invalid", Message: fmt.Sprintf("%s must be a regular file: %s", label, path)}
	}
	f, err := os.Open(path)
	if err != nil {
		return nil, &Error{Code: "secret_not_found", Message: fmt.Sprintf("unable to open %s: %v", label, err)}
	}
	defer f.Close()
	finfo, err := f.Stat()
	if err != nil {
		return nil, &Error{Code: "secret_not_found", Message: fmt.Sprintf("unable to stat %s: %v", label, err)}
	}
	if !os.SameFile(linfo, finfo) {
		return nil, &Error{Code: "symlink_rejected", Message: fmt.Sprintf("%s changed during open: %s", label, path)}
	}
	if !finfo.Mode().IsRegular() {
		return nil, &Error{Code: "secret_target_invalid", Message: fmt.Sprintf("%s must be a regular file: %s", label, path)}
	}
	if finfo.Size() > maxSecretFileBytes {
		return nil, &Error{Code: "too_large", Message: fmt.Sprintf("%s exceeds %d byte limit", label, maxSecretFileBytes)}
	}
	data, err := io.ReadAll(io.LimitReader(f, maxSecretFileBytes+1))
	if err != nil {
		return nil, &Error{Code: "secret_not_found", Message: fmt.Sprintf("read %s: %v", label, err)}
	}
	if len(data) > maxSecretFileBytes {
		return nil, &Error{Code: "too_large", Message: fmt.Sprintf("%s exceeds %d byte limit", label, maxSecretFileBytes)}
	}
	return data, nil
}

func readConfinedPrivateFile(rootDir, relPath, label string) ([]byte, error) {
	parts := strings.Split(filepath.ToSlash(relPath), "/")
	if len(parts) == 0 {
		return nil, &Error{Code: "secret_source_denied", Message: fmt.Sprintf("%s path is invalid", label)}
	}
	cur := rootDir
	for i, part := range parts {
		if part == "" || part == "." || part == ".." {
			return nil, &Error{Code: "secret_source_denied", Message: fmt.Sprintf("%s path escapes confined directory", label)}
		}
		cur = filepath.Join(cur, part)
		if i < len(parts)-1 {
			info, err := os.Lstat(cur)
			if err != nil {
				if errors.Is(err, os.ErrNotExist) {
					return nil, &Error{Code: "secret_not_found", Message: fmt.Sprintf("%s not found: %s", label, cur)}
				}
				return nil, &Error{Code: "secret_not_found", Message: fmt.Sprintf("unable to stat %s: %v", label, err)}
			}
			if info.Mode()&os.ModeSymlink != 0 {
				return nil, &Error{Code: "symlink_rejected", Message: fmt.Sprintf("refusing symlink directory component in %s: %s", label, cur)}
			}
		}
	}
	return readPrivateFileNoFollow(cur, label)
}
