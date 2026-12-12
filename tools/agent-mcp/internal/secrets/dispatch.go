package secrets

import (
	"context"
	"encoding/json"
	"strings"
)

// RPCCaller invokes a JSON-RPC method against the Stratacat browser socket.
type RPCCaller func(ctx context.Context, method string, params map[string]json.RawMessage) (json.RawMessage, error)

// SecretRecorder registers a resolved secret value with the caller's output/error scrubber.
type SecretRecorder func(secret string)

func cloneParams(src map[string]json.RawMessage, keys ...string) map[string]json.RawMessage {
	dst := make(map[string]json.RawMessage, len(keys)+2)
	for _, k := range keys {
		if raw, ok := src[k]; ok && len(raw) > 0 && string(raw) != "null" {
			dst[k] = raw
		}
	}
	return dst
}

func jsonString(raw json.RawMessage) string {
	if len(raw) == 0 {
		return ""
	}
	var s string
	_ = json.Unmarshal(raw, &s)
	return s
}

func jsonBool(raw json.RawMessage) bool {
	if len(raw) == 0 {
		return false
	}
	var b bool
	_ = json.Unmarshal(raw, &b)
	return b
}

func marshalParam(v any) json.RawMessage {
	b, _ := json.Marshal(v)
	return b
}

// ExecuteFillSecret runs the atomic two-phase fill_secret flow (#12, #50):
//  1. Reject any caller-supplied secret_value, target_nonce, or expected_origin.
//  2. Call input.inspect_secret_target to obtain the current origin and a one-shot target_nonce.
//  3. Verify allowed_origins & resolve the secret locally via Broker (NEVER from arbitrary commands).
//  4. Register the resolved secret with the scrubber immediately.
//  5. Call input.fill_secret with target_nonce, expected_origin, and secret_value.
func ExecuteFillSecret(
	ctx context.Context,
	broker *Broker,
	call RPCCaller,
	record SecretRecorder,
	args map[string]json.RawMessage,
) (json.RawMessage, error) {
	if broker == nil {
		broker = DefaultBroker()
	}
	for _, forbidden := range []string{"secret_value", "target_nonce", "expected_origin"} {
		if raw, ok := args[forbidden]; ok && len(raw) > 0 && string(raw) != "null" && string(raw) != `""` {
			return nil, &Error{
				Code:    "secret_target_invalid",
				Message: forbidden + " is managed internally by the Stratacat secret broker and must not be passed by callers",
			}
		}
	}
	tabID := strings.TrimSpace(jsonString(args["tab_id"]))
	ref := strings.TrimSpace(jsonString(args["ref"]))
	secretRef := strings.TrimSpace(jsonString(args["secret_ref"]))
	field := normalizeField(jsonString(args["field"]))
	submit := jsonBool(args["submit"])

	if tabID == "" || ref == "" {
		return nil, &Error{Code: "invalid_params", Message: "fill_secret requires tab_id and ref"}
	}
	if secretRef == "" {
		return nil, &Error{Code: "secret_not_found", Message: "fill_secret requires secret_ref"}
	}
	if field == "" {
		return nil, &Error{Code: "invalid_params", Message: "fill_secret field must be password, username, or totp"}
	}

	// Phase 1: inspect target element and mint single-use 128-bit target_nonce.
	inspectParams := cloneParams(args, "session_id", "session_token", "tab_id", "ref")
	inspectRaw, err := call(ctx, "input.inspect_secret_target", inspectParams)
	if err != nil {
		return nil, err
	}
	var inspected struct {
		Origin      string `json:"origin"`
		InputType   string `json:"input_type"`
		IsSensitive bool   `json:"is_sensitive"`
		TargetNonce string `json:"target_nonce"`
	}
	if err := json.Unmarshal(inspectRaw, &inspected); err != nil || inspected.Origin == "" || inspected.TargetNonce == "" {
		return nil, &Error{Code: "secret_target_invalid", Message: "browser did not return a valid secret target inspection"}
	}
	if field == "password" && !inspected.IsSensitive && inspected.InputType != "password" {
		return nil, &Error{
			Code:    "secret_target_invalid",
			Message: "password secrets can only be injected into password or sensitive credential inputs",
		}
	}

	// Verify allowed_origins BEFORE resolving secret value (#12).
	secretVal, err := broker.Resolve(ctx, secretRef, field, inspected.Origin)
	if err != nil {
		return nil, err
	}
	if record != nil && secretVal != "" {
		record(secretVal)
	}

	// Phase 2: inject secret atomically using the one-shot target_nonce + expected_origin.
	fillParams := cloneParams(args, "session_id", "session_token", "tab_id", "ref")
	fillParams["secret_ref"] = marshalParam(secretRef)
	fillParams["field"] = marshalParam(field)
	fillParams["submit"] = marshalParam(submit)
	fillParams["target_nonce"] = marshalParam(inspected.TargetNonce)
	fillParams["expected_origin"] = marshalParam(inspected.Origin)
	fillParams["secret_value"] = marshalParam(secretVal)

	return call(ctx, "input.fill_secret", fillParams)
}

// ExecuteFillHTTPAuth intercepts input.fill_http_auth when secret_ref is provided,
// verifies the pending HTTP auth prompt origin against allowed_origins, resolves
// username & password locally, records both for scrubbing, and forwards them atomically.
func ExecuteFillHTTPAuth(
	ctx context.Context,
	broker *Broker,
	call RPCCaller,
	record SecretRecorder,
	args map[string]json.RawMessage,
) (json.RawMessage, error) {
	secretRef := strings.TrimSpace(jsonString(args["secret_ref"]))
	cancel := jsonBool(args["cancel"])
	if cancel || secretRef == "" {
		return call(ctx, "input.fill_http_auth", args)
	}
	if broker == nil {
		broker = DefaultBroker()
	}
	for _, forbidden := range []string{"username", "password", "expected_origin"} {
		if raw, ok := args[forbidden]; ok && len(raw) > 0 && string(raw) != "null" && string(raw) != `""` {
			return nil, &Error{
				Code:    "secret_target_invalid",
				Message: forbidden + " must not be supplied alongside secret_ref",
			}
		}
	}
	tabID := strings.TrimSpace(jsonString(args["tab_id"]))
	if tabID == "" {
		return nil, &Error{Code: "invalid_params", Message: "fill_http_auth requires tab_id"}
	}

	// Phase 1: inspect session.status to read the pending HTTP auth prompt's origin.
	statusParams := cloneParams(args, "session_id", "session_token")
	statusRaw, err := call(ctx, "session.status", statusParams)
	if err != nil {
		return nil, err
	}
	var status struct {
		BlockedPrompts []struct {
			Type   string `json:"type"`
			TabID  string `json:"tab_id"`
			Origin string `json:"origin"`
		} `json:"blocked_prompts"`
	}
	if err := json.Unmarshal(statusRaw, &status); err != nil {
		return nil, &Error{Code: "auth_prompt_not_found", Message: "unable to inspect pending HTTP auth prompt origin"}
	}
	authOrigin := ""
	for i := len(status.BlockedPrompts) - 1; i >= 0; i-- {
		p := status.BlockedPrompts[i]
		if p.Type == "http_auth" && p.TabID == tabID && p.Origin != "" {
			authOrigin = p.Origin
			break
		}
	}
	if authOrigin == "" {
		return nil, &Error{Code: "auth_prompt_not_found", Message: "no pending HTTP auth prompt with a valid origin on this tab"}
	}

	username, err := broker.Resolve(ctx, secretRef, "username", authOrigin)
	if err != nil {
		return nil, err
	}
	if record != nil && username != "" {
		record(username)
	}
	password, err := broker.Resolve(ctx, secretRef, "password", authOrigin)
	if err != nil {
		return nil, err
	}
	if record != nil && password != "" {
		record(password)
	}

	fillParams := cloneParams(args, "session_id", "session_token", "tab_id")
	fillParams["secret_ref"] = marshalParam(secretRef)
	fillParams["expected_origin"] = marshalParam(authOrigin)
	fillParams["username"] = marshalParam(username)
	fillParams["password"] = marshalParam(password)
	return call(ctx, "input.fill_http_auth", fillParams)
}
