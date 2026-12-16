package secrets

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"strings"
)

type batchSecretSlot struct {
	secretRef   string
	inline      *InlineSecret
	field       string
	isGenerated bool
	resolvedVal string
	resolvedOrg string
	genMeta     *GeneratedResult
}

type batchContinuationPayload struct {
	BatchID     string `json:"batch_id"`
	StepIndex   int    `json:"step_index"`
	Slot        string `json:"slot"`
	Origin      string `json:"origin"`
	InputType   string `json:"input_type"`
	IsSensitive bool   `json:"is_sensitive"`
	TargetNonce string `json:"target_nonce"`
}

// BatchHasFillSecret reports whether any step in an input.batch payload uses
// the external Go secret broker (action == "fill_secret").
func BatchHasFillSecret(args map[string]json.RawMessage) bool {
	rawSteps, ok := args["steps"]
	if !ok || len(bytes.TrimSpace(rawSteps)) == 0 {
		return false
	}
	var rawList []map[string]json.RawMessage
	if err := json.Unmarshal(rawSteps, &rawList); err != nil {
		return false
	}
	for _, step := range rawList {
		if strings.TrimSpace(jsonString(step["action"])) == "fill_secret" {
			return true
		}
	}
	return false
}

// ExecuteBatchActions dispatches input.batch and handles resumable external
// fill_secret steps via input.batch_continue without ever sending secret
// descriptors or unverified secrets to Gecko.
//
// Profile-store credential steps (fill_credential, generate_password) run
// entirely inside Gecko and require zero Go continuation round-trips.
func ExecuteBatchActions(
	ctx context.Context,
	broker *Broker,
	call RPCCaller,
	record SecretRecorder,
	args map[string]json.RawMessage,
) (json.RawMessage, error) {
	rawSteps, ok := args["steps"]
	if !ok || len(bytes.TrimSpace(rawSteps)) == 0 {
		return call(ctx, "input.batch", args)
	}
	var rawList []map[string]json.RawMessage
	if err := json.Unmarshal(rawSteps, &rawList); err != nil {
		return call(ctx, "input.batch", args)
	}

	hasExternalSecret := false
	for _, step := range rawList {
		if strings.TrimSpace(jsonString(step["action"])) == "fill_secret" {
			hasExternalSecret = true
			break
		}
	}
	if !hasExternalSecret {
		return call(ctx, "input.batch", args)
	}

	if broker == nil {
		broker = DefaultBroker()
	}

	tabID := strings.TrimSpace(jsonString(args["tab_id"]))
	if tabID == "" {
		return nil, &Error{Code: "invalid_params", Message: "batch_actions requires tab_id"}
	}

	slots := make(map[string]*batchSecretSlot)
	sanitizedSteps := make([]map[string]json.RawMessage, 0, len(rawList))
	slotIdx := 0

	for idx, step := range rawList {
		action := strings.TrimSpace(jsonString(step["action"]))
		if action != "fill_secret" {
			sanitizedSteps = append(sanitizedSteps, step)
			continue
		}
		for _, forbidden := range []string{"secret_value", "target_nonce", "expected_origin", "slot"} {
			if raw, exists := step[forbidden]; exists && len(bytes.TrimSpace(raw)) > 0 && string(bytes.TrimSpace(raw)) != "null" && string(bytes.TrimSpace(raw)) != `""` {
				return nil, &Error{
					Code:    "secret_target_invalid",
					Message: fmt.Sprintf("step %d: %s is managed internally by the Stratacat secret broker", idx, forbidden),
				}
			}
		}
		secretRef, inline, err := credentialSource(step)
		if err != nil {
			return nil, err
		}
		outerField := strings.TrimSpace(jsonString(step["field"]))
		field := normalizeField(outerField)
		if field == "" {
			return nil, &Error{Code: "invalid_params", Message: fmt.Sprintf("step %d: fill_secret field must be password, username, or totp", idx)}
		}
		if inline != nil && strings.TrimSpace(inline.Field) != "" {
			inlineField := normalizeField(inline.Field)
			if inlineField == "" {
				return nil, &Error{Code: "invalid_params", Message: fmt.Sprintf("step %d: inline secret field must be password, username, or totp", idx)}
			}
			if outerField == "" {
				field = inlineField
			} else if field != inlineField {
				return nil, &Error{Code: "invalid_params", Message: fmt.Sprintf("step %d: fill_secret field and inline secret field disagree", idx)}
			}
		}
		singleRef := strings.TrimSpace(jsonString(step["ref"]))
		multiRefs, refsErr := jsonStringSlice(step["refs"])
		if refsErr != nil {
			return nil, &Error{Code: "invalid_params", Message: fmt.Sprintf("step %d: fill_secret refs must be an array of refs", idx)}
		}
		if singleRef == "" && len(multiRefs) == 0 {
			return nil, &Error{Code: "invalid_params", Message: fmt.Sprintf("step %d: fill_secret requires ref or refs", idx)}
		}
		if len(multiRefs) > 4 {
			return nil, &Error{Code: "invalid_params", Message: fmt.Sprintf("step %d: fill_secret accepts at most 4 refs", idx)}
		}

		slotID := fmt.Sprintf("slot-%d", slotIdx)
		slotIdx++
		slots[slotID] = &batchSecretSlot{
			secretRef:   secretRef,
			inline:      inline,
			field:       field,
			isGenerated: inline != nil && strings.EqualFold(strings.TrimSpace(inline.Source), "generate"),
		}

		clean := make(map[string]json.RawMessage, len(step))
		for k, v := range step {
			if k == "secret" || k == "secret_ref" || k == "secret_value" || k == "target_nonce" || k == "expected_origin" {
				continue
			}
			clean[k] = v
		}
		clean["slot"] = marshalParam(slotID)
		clean["field"] = marshalParam(field)
		sanitizedSteps = append(sanitizedSteps, clean)
	}

	wireArgs := make(map[string]json.RawMessage, len(args))
	for k, v := range args {
		wireArgs[k] = v
	}
	wireArgs["steps"] = marshalParam(sanitizedSteps)

	resp, err := call(ctx, "input.batch", wireArgs)
	if err != nil {
		return nil, err
	}

	cancelBatch := func(batchID string) {
		if batchID == "" {
			return
		}
		cancelParams := cloneParams(args, "session_id", "session_token", "tab_id")
		cancelParams["batch_id"] = marshalParam(batchID)
		cancelParams["cancel"] = marshalParam(true)
		_, _ = call(context.WithoutCancel(ctx), "input.batch_continue", cancelParams)
	}

	maxContinuations := len(slots)*4 + 4
	for turn := 0; turn < maxContinuations; turn++ {
		var envelope struct {
			Outcome      string                    `json:"outcome"`
			Continuation *batchContinuationPayload `json:"continuation"`
		}
		if err := json.Unmarshal(resp, &envelope); err != nil || envelope.Outcome != "batch_continue" || envelope.Continuation == nil {
			return resp, nil
		}
		cont := envelope.Continuation
		spec, exists := slots[cont.Slot]
		if !exists {
			cancelBatch(cont.BatchID)
			return nil, &Error{Code: "secret_target_invalid", Message: "browser requested unknown batch secret slot"}
		}
		if cont.Origin == "" || cont.TargetNonce == "" || cont.BatchID == "" {
			cancelBatch(cont.BatchID)
			return nil, &Error{Code: "secret_target_invalid", Message: "browser returned incomplete batch continuation metadata"}
		}
		if spec.field == "password" && !cont.IsSensitive && cont.InputType != "password" {
			cancelBatch(cont.BatchID)
			return nil, &Error{
				Code:    "secret_target_invalid",
				Message: "password secrets can only be injected into password or sensitive credential inputs",
			}
		}

		var secretVal string
		if spec.resolvedVal != "" {
			if normalizeOrigin(cont.Origin) != normalizeOrigin(spec.resolvedOrg) {
				cancelBatch(cont.BatchID)
				return nil, &Error{
					Code:    "secret_origin_mismatch",
					Message: "all fill_secret refs in a batch step must belong to the same origin",
				}
			}
			secretVal = spec.resolvedVal
		} else {
			if spec.isGenerated {
				val, meta, gerr := broker.ResolveGenerated(*spec.inline, spec.field, cont.Origin)
				if gerr != nil {
					cancelBatch(cont.BatchID)
					return nil, gerr
				}
				secretVal = val
				spec.genMeta = &meta
			} else {
				val, rerr := resolveCredential(ctx, broker, spec.secretRef, spec.inline, spec.field, cont.Origin)
				if rerr != nil {
					cancelBatch(cont.BatchID)
					return nil, rerr
				}
				secretVal = val
			}
			spec.resolvedVal = secretVal
			spec.resolvedOrg = cont.Origin
			if record != nil && secretVal != "" {
				record(secretVal)
			}
		}

		contParams := cloneParams(args, "session_id", "session_token", "tab_id")
		contParams["batch_id"] = marshalParam(cont.BatchID)
		contParams["step_index"] = marshalParam(cont.StepIndex)
		contParams["slot"] = marshalParam(cont.Slot)
		contParams["target_nonce"] = marshalParam(cont.TargetNonce)
		contParams["expected_origin"] = marshalParam(cont.Origin)
		contParams["secret_value"] = marshalParam(secretVal)

		nextResp, cerr := call(ctx, "input.batch_continue", contParams)
		if cerr != nil {
			cancelBatch(cont.BatchID)
			return nil, cerr
		}
		resp = nextResp
	}

	return nil, &Error{Code: "secret_target_invalid", Message: "batch continuation limit exceeded"}
}
