package secrets

import (
	"bytes"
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

func inlineSecretArgument(args map[string]json.RawMessage) (*InlineSecret, bool, error) {
	raw, ok := args["secret"]
	trimmed := bytes.TrimSpace(raw)
	if !ok || len(trimmed) == 0 || string(trimmed) == "null" {
		return nil, false, nil
	}
	secret, err := ParseInlineSecret(raw)
	if err != nil {
		return nil, true, err
	}
	return &secret, true, nil
}

func credentialSource(args map[string]json.RawMessage) (string, *InlineSecret, error) {
	secretRef := strings.TrimSpace(jsonString(args["secret_ref"]))
	inline, hasInline, err := inlineSecretArgument(args)
	if err != nil {
		return "", nil, err
	}
	if secretRef != "" && hasInline {
		return "", nil, &Error{Code: "invalid_params", Message: "supply either secret_ref or inline secret, not both"}
	}
	if secretRef == "" && !hasInline {
		return "", nil, &Error{Code: "secret_not_found", Message: "a secret_ref alias or inline secret descriptor is required"}
	}
	return secretRef, inline, nil
}

func resolveCredential(ctx context.Context, broker *Broker, secretRef string, inline *InlineSecret, field, origin string) (string, error) {
	if inline != nil {
		return broker.ResolveInline(ctx, *inline, field, origin)
	}
	return broker.Resolve(ctx, secretRef, field, origin)
}

func jsonStringSlice(raw json.RawMessage) ([]string, error) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || string(trimmed) == "null" {
		return nil, nil
	}
	var out []string
	if err := json.Unmarshal(trimmed, &out); err != nil {
		return nil, err
	}
	return out, nil
}

// ExecuteFillSecret runs the atomic two-phase fill_secret flow (#12, #50):
//  1. Reject any caller-supplied secret_value, target_nonce, or expected_origin.
//  2. Call input.inspect_secret_target to obtain the current origin and a one-shot target_nonce.
//  3. Verify allowed_origins/origins & resolve (or generate and vault) the secret locally via Broker.
//  4. Register the resolved secret with the scrubber immediately.
//  5. Call input.fill_secret with target_nonce, expected_origin, and secret_value.
//
// Supports either a single `ref` or `refs` (up to 4 targets, e.g. Password +
// Confirm password in one call).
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
	singleRef := strings.TrimSpace(jsonString(args["ref"]))
	multiRefs, refsErr := jsonStringSlice(args["refs"])
	if refsErr != nil {
		return nil, &Error{Code: "invalid_params", Message: "fill_secret refs must be an array of element refs"}
	}
	var targets []string
	if singleRef != "" {
		targets = append(targets, singleRef)
	}
	for _, r := range multiRefs {
		if trimmed := strings.TrimSpace(r); trimmed != "" {
			targets = append(targets, trimmed)
		}
	}
	secretRef, inline, err := credentialSource(args)
	if err != nil {
		return nil, err
	}
	outerField := strings.TrimSpace(jsonString(args["field"]))
	field := normalizeField(outerField)
	submit := jsonBool(args["submit"])

	if tabID == "" || len(targets) == 0 {
		return nil, &Error{Code: "invalid_params", Message: "fill_secret requires tab_id and ref (or refs)"}
	}
	if len(targets) > 4 {
		return nil, &Error{Code: "invalid_params", Message: "fill_secret accepts at most 4 refs per call"}
	}
	if field == "" {
		return nil, &Error{Code: "invalid_params", Message: "fill_secret field must be password, username, or totp"}
	}
	if inline != nil && strings.TrimSpace(inline.Field) != "" {
		inlineField := normalizeField(inline.Field)
		if inlineField == "" {
			return nil, &Error{Code: "invalid_params", Message: "inline secret field must be password, username, or totp"}
		}
		if outerField == "" {
			field = inlineField
		} else if field != inlineField {
			return nil, &Error{Code: "invalid_params", Message: "fill_secret field and inline secret field disagree"}
		}
	}

	isGenerated := inline != nil && strings.EqualFold(strings.TrimSpace(inline.Source), "generate")
	var secretVal string
	var resolvedOrigin string
	var genMeta *GeneratedResult
	var lastResp json.RawMessage

	for i, ref := range targets {
		// Phase 1: inspect target element and mint single-use 128-bit target_nonce.
		inspectParams := cloneParams(args, "session_id", "session_token", "tab_id")
		inspectParams["ref"] = marshalParam(ref)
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

		if i == 0 {
			resolvedOrigin = inspected.Origin
			if isGenerated {
				val, meta, gerr := broker.ResolveGenerated(*inline, field, inspected.Origin)
				if gerr != nil {
					return nil, gerr
				}
				secretVal = val
				genMeta = &meta
			} else {
				// Verify origin policy BEFORE resolving secret value (#12).
				val, rerr := resolveCredential(ctx, broker, secretRef, inline, field, inspected.Origin)
				if rerr != nil {
					return nil, rerr
				}
				secretVal = val
			}
			if record != nil && secretVal != "" {
				record(secretVal)
			}
		} else if normalizeOrigin(inspected.Origin) != normalizeOrigin(resolvedOrigin) {
			return nil, &Error{
				Code:    "secret_origin_mismatch",
				Message: "all fill_secret refs must belong to the same origin",
			}
		}

		// Phase 2: inject secret atomically using the one-shot target_nonce + expected_origin.
		fillParams := cloneParams(args, "session_id", "session_token", "tab_id")
		fillParams["ref"] = marshalParam(ref)
		if secretRef != "" {
			fillParams["secret_ref"] = marshalParam(secretRef)
		}
		fillParams["field"] = marshalParam(field)
		fillParams["submit"] = marshalParam(submit && i == len(targets)-1)
		fillParams["target_nonce"] = marshalParam(inspected.TargetNonce)
		fillParams["expected_origin"] = marshalParam(inspected.Origin)
		fillParams["secret_value"] = marshalParam(secretVal)

		resp, err := call(ctx, "input.fill_secret", fillParams)
		if err != nil {
			return nil, err
		}
		lastResp = resp
	}

	if genMeta == nil && len(targets) == 1 {
		return lastResp, nil
	}
	var merged map[string]any
	if err := json.Unmarshal(lastResp, &merged); err != nil || merged == nil {
		return lastResp, nil
	}
	if len(targets) > 1 {
		merged["filled"] = len(targets)
	}
	if genMeta != nil {
		merged["generated"] = true
		merged["created"] = genMeta.Created
		merged["secret_name"] = genMeta.Name
		merged["origin"] = genMeta.Origin
		merged["vault_path"] = genMeta.VaultPath
	}
	out, err := json.Marshal(merged)
	if err != nil {
		return lastResp, nil
	}
	return json.RawMessage(out), nil
}

// ExecuteFillHTTPAuth intercepts input.fill_http_auth when a secret_ref or
// inline secret is provided, verifies the pending HTTP auth prompt origin,
// resolves username & password locally, records both for scrubbing, and
// forwards them atomically. cancel:true is passed directly without resolution.
func ExecuteFillHTTPAuth(
	ctx context.Context,
	broker *Broker,
	call RPCCaller,
	record SecretRecorder,
	args map[string]json.RawMessage,
) (json.RawMessage, error) {
	if broker == nil {
		broker = DefaultBroker()
	}
	for _, forbidden := range []string{"username", "password", "expected_origin"} {
		if raw, ok := args[forbidden]; ok && len(bytes.TrimSpace(raw)) > 0 && string(bytes.TrimSpace(raw)) != "null" && string(bytes.TrimSpace(raw)) != `""` {
			return nil, &Error{
				Code:    "secret_target_invalid",
				Message: forbidden + " is managed internally by the Stratacat HTTP auth broker and must not be passed by callers",
			}
		}
	}
	if jsonBool(args["cancel"]) {
		cancelParams := cloneParams(args, "session_id", "session_token", "tab_id")
		cancelParams["cancel"] = marshalParam(true)
		return call(ctx, "input.fill_http_auth", cancelParams)
	}
	secretRef, inline, err := credentialSource(args)
	if err != nil {
		return nil, err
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
			Type           string `json:"type"`
			TabID          string `json:"tab_id"`
			Origin         string `json:"origin"`
			ExpectedOrigin string `json:"expected_origin"`
		} `json:"blocked_prompts"`
	}
	if err := json.Unmarshal(statusRaw, &status); err != nil {
		return nil, &Error{Code: "auth_prompt_not_found", Message: "unable to inspect pending HTTP auth prompt origin"}
	}
	authOrigin := ""
	for i := len(status.BlockedPrompts) - 1; i >= 0; i-- {
		p := status.BlockedPrompts[i]
		origin := firstNonEmpty(p.Origin, p.ExpectedOrigin)
		if p.Type == "http_auth" && p.TabID == tabID && origin != "" {
			authOrigin = origin
			break
		}
	}
	if authOrigin == "" {
		return nil, &Error{Code: "auth_prompt_not_found", Message: "no pending HTTP auth prompt with a valid origin on this tab"}
	}

	username, err := resolveCredential(ctx, broker, secretRef, inline, "username", authOrigin)
	if err != nil {
		return nil, err
	}
	if record != nil && username != "" {
		record(username)
	}
	password, err := resolveCredential(ctx, broker, secretRef, inline, "password", authOrigin)
	if err != nil {
		return nil, err
	}
	if record != nil && password != "" {
		record(password)
	}

	fillParams := cloneParams(args, "session_id", "session_token", "tab_id")
	if secretRef != "" {
		fillParams["secret_ref"] = marshalParam(secretRef)
	}
	fillParams["expected_origin"] = marshalParam(authOrigin)
	fillParams["username"] = marshalParam(username)
	fillParams["password"] = marshalParam(password)
	return call(ctx, "input.fill_http_auth", fillParams)
}
