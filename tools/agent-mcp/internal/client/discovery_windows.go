//go:build windows

package client

import (
	"fmt"
	"os"
	"path/filepath"
	"syscall"
)

func defaultDiscoveryDir() string {
	base, err := os.UserCacheDir()
	if err != nil || !filepath.IsAbs(base) {
		return ""
	}
	return filepath.Join(base, "bb")
}

func platformDiscoveryDirs() []string {
	if dir := defaultDiscoveryDir(); dir != "" {
		return []string{dir}
	}
	return nil
}

func openDiscovery(path string) (*os.File, error) {
	// Open the leaf itself if it is a reparse point so Stat can reject it.
	name, err := syscall.UTF16PtrFromString(path)
	if err != nil {
		return nil, err
	}
	handle, err := syscall.CreateFile(name, syscall.GENERIC_READ,
		syscall.FILE_SHARE_READ|syscall.FILE_SHARE_WRITE|syscall.FILE_SHARE_DELETE, nil,
		syscall.OPEN_EXISTING, syscall.FILE_FLAG_OPEN_REPARSE_POINT, 0)
	if err != nil {
		return nil, err
	}
	return os.NewFile(uintptr(handle), path), nil
}

func validDiscoveryFile(info os.FileInfo) bool {
	return info.Mode().IsRegular() && !isReparsePoint(info)
}

func checkDiscoveryPID(pid int) error {
	if uint64(pid) > uint64(^uint32(0)) {
		return fmt.Errorf("invalid Windows process ID: %d", pid)
	}
	process, err := syscall.OpenProcess(syscall.SYNCHRONIZE, false, uint32(pid))
	if err != nil {
		return err
	}
	defer syscall.CloseHandle(process)
	status, err := syscall.WaitForSingleObject(process, 0)
	if err != nil {
		return err
	}
	if status != syscall.WAIT_TIMEOUT {
		return fmt.Errorf("process %d has exited", pid)
	}
	return nil
}

func verifyPrivateDir(path string) error {
	info, err := os.Lstat(path)
	if err != nil {
		return err
	}
	if !info.IsDir() || isReparsePoint(info) {
		return fmt.Errorf("discovery path must be a directory without a reparse point: %s", path)
	}
	return nil
}

func verifySocket(path string) error {
	info, err := os.Lstat(path)
	if err != nil {
		return err
	}
	// Go reports AF_UNIX reparse points as sockets and symlinks as links.
	if info.Mode().Type() != os.ModeSocket {
		return fmt.Errorf("agent socket must be a Unix socket: %s", path)
	}
	return nil
}

func isReparsePoint(info os.FileInfo) bool {
	stat, ok := info.Sys().(*syscall.Win32FileAttributeData)
	return !ok || stat.FileAttributes&syscall.FILE_ATTRIBUTE_REPARSE_POINT != 0
}
