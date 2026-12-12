package cli

import (
	"math"
	"reflect"
)

// brandValuesEqual compares desired state directionally for maps: keys absent
// from desired are operator-managed and therefore ignored, while every desired
// key must match current. Arrays and scalars are exact.
func brandValuesEqual(desired, current any) bool {
	if dm, ok := desired.(map[string]any); ok {
		cm, ok := current.(map[string]any)
		if !ok {
			return false
		}
		for key, dv := range dm {
			cv, exists := cm[key]
			if !exists || !brandValuesEqual(dv, cv) {
				return false
			}
		}
		return true
	}
	if dl, ok := desired.([]any); ok {
		cl, ok := current.([]any)
		if !ok || len(dl) != len(cl) {
			return false
		}
		for i := range dl {
			if !brandValuesEqual(dl[i], cl[i]) {
				return false
			}
		}
		return true
	}
	if dn, dok := numericValue(desired); dok {
		cn, cok := numericValue(current)
		return cok && dn == cn
	}
	return reflect.DeepEqual(desired, current)
}

func numericValue(value any) (float64, bool) {
	switch n := value.(type) {
	case int:
		return float64(n), true
	case int8:
		return float64(n), true
	case int16:
		return float64(n), true
	case int32:
		return float64(n), true
	case int64:
		return float64(n), true
	case uint:
		return float64(n), true
	case uint8:
		return float64(n), true
	case uint16:
		return float64(n), true
	case uint32:
		return float64(n), true
	case uint64:
		return float64(n), true
	case float32:
		return float64(n), true
	case float64:
		return n, true
	case jsonNumber:
		f, err := n.Float64()
		return f, err == nil
	}
	return math.NaN(), false
}

// jsonNumber is structurally identical to encoding/json.Number. Using a small
// local interface avoids coupling the differ to one decoder implementation.
type jsonNumber interface {
	String() string
	Float64() (float64, error)
	Int64() (int64, error)
}

func normalizeBrandStateForDiff(current map[string]any) map[string]any {
	norm := make(map[string]any, len(current)+2)
	for k, v := range current {
		norm[k] = v
	}
	if _, hasColor := norm["color"]; !hasColor {
		if accent, ok := norm["accent"]; ok {
			norm["color"] = accent
		}
	}
	agentCopy := make(map[string]any)
	if existingAgent, ok := norm["agent"].(map[string]any); ok {
		for k, v := range existingAgent {
			agentCopy[k] = v
		}
	}
	flatAgentAliases := [][2]string{
		{"agent_allowed", "enabled"},
		{"agent_enabled", "enabled"},
		{"allowed_origins", "navigate_allow"},
		{"frame_allow", "frame_allow"},
		{"allow_known_embeds", "allow_known_embeds"},
		{"allow_session_origins", "allow_session_origins"},
		{"allow_eval", "allow_eval"},
		{"allow_sensitive_reads", "allow_sensitive_reads"},
		{"max_sessions", "max_sessions"},
		{"max_sessions_per_brand", "max_sessions_per_brand"},
		{"default_ttl_s", "default_ttl_s"},
		{"persist_session_cookies", "persist_session_cookies"},
		{"permissions", "permissions"},
	}
	for _, pair := range flatAgentAliases {
		if val, exists := norm[pair[0]]; exists {
			if _, already := agentCopy[pair[1]]; !already {
				agentCopy[pair[1]] = val
			}
		}
	}
	if ms, ok := agentCopy["max_sessions"]; ok {
		if _, ok2 := agentCopy["max_sessions_per_brand"]; !ok2 {
			agentCopy["max_sessions_per_brand"] = ms
		}
	} else if ms, ok := agentCopy["max_sessions_per_brand"]; ok {
		agentCopy["max_sessions"] = ms
	}
	if len(agentCopy) > 0 {
		norm["agent"] = agentCopy
	}
	return norm
}

func diffBrandPatch(desired, current map[string]any) map[string]any {
	return diffBrandPatchAt(desired, normalizeBrandStateForDiff(current), true)
}

func diffBrandPatchAt(desired, current map[string]any, topLevel bool) map[string]any {
	patch := make(map[string]any)
	for key, desiredValue := range desired {
		if topLevel && (key == "name" || key == "uuid" || key == "template") {
			continue
		}
		currentValue, exists := current[key]
		if !exists {
			patch[key] = desiredValue
			continue
		}
		desiredMap, desiredIsMap := desiredValue.(map[string]any)
		currentMap, currentIsMap := currentValue.(map[string]any)
		if desiredIsMap && currentIsMap {
			if nested := diffBrandPatchAt(desiredMap, currentMap, false); len(nested) != 0 {
				patch[key] = nested
			}
			continue
		}
		if !brandValuesEqual(desiredValue, currentValue) {
			patch[key] = desiredValue
		}
	}
	return patch
}
