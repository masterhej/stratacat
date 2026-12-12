package cli

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"strings"
)

type reportedError struct {
	code string
	err  error
}

func (e *reportedError) Error() string {
	if e.err != nil {
		return e.err.Error()
	}
	return e.code
}
func (e *reportedError) Unwrap() error { return e.err }

type stageFileErrorEnvelope struct {
	Code    string `json:"code"`
	Message string `json:"message"`
	Path    string `json:"path"`
}

func classifyStageFileError(rootDir, path string, err error) string {
	msg := strings.ToLower(err.Error())
	if strings.Contains(msg, "exceeds") && strings.Contains(msg, "bytes") {
		return "too_large"
	}
	if strings.Contains(msg, "parent traversal") || strings.Contains(msg, "beneath the upload root") || strings.Contains(msg, "outside the upload root") || strings.Contains(msg, "cross-device") || strings.Contains(msg, "exdev") {
		return "path_outside_root"
	}
	if info, statErr := os.Lstat(rootDir); statErr != nil {
		if errors.Is(statErr, os.ErrNotExist) {
			return "upload_root_missing"
		}
	} else {
		if info.Mode()&os.ModeSymlink != 0 {
			return "symlink_rejected"
		}
		if !info.IsDir() {
			return "upload_root_missing"
		}
	}
	if errors.Is(err, os.ErrNotExist) || strings.Contains(msg, "no such file or directory") {
		return "not_found"
	}
	if strings.Contains(msg, "symlink") || strings.Contains(msg, "too many levels of symbolic links") || strings.Contains(msg, "eloop") || strings.Contains(msg, "reparse point") {
		return "symlink_rejected"
	}
	return "stage_failed"
}

func writeStageFileError(stderr io.Writer, rootDir, path string, err error) error {
	code := classifyStageFileError(rootDir, path, err)
	envelope := stageFileErrorEnvelope{Code: code, Message: err.Error(), Path: path}
	if encodeErr := json.NewEncoder(stderr).Encode(envelope); encodeErr != nil {
		return fmt.Errorf("write stage-file error envelope: %w", encodeErr)
	}
	return &reportedError{code: code, err: err}
}
