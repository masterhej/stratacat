//go:build windows

package secrets

import (
	"fmt"
	"os"
)

func readPrivateFileNoFollow(path, label string) ([]byte, error) {
	if err := checkPrivateRegularFile(path, label); err != nil {
		return nil, err
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, &Error{Code: "secret_not_found", Message: fmt.Sprintf("read %s: %v", label, err)}
	}
	return data, nil
}
