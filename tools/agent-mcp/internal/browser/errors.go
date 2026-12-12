package browser

import (
	"encoding/json"
	"errors"

	"brandbrowser-agent/internal/protocol"
)

// StructuredError is the stable error representation shared by MCP
// structuredContent and the CLI's JSON error output.
type StructuredError struct {
	Code      string          `json:"code"`
	Message   string          `json:"message"`
	Retryable bool            `json:"retryable"`
	Hint      string          `json:"hint"`
	Data      json.RawMessage `json:"data"`
}

// DescribeError converts a browser JSON-RPC error or a local transport error
// into the canonical structured representation. Explicit retryable and hint
// metadata on the wire wins over generated catalog defaults.
func DescribeError(err error) StructuredError {
	if err == nil {
		return StructuredError{}
	}
	var rpc *protocol.Error
	if errors.As(err, &rpc) {
		code := rpc.AgentCode()
		if code == "" {
			code = "internal_error"
		}
		meta := LookupErrorMeta(code)
		retryable := meta.Retryable
		if rpc.HasRetryable() {
			retryable = rpc.Retryable()
		}
		hint := rpc.Hint()
		if hint == "" {
			hint = meta.Hint
		}
		return StructuredError{
			Code:      code,
			Message:   rpc.Message,
			Retryable: retryable,
			Hint:      hint,
			Data:      rpc.ExtraData(),
		}
	}
	var coded interface{ AgentCode() string }
	if errors.As(err, &coded) {
		code := coded.AgentCode()
		if code == "" {
			code = "internal_error"
		}
		meta := LookupErrorMeta(code)
		return StructuredError{
			Code:      code,
			Message:   err.Error(),
			Retryable: meta.Retryable,
			Hint:      meta.Hint,
		}
	}
	meta := LookupErrorMeta("internal_error")
	return StructuredError{
		Code:      "internal_error",
		Message:   err.Error(),
		Retryable: meta.Retryable,
		Hint:      meta.Hint,
	}
}
