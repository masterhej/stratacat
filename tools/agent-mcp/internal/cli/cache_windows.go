//go:build windows

package cli

import (
	"fmt"
	"os"
	"path/filepath"
	"syscall"
	"unsafe"
)

var lockFileEx = syscall.NewLazyDLL("kernel32.dll").NewProc("LockFileEx")

func lockCacheDir(dir string) (*os.File, error) {
	parent, err := openCacheDir(dir)
	if err != nil {
		return nil, err
	}
	defer parent.Close()

	path := filepath.Join(dir, "session.lock")
	name, err := syscall.UTF16PtrFromString(path)
	if err != nil {
		return nil, err
	}
	handle, err := syscall.CreateFile(name, syscall.GENERIC_READ|syscall.GENERIC_WRITE,
		syscall.FILE_SHARE_READ|syscall.FILE_SHARE_WRITE, nil, syscall.OPEN_ALWAYS,
		syscall.FILE_FLAG_OPEN_REPARSE_POINT, 0)
	if err != nil {
		return nil, err
	}
	f := os.NewFile(uintptr(handle), path)
	info, err := f.Stat()
	if err == nil && !validCachePath(info, 0) {
		err = fmt.Errorf("invalid cache lock file: %s", path)
	}
	if err != nil {
		f.Close()
		return nil, err
	}
	// Closing the handle releases the lock, including when the process exits.
	const lockfileExclusiveLock = 2
	var overlapped syscall.Overlapped
	if ok, _, err := lockFileEx.Call(f.Fd(), lockfileExclusiveLock, 0, 1, 0, uintptr(unsafe.Pointer(&overlapped))); ok == 0 {
		f.Close()
		return nil, err
	}
	return f, nil
}

func openCacheDir(dir string) (*os.File, error) {
	return openCachePath(dir, os.ModeDir)
}

func openCacheFile(parent *os.File, filename string) (*os.File, error) {
	return openCachePath(filepath.Join(parent.Name(), filename), 0)
}

func openCachePath(path string, kind os.FileMode) (*os.File, error) {
	before, err := os.Lstat(path)
	if err != nil {
		return nil, err
	}
	if !validCachePath(before, kind) {
		return nil, fmt.Errorf("invalid cache path type or reparse point: %s", path)
	}
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	after, err := f.Stat()
	if err == nil && (!validCachePath(after, kind) || !os.SameFile(before, after)) {
		err = fmt.Errorf("cache path changed while opening: %s", path)
	}
	if err != nil {
		f.Close()
		return nil, err
	}
	return f, nil
}

func validCachePath(info os.FileInfo, kind os.FileMode) bool {
	stat, ok := info.Sys().(*syscall.Win32FileAttributeData)
	return ok && stat.FileAttributes&syscall.FILE_ATTRIBUTE_REPARSE_POINT == 0 && info.Mode().Type() == kind
}
