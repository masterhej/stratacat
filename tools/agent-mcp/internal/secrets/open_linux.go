//go:build linux

package secrets

import (
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"syscall"
)

// readPrivateFileNoFollow opens path with O_NOFOLLOW and verifies permissions on the
// open file descriptor via f.Stat() before reading, eliminating symlink/mode TOCTOU races (#12).
func readPrivateFileNoFollow(path, label string) ([]byte, error) {
	f, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_CLOEXEC, 0)
	if err != nil {
		return nil, mapOpenSecretError(err, path, label)
	}
	defer f.Close()
	return readVerifiedPrivateFile(f, path, label)
}

// readConfinedPrivateFile traverses relPath beneath rootDir using dirfd-anchored
// openat(O_NOFOLLOW|O_DIRECTORY|O_CLOEXEC) for every intermediate component and
// openat(O_NOFOLLOW|O_CLOEXEC) for the final file, eliminating intermediate-directory
// symlink TOCTOU escapes.
func readConfinedPrivateFile(rootDir, relPath, label string) ([]byte, error) {
	parts := strings.Split(filepath.ToSlash(relPath), "/")
	if len(parts) == 0 {
		return nil, &Error{Code: "secret_source_denied", Message: fmt.Sprintf("%s path is invalid", label)}
	}
	for _, part := range parts {
		if part == "" || part == "." || part == ".." {
			return nil, &Error{Code: "secret_source_denied", Message: fmt.Sprintf("%s path escapes confined directory", label)}
		}
	}

	dirFD, err := syscall.Open(rootDir, syscall.O_RDONLY|syscall.O_DIRECTORY|syscall.O_CLOEXEC, 0)
	if err != nil {
		return nil, &Error{Code: "secret_not_found", Message: fmt.Sprintf("unable to open %s root directory: %v", label, err)}
	}
	defer func() {
		if dirFD >= 0 {
			_ = syscall.Close(dirFD)
		}
	}()

	fullPath := filepath.Join(rootDir, filepath.FromSlash(relPath))
	curPath := rootDir
	for _, comp := range parts[:len(parts)-1] {
		curPath = filepath.Join(curPath, comp)
		nextFD, openErr := syscall.Openat(dirFD, comp, syscall.O_RDONLY|syscall.O_DIRECTORY|syscall.O_NOFOLLOW|syscall.O_CLOEXEC, 0)
		if openErr != nil {
			if errors.Is(openErr, syscall.ELOOP) {
				return nil, &Error{Code: "symlink_rejected", Message: fmt.Sprintf("refusing symlink directory component in %s: %s", label, fullPath)}
			}
			// On Linux, openat(O_DIRECTORY|O_NOFOLLOW) on a symlink returns ENOTDIR.
			if errors.Is(openErr, syscall.ENOTDIR) {
				if info, statErr := os.Lstat(curPath); statErr == nil && info.Mode()&os.ModeSymlink != 0 {
					return nil, &Error{Code: "symlink_rejected", Message: fmt.Sprintf("refusing symlink directory component in %s: %s", label, fullPath)}
				}
			}
			if errors.Is(openErr, syscall.ENOENT) {
				return nil, &Error{Code: "secret_not_found", Message: fmt.Sprintf("%s not found: %s", label, fullPath)}
			}
			return nil, &Error{Code: "secret_target_invalid", Message: fmt.Sprintf("unable to traverse %s: %v", label, openErr)}
		}
		_ = syscall.Close(dirFD)
		dirFD = nextFD
	}

	leaf := parts[len(parts)-1]
	fd, err := syscall.Openat(dirFD, leaf, syscall.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_CLOEXEC, 0)
	if err != nil {
		return nil, mapOpenSecretError(err, fullPath, label)
	}
	f := os.NewFile(uintptr(fd), fullPath)
	defer f.Close()
	return readVerifiedPrivateFile(f, fullPath, label)
}

func mapOpenSecretError(err error, path, label string) error {
	if errors.Is(err, syscall.ELOOP) {
		return &Error{Code: "symlink_rejected", Message: fmt.Sprintf("refusing symlink %s: %s", label, path)}
	}
	if errors.Is(err, os.ErrNotExist) || errors.Is(err, syscall.ENOENT) {
		return &Error{Code: "secret_not_found", Message: fmt.Sprintf("%s not found: %s", label, path)}
	}
	return &Error{Code: "secret_not_found", Message: fmt.Sprintf("unable to open %s: %v", label, err)}
}

func readVerifiedPrivateFile(f *os.File, path, label string) ([]byte, error) {
	info, err := f.Stat()
	if err != nil {
		return nil, &Error{Code: "secret_not_found", Message: fmt.Sprintf("unable to stat %s: %v", label, err)}
	}
	if !info.Mode().IsRegular() {
		return nil, &Error{Code: "secret_target_invalid", Message: fmt.Sprintf("%s must be a regular file: %s", label, path)}
	}
	if info.Mode().Perm()&0o077 != 0 {
		return nil, &Error{
			Code:    "secret_target_invalid",
			Message: fmt.Sprintf("%s %s has insecure permissions %04o (must be 0600)", label, path, info.Mode().Perm()),
		}
	}
	if info.Size() > maxSecretFileBytes {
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
