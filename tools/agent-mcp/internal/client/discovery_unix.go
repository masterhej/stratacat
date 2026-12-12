//go:build unix

package client

import (
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"syscall"
)

func defaultDiscoveryDir() string {
	base := "/tmp"
	if runtime.GOOS == "darwin" {
		base = "/private/tmp"
	}
	return filepath.Join(base, "bb-"+strconv.Itoa(os.Getuid()))
}

func platformDiscoveryDirs() []string {
	var dirs []string
	// 1. Fixed per-uid state location independent of per-bot XDG_RUNTIME_DIR (#19).
	if stateHome := os.Getenv("XDG_STATE_HOME"); filepath.IsAbs(stateHome) {
		dirs = append(dirs, filepath.Join(stateHome, "stratacat", "agent"))
	} else if home, err := os.UserHomeDir(); err == nil && filepath.IsAbs(home) {
		dirs = append(dirs, filepath.Join(home, ".local", "state", "stratacat", "agent"))
	}
	// 2. XDG_RUNTIME_DIR/bb and Linux /run/user/<uid>/bb.
	if runtimeDir := os.Getenv("XDG_RUNTIME_DIR"); filepath.IsAbs(runtimeDir) {
		dirs = append(dirs, filepath.Join(runtimeDir, "bb"))
	}
	if runtime.GOOS == "linux" {
		dirs = append(dirs, filepath.Join("/run/user", strconv.Itoa(os.Getuid()), "bb"))
	}
	// 3. Fallback /tmp/bb-<uid> (or /private/tmp/bb-<uid>).
	if dir := defaultDiscoveryDir(); dir != "" {
		dirs = append(dirs, dir)
	}
	return dirs
}

func openDiscovery(path string) (*os.File, error) {
	fd, err := syscall.Open(path, syscall.O_RDONLY|syscall.O_CLOEXEC|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil, err
	}
	return os.NewFile(uintptr(fd), path), nil
}

func validDiscoveryFile(info os.FileInfo) bool {
	return info.Mode().IsRegular() && ownedWithMode(info, 0600)
}

func checkDiscoveryPID(pid int) error {
	return syscall.Kill(pid, 0)
}

func verifyPrivateDir(path string) error {
	info, err := os.Lstat(path)
	if err != nil {
		return err
	}
	if !info.IsDir() || !ownedWithMode(info, 0700) {
		return fmt.Errorf("discovery directory must be owned by this user with mode 0700: %s", path)
	}
	return nil
}

func verifySocket(path string) error {
	if len(path) > 103 {
		return fmt.Errorf("agent socket path exceeds 103 bytes: %s", path)
	}
	info, err := os.Lstat(path)
	if err != nil {
		return err
	}
	if info.Mode()&os.ModeSocket == 0 || !ownedWithMode(info, 0600) {
		return fmt.Errorf("agent socket must be owned by this user with mode 0600: %s", path)
	}
	return nil
}

func ownedWithMode(info os.FileInfo, mode os.FileMode) bool {
	stat, ok := info.Sys().(*syscall.Stat_t)
	return ok && stat.Uid == uint32(os.Getuid()) &&
		info.Mode()&(os.ModePerm|os.ModeSetuid|os.ModeSetgid|os.ModeSticky) == mode
}
