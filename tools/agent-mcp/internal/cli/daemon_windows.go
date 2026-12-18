//go:build windows

package cli

import (
	"os/exec"
	"time"
)

func configureDaemonProcessGroup(cmd *exec.Cmd) {
	// Windows does not support Unix process groups via Setpgid.
}

func stopDaemonChild(cmd *exec.Cmd, waitDone <-chan error, grace time.Duration) error {
	if cmd == nil || cmd.Process == nil {
		return nil
	}
	_ = cmd.Process.Kill()
	if grace <= 0 {
		grace = 15 * time.Second
	}
	timer := time.NewTimer(grace)
	defer timer.Stop()
	select {
	case err := <-waitDone:
		return err
	case <-timer.C:
		return nil
	}
}
