//go:build unix && !linux

package cli

import (
	"fmt"
	"os"
	"path/filepath"
	"syscall"
)

func lockCacheDir(dir string) (*os.File, error) {
	f, err := openCacheDir(dir)
	if err != nil {
		return nil, err
	}
	for {
		err = syscall.Flock(int(f.Fd()), syscall.LOCK_EX)
		if err != syscall.EINTR {
			break
		}
	}
	if err != nil {
		f.Close()
		return nil, err
	}
	return f, nil
}

func openCacheDir(dir string) (*os.File, error) {
	return openCachePath(dir, syscall.O_DIRECTORY, syscall.S_IFDIR, 0700)
}

func openCacheFile(parent *os.File, filename string) (*os.File, error) {
	path := filepath.Join(parent.Name(), filename)
	f, err := openCachePath(path, syscall.O_NONBLOCK, syscall.S_IFREG, 0600)
	if err != nil {
		return nil, err
	}
	// The file was opened by path. Verify the directory still matches the
	// verified descriptor before using the file.
	dir, err := os.Lstat(parent.Name())
	if err == nil {
		var opened os.FileInfo
		opened, err = parent.Stat()
		if err == nil && !os.SameFile(dir, opened) {
			err = fmt.Errorf("cache directory changed while opening %s", path)
		}
	}
	if err != nil {
		f.Close()
		return nil, err
	}
	return f, nil
}

func openCachePath(path string, flags int, kind, mode uint32) (*os.File, error) {
	fd, err := syscall.Open(path, flags|syscall.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_CLOEXEC, 0)
	if err != nil {
		return nil, err
	}
	f := os.NewFile(uintptr(fd), path)
	var stat syscall.Stat_t
	err = syscall.Fstat(fd, &stat)
	if err == nil && (stat.Uid != uint32(os.Getuid()) || uint32(stat.Mode)&(syscall.S_IFMT|07777) != kind|mode) {
		err = fmt.Errorf("%s must be owned by this user with mode %04o", path, mode)
	}
	if err != nil {
		f.Close()
		return nil, err
	}
	return f, nil
}
