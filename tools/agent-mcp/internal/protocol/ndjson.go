// Package protocol contains the JSON-RPC framing shared by both transports.
package protocol

import (
	"bufio"
	"bytes"
	"encoding/json"
	"fmt"
	"io"
)

const MaxRequestBytes = 1 << 20

const MaxFrame = 32 << 20

func Scanner(r io.Reader) *bufio.Scanner {
	scanner := bufio.NewScanner(r)
	scanner.Buffer(make([]byte, 4096), MaxFrame+1)
	examined := 0
	scanner.Split(func(data []byte, atEOF bool) (int, []byte, error) {
		if n := bytes.IndexByte(data[examined:], '\n'); n >= 0 {
			n += examined
			examined = 0
			return n + 1, data[:n], nil
		}
		if atEOF && len(data) != 0 {
			return 0, nil, io.ErrUnexpectedEOF
		}
		examined = len(data)
		return 0, nil, nil
	})
	return scanner
}

type Error struct {
	Code    int             `json:"code"`
	Message string          `json:"message"`
	Data    json.RawMessage `json:"data,omitempty"`
}

func (e *Error) Error() string {
	return fmt.Sprintf("JSON-RPC error %d: %s", e.Code, e.Message)
}

type structuredErrorData struct {
	AgentCode string `json:"agent_code"`
	Code      string `json:"code"`
	Retryable *bool  `json:"retryable"`
	Hint      string `json:"hint"`
}

func (e *Error) structuredData() (structuredErrorData, bool) {
	var structured structuredErrorData
	if e == nil || len(e.Data) == 0 {
		return structured, false
	}
	var object map[string]json.RawMessage
	if err := json.Unmarshal(e.Data, &object); err != nil || object == nil {
		return structured, false
	}
	if err := json.Unmarshal(e.Data, &structured); err != nil {
		return structured, false
	}
	return structured, true
}

// AgentCode returns the stable machine-readable Stratacat error code carried
// in error.data. Canonical frames use agent_code; code is accepted as a
// compatibility spelling.
func (e *Error) AgentCode() string {
	structured, ok := e.structuredData()
	if !ok {
		return ""
	}
	if structured.AgentCode != "" {
		return structured.AgentCode
	}
	return structured.Code
}

// Retryable reports the explicit retryable bit in error.data. HasRetryable
// distinguishes an explicit false value from an omitted value.
func (e *Error) Retryable() bool {
	structured, ok := e.structuredData()
	return ok && structured.Retryable != nil && *structured.Retryable
}

func (e *Error) HasRetryable() bool {
	structured, ok := e.structuredData()
	return ok && structured.Retryable != nil
}

func (e *Error) Hint() string {
	structured, ok := e.structuredData()
	if !ok {
		return ""
	}
	return structured.Hint
}

// ExtraData returns the structured error's contextual data payload. The
// canonical nested data member is preferred; otherwise metadata members are
// removed and any remaining diagnostic fields are returned as one object.
func (e *Error) ExtraData() json.RawMessage {
	if e == nil || len(e.Data) == 0 {
		return nil
	}
	var object map[string]json.RawMessage
	if err := json.Unmarshal(e.Data, &object); err != nil || object == nil {
		return append(json.RawMessage(nil), e.Data...)
	}
	if nested := object["data"]; len(nested) != 0 {
		return append(json.RawMessage(nil), nested...)
	}
	for _, key := range []string{"agent_code", "code", "retryable", "hint"} {
		delete(object, key)
	}
	if len(object) == 0 {
		return nil
	}
	extra, err := json.Marshal(object)
	if err != nil {
		return nil
	}
	return json.RawMessage(extra)
}

// FormattedError renders the stable agent code followed by the human-readable
// message, for example "[stale_ref] element reference is stale".
func (e *Error) FormattedError() string {
	if code := e.AgentCode(); code != "" {
		return "[" + code + "] " + e.Message
	}
	return e.Error()
}
