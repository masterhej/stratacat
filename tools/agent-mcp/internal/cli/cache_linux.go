//go:build linux

package cli

import (
	"fmt"
	"os"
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
	fd, err := syscall.Open(dir, syscall.O_DIRECTORY|syscall.O_NOFOLLOW|syscall.O_CLOEXEC|syscall.O_RDONLY, 0)
	if err != nil {
		return nil, err
	}
	f := os.NewFile(uintptr(fd), dir)
	if err := checkMode(f, 0700, syscall.S_IFDIR); err != nil {
		f.Close()
		return nil, err
	}
	return f, nil
}

func openCacheFile(parent *os.File, filename string) (*os.File, error) {
	fd, err := syscall.Openat(int(parent.Fd()), filename, syscall.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_CLOEXEC|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil, err
	}
	f := os.NewFile(uintptr(fd), filename)
	if err := checkMode(f, 0600, syscall.S_IFREG); err != nil {
		f.Close()
		return nil, err
	}
	return f, nil
}

func checkMode(f *os.File, mode, kind uint32) error {
	var stat syscall.Stat_t
	if err := syscall.Fstat(int(f.Fd()), &stat); err != nil {
		return err
	}
	if stat.Uid != uint32(os.Getuid()) || uint32(stat.Mode)&(syscall.S_IFMT|07777) != kind|mode {
		return fmt.Errorf("%s must be owned by this user with mode %04o", f.Name(), mode)
	}
	return nil
}
