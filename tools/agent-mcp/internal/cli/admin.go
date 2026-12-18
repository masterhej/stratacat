package cli

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"

	"brandbrowser-agent/internal/browser"
	"brandbrowser-agent/internal/client"
)

func resolveManagementToken(o options) (string, error) {
	if o.explicitToken && o.session.Token != "" {
		return o.session.Token, nil
	}
	if tok := os.Getenv("STRATACAT_MANAGEMENT_TOKEN"); tok != "" {
		return tok, nil
	}
	if tokFile := os.Getenv("STRATACAT_MANAGEMENT_TOKEN_FILE"); tokFile != "" {
		info, err := os.Lstat(tokFile)
		if err != nil {
			return "", withErrorCode("not_found", fmt.Errorf("read STRATACAT_MANAGEMENT_TOKEN_FILE: %w", err))
		}
		if info.Mode()&os.ModeSymlink != 0 {
			return "", withErrorCode("symlink_rejected", fmt.Errorf("refusing symlink management token file: %s", tokFile))
		}
		if !info.Mode().IsRegular() {
			return "", invalidParamsError(fmt.Errorf("management token file must be a regular file: %s", tokFile))
		}
		if runtime.GOOS != "windows" && info.Mode().Perm()&0o077 != 0 {
			return "", withErrorCode("unauthorized_scope", fmt.Errorf("management token file %s has insecure permissions %04o (must be 0600)", tokFile, info.Mode().Perm()))
		}
		b, err := os.ReadFile(tokFile)
		if err != nil {
			return "", withErrorCode("not_found", fmt.Errorf("read STRATACAT_MANAGEMENT_TOKEN_FILE: %w", err))
		}
		if tok := strings.TrimSpace(string(b)); tok != "" {
			return tok, nil
		}
	}
	return "", withErrorCode("unauthorized_scope", errors.New("management command requires --token, STRATACAT_MANAGEMENT_TOKEN, or STRATACAT_MANAGEMENT_TOKEN_FILE (with Stratacat launched with --agent-management)"))
}

func scrubRawResult(raw json.RawMessage, seenTokens *[]string) json.RawMessage {
	cleaned := browser.RedactTokenFieldsJSON(raw)
	if seenTokens != nil && len(*seenTokens) > 0 {
		cleaned = browser.ScrubSensitiveJSON(cleaned, *seenTokens...)
	}
	return cleaned
}

func callManagementRPC(ctx context.Context, o options, method string, params any, out io.Writer, seenTokens *[]string) error {
	tok, err := resolveManagementToken(o)
	if err != nil {
		return err
	}
	if seenTokens != nil {
		*seenTokens = append(*seenTokens, tok)
	}
	conn, err := client.Connect(ctx, o.target, tok)
	if err != nil {
		return err
	}
	defer conn.Close()

	var result json.RawMessage
	if err := conn.Call(ctx, method, params, &result); err != nil {
		return err
	}
	return printJSON(out, scrubRawResult(result, seenTokens), o.compact)
}

func splitCSV(raw string) []string {
	if strings.TrimSpace(raw) == "" {
		return nil
	}
	parts := strings.Split(raw, ",")
	out := make([]string, 0, len(parts))
	for _, p := range parts {
		if s := strings.TrimSpace(p); s != "" {
			out = append(out, s)
		}
	}
	return out
}

func parseJSONObjectFlag(raw string) (map[string]any, error) {
	if strings.TrimSpace(raw) == "" {
		return nil, nil
	}
	var m map[string]any
	if err := json.Unmarshal([]byte(raw), &m); err != nil || m == nil {
		return nil, errors.New("expected a valid JSON object")
	}
	return m, nil
}

func parseRequiredJSONObjectFlag(raw string) (map[string]any, error) {
	if strings.TrimSpace(raw) == "" {
		return nil, errors.New("expected a valid JSON object")
	}
	return parseJSONObjectFlag(raw)
}

func mergePatchObject(dst, src map[string]any) {
	for key, value := range src {
		mergePatchField(dst, key, value)
	}
}

func mergePatchField(dst map[string]any, key string, value any) {
	srcObject, srcIsObject := value.(map[string]any)
	if srcIsObject {
		dstObject, dstIsObject := dst[key].(map[string]any)
		if !dstIsObject {
			dstObject = make(map[string]any, len(srcObject))
			dst[key] = dstObject
		}
		mergePatchObject(dstObject, srcObject)
		return
	}
	dst[key] = value
}

func runBrandCommand(ctx context.Context, sub string, args []string, o options, out io.Writer, seenTokens *[]string) error {
	switch sub {
	case "import-chrome":
		return runBrandImportChrome(ctx, args, o, out, seenTokens)
	case "check-sessions":
		return runBrandCheckSessions(ctx, args, o, out, seenTokens)
	case "login-sprint":
		return runBrandLoginSprint(ctx, args, o, out, seenTokens)
	case "onboard":
		return runBrandOnboard(ctx, args, o, out, seenTokens)
	}
	fs := flag.NewFlagSet("brand "+sub, flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	fs.Usage = func() {}
	o.flags(fs)
	printHelp := func() {
		fmt.Fprintf(out, "Usage of brand %s:\n", sub)
		fs.SetOutput(out)
		fs.PrintDefaults()
		fs.SetOutput(io.Discard)
	}

	switch sub {
	case "create":
		fromFile := fs.String("from-file", "", "Path to JSON brand definition file")
		name := fs.String("name", "", "Brand profile name")
		template := fs.String("template", "", "Brand template name from ~/.config/stratacat/brand-templates/")
		color := fs.String("color", "", "Brand accent color")
		icon := fs.String("icon", "", "Brand icon or monogram")
		agentJSON := fs.String("agent", "", "JSON object for agent policy")
		networkJSON := fs.String("network", "", "JSON object for network route")
		localeJSON := fs.String("locale", "", "JSON object for locale defaults")
		privacyJSON := fs.String("privacy", "", "JSON object for privacy settings")
		if err := parseFlagsWithOptions(fs, args, &o); err != nil {
			if errors.Is(err, flag.ErrHelp) {
				printHelp()
			}
			return usageOrInvalidParams(err)
		}
		params := map[string]any{}
		if *fromFile != "" {
			data, err := os.ReadFile(*fromFile)
			if err != nil {
				return invalidParamsError(err)
			}
			if err := json.Unmarshal(data, &params); err != nil {
				return invalidParamsError(fmt.Errorf("parse %s: %w", *fromFile, err))
			}
		}
		if *name != "" {
			params["name"] = *name
		} else if fs.NArg() > 0 && params["name"] == nil {
			params["name"] = fs.Arg(0)
		}
		if *template != "" {
			params["template"] = *template
		}
		if *color != "" {
			params["color"] = *color
		}
		if *icon != "" {
			params["icon"] = *icon
		}
		for k, raw := range map[string]string{
			"agent": *agentJSON, "network": *networkJSON, "locale": *localeJSON, "privacy": *privacyJSON,
		} {
			if raw != "" {
				obj, err := parseJSONObjectFlag(raw)
				if err != nil {
					return invalidParamsError(fmt.Errorf("--%s: %w", k, err))
				}
				params[k] = obj
			}
		}
		if params["name"] == nil || params["name"] == "" {
			return invalidParamsError(errors.New("brand create requires --name or a name inside --from-file"))
		}
		return callManagementRPC(ctx, o, "brand.create", params, out, seenTokens)

	case "apply":
		filePath := fs.String("f", "", "Path to declarative brands YAML or JSON file")
		fileLong := fs.String("file", "", "Path to declarative brands YAML or JSON file")
		prune := fs.Bool("prune", false, "Delete existing non-default brands absent from the file")
		dryRun := fs.Bool("dry-run", false, "Report create/update/delete decisions without changing brands")
		if err := parseFlagsWithOptions(fs, args, &o); err != nil {
			if errors.Is(err, flag.ErrHelp) {
				printHelp()
			}
			return usageOrInvalidParams(err)
		}
		src := *filePath
		if src == "" {
			src = *fileLong
		}
		if src == "" && fs.NArg() > 0 {
			src = fs.Arg(0)
		}
		if src == "" {
			return invalidParamsError(errors.New("brand apply requires -f <file>"))
		}
		raw, err := os.ReadFile(src)
		if err != nil {
			return invalidParamsError(err)
		}
		specs, err := parseBrandApplySpecs(raw)
		if err != nil {
			return invalidParamsError(err)
		}
		return runBrandApply(ctx, o, specs, *prune, *dryRun, out, seenTokens)

	case "update":
		patchRaw := fs.String("patch", "", "JSON patch object")
		fromFile := fs.String("from-file", "", "Path to JSON patch file")
		name := fs.String("name", "", "Brand profile name")
		slug := fs.String("slug", "", "Brand slug")
		color := fs.String("color", "", "Brand accent color")
		icon := fs.String("icon", "", "Brand icon or monogram")
		archived := fs.Bool("archived", false, "Archive or unarchive the brand")
		agentJSON := fs.String("agent", "", "JSON object for agent policy")
		networkJSON := fs.String("network", "", "JSON object for network route")
		localeJSON := fs.String("locale", "", "JSON object for locale defaults")
		privacyJSON := fs.String("privacy", "", "JSON object for privacy settings")
		ackRaw := fs.String("provenance-ack", "", "JSON provenance_ack object")
		if err := parseFlagsWithOptions(fs, args, &o); err != nil {
			if errors.Is(err, flag.ErrHelp) {
				printHelp()
			}
			return usageOrInvalidParams(err)
		}
		brandID := o.brand
		if brandID == "" && fs.NArg() > 0 {
			brandID = fs.Arg(0)
		}
		if brandID == "" {
			return invalidParamsError(errors.New("brand update requires <brand>"))
		}
		visited := map[string]bool{}
		fs.Visit(func(f *flag.Flag) {
			visited[f.Name] = true
		})
		patch := map[string]any{}
		if visited["from-file"] {
			if strings.TrimSpace(*fromFile) == "" {
				return invalidParamsError(errors.New("--from-file: path is empty"))
			}
			data, err := os.ReadFile(*fromFile)
			if err != nil {
				return invalidParamsError(err)
			}
			var filePatch map[string]any
			if err := json.Unmarshal(data, &filePatch); err != nil {
				return invalidParamsError(fmt.Errorf("parse %s: %w", *fromFile, err))
			}
			if filePatch == nil {
				return invalidParamsError(fmt.Errorf("parse %s: expected a valid JSON object", *fromFile))
			}
			mergePatchObject(patch, filePatch)
		}
		if visited["patch"] {
			inlinePatch, err := parseRequiredJSONObjectFlag(*patchRaw)
			if err != nil {
				return invalidParamsError(fmt.Errorf("--patch: %w", err))
			}
			mergePatchObject(patch, inlinePatch)
		}
		for _, item := range []struct {
			flag  string
			key   string
			value string
		}{
			{"name", "name", *name},
			{"slug", "slug", *slug},
			{"color", "color", *color},
			{"icon", "icon", *icon},
		} {
			if visited[item.flag] {
				patch[item.key] = item.value
			}
		}
		if visited["archived"] {
			patch["archived"] = *archived
		}
		for _, item := range []struct {
			flag string
			key  string
			raw  string
		}{
			{"agent", "agent", *agentJSON},
			{"network", "network", *networkJSON},
			{"locale", "locale", *localeJSON},
			{"privacy", "privacy", *privacyJSON},
			{"provenance-ack", "provenance_ack", *ackRaw},
		} {
			if !visited[item.flag] {
				continue
			}
			obj, err := parseRequiredJSONObjectFlag(item.raw)
			if err != nil {
				return invalidParamsError(fmt.Errorf("--%s: %w", item.flag, err))
			}
			mergePatchField(patch, item.key, obj)
		}
		if len(patch) == 0 {
			return invalidParamsError(errors.New("brand update requires at least one patch input: --patch, --from-file, --name, --slug, --color, --icon, --archived, --agent, --network, --locale, --privacy, or --provenance-ack"))
		}
		return callManagementRPC(ctx, o, "brand.update", map[string]any{"brand": brandID, "patch": patch}, out, seenTokens)

	case "clone":
		copyCookies := fs.Bool("copy-cookies", false, "Copy container cookies into the cloned brand")
		ackRaw := fs.String("provenance-ack", "", "JSON provenance_ack object when copying VPN cookies")
		if err := parseFlagsWithOptions(fs, args, &o); err != nil {
			if errors.Is(err, flag.ErrHelp) {
				printHelp()
			}
			return usageOrInvalidParams(err)
		}
		if fs.NArg() < 2 {
			return invalidParamsError(errors.New("brand clone requires <from> <name>"))
		}
		params := map[string]any{"from": fs.Arg(0), "name": fs.Arg(1), "copy_cookies": *copyCookies}
		if *ackRaw != "" {
			ack, err := parseJSONObjectFlag(*ackRaw)
			if err != nil {
				return invalidParamsError(err)
			}
			params["provenance_ack"] = ack
		}
		return callManagementRPC(ctx, o, "brand.clone", params, out, seenTokens)

	case "delete":
		confirm := fs.String("confirm", "", "Exact brand name confirmation")
		if err := parseFlagsWithOptions(fs, args, &o); err != nil {
			if errors.Is(err, flag.ErrHelp) {
				printHelp()
			}
			return usageOrInvalidParams(err)
		}
		brandID := o.brand
		if brandID == "" && fs.NArg() > 0 {
			brandID = fs.Arg(0)
		}
		if brandID == "" || *confirm == "" {
			return invalidParamsError(errors.New("brand delete requires <brand> and --confirm <exact-name>"))
		}
		return callManagementRPC(ctx, o, "brand.delete", map[string]any{"brand": brandID, "confirm": *confirm}, out, seenTokens)

	case "export":
		destPath := fs.String("path", "", "Destination archive path (0600)")
		include := fs.String("include", "config", "Comma-separated sections: config,cookies,storage")
		origins := fs.String("origins", "", "Comma-separated origins for storage export")
		if err := parseFlagsWithOptions(fs, args, &o); err != nil {
			if errors.Is(err, flag.ErrHelp) {
				printHelp()
			}
			return usageOrInvalidParams(err)
		}
		brandID := o.brand
		if brandID == "" && fs.NArg() > 0 {
			brandID = fs.Arg(0)
		}
		if brandID == "" || *destPath == "" {
			return invalidParamsError(errors.New("brand export requires <brand> and --path <file>"))
		}
		params := map[string]any{
			"brand": brandID, "path": *destPath, "include": splitCSV(*include),
		}
		if list := splitCSV(*origins); len(list) > 0 {
			params["origins"] = list
		}
		return callManagementRPC(ctx, o, "brand.export", params, out, seenTokens)

	case "import":
		srcPath := fs.String("path", "", "Source archive path")
		rename := fs.String("rename", "", "Optional replacement brand name")
		ackRaw := fs.String("provenance-ack", "", "Optional JSON provenance_ack object")
		if err := parseFlagsWithOptions(fs, args, &o); err != nil {
			if errors.Is(err, flag.ErrHelp) {
				printHelp()
			}
			return usageOrInvalidParams(err)
		}
		p := *srcPath
		if p == "" && fs.NArg() > 0 {
			p = fs.Arg(0)
		}
		if p == "" {
			return invalidParamsError(errors.New("brand import requires <path>"))
		}
		params := map[string]any{"path": p}
		if *rename != "" {
			params["rename"] = *rename
		}
		if *ackRaw != "" {
			ack, err := parseJSONObjectFlag(*ackRaw)
			if err != nil {
				return invalidParamsError(err)
			}
			params["provenance_ack"] = ack
		}
		return callManagementRPC(ctx, o, "brand.import", params, out, seenTokens)

	case "policy add-origin", "policy remove-origin":
		list := fs.String("list", "navigate_allow", "Allowlist: navigate_allow or frame_allow")
		if err := parseFlagsWithOptions(fs, args, &o); err != nil {
			if errors.Is(err, flag.ErrHelp) {
				printHelp()
			}
			return usageOrInvalidParams(err)
		}
		if fs.NArg() < 2 {
			return invalidParamsError(fmt.Errorf("brand %s requires <brand> <pattern>", sub))
		}
		method := "brand.policy.add_origin"
		if strings.HasSuffix(sub, "remove-origin") {
			method = "brand.policy.remove_origin"
		}
		return callManagementRPC(ctx, o, method, map[string]any{
			"brand": fs.Arg(0), "pattern": fs.Arg(1), "list": *list,
		}, out, seenTokens)

	case "cookies export":
		destPath := fs.String("path", "", "Destination file path (0600)")
		format := fs.String("format", "json", "Format: json or netscape")
		domains := fs.String("domains", "", "Optional comma-separated domain globs")
		if err := parseFlagsWithOptions(fs, args, &o); err != nil {
			if errors.Is(err, flag.ErrHelp) {
				printHelp()
			}
			return usageOrInvalidParams(err)
		}
		brandID := o.brand
		if brandID == "" && fs.NArg() > 0 {
			brandID = fs.Arg(0)
		}
		if brandID == "" || *destPath == "" {
			return invalidParamsError(errors.New("brand cookies export requires <brand> and --path <file>"))
		}
		params := map[string]any{"brand": brandID, "path": *destPath, "format": *format}
		if d := splitCSV(*domains); len(d) > 0 {
			params["domains"] = d
		}
		return callManagementRPC(ctx, o, "brand.cookies.export", params, out, seenTokens)

	case "cookies import":
		srcPath := fs.String("path", "", "Source cookie file path")
		format := fs.String("format", "json", "Format: json, netscape, or chrome-json")
		overwrite := fs.Bool("overwrite", false, "Overwrite existing matching cookies")
		persist := fs.Bool("persist-session-cookies", false, "Convert session cookies to persistent cookies")
		ackRaw := fs.String("provenance-ack", "", "Optional JSON provenance_ack object")
		if err := parseFlagsWithOptions(fs, args, &o); err != nil {
			if errors.Is(err, flag.ErrHelp) {
				printHelp()
			}
			return usageOrInvalidParams(err)
		}
		brandID := o.brand
		if brandID == "" && fs.NArg() > 0 {
			brandID = fs.Arg(0)
		}
		if brandID == "" || *srcPath == "" {
			return invalidParamsError(errors.New("brand cookies import requires <brand> and --path <file>"))
		}
		params := map[string]any{
			"brand":                   brandID,
			"path":                    *srcPath,
			"format":                  *format,
			"overwrite":               *overwrite,
			"persist_session_cookies": *persist,
		}
		if *ackRaw != "" {
			ack, err := parseJSONObjectFlag(*ackRaw)
			if err != nil {
				return invalidParamsError(err)
			}
			params["provenance_ack"] = ack
		}
		return callManagementRPC(ctx, o, "brand.cookies.import", params, out, seenTokens)

	case "storage export":
		destPath := fs.String("path", "", "Destination file path (0600)")
		origins := fs.String("origins", "", "Comma-separated HTTPS origins")
		if err := parseFlagsWithOptions(fs, args, &o); err != nil {
			if errors.Is(err, flag.ErrHelp) {
				printHelp()
			}
			return usageOrInvalidParams(err)
		}
		brandID := o.brand
		if brandID == "" && fs.NArg() > 0 {
			brandID = fs.Arg(0)
		}
		origList := splitCSV(*origins)
		if brandID == "" || *destPath == "" || len(origList) == 0 {
			return invalidParamsError(errors.New("brand storage export requires <brand>, --origins, and --path"))
		}
		return callManagementRPC(ctx, o, "brand.storage.export", map[string]any{
			"brand": brandID, "origins": origList, "path": *destPath,
		}, out, seenTokens)

	case "storage import":
		srcPath := fs.String("path", "", "Source storage JSON file")
		overwrite := fs.Bool("overwrite", false, "Overwrite existing keys")
		ackRaw := fs.String("provenance-ack", "", "Optional JSON provenance_ack object")
		if err := parseFlagsWithOptions(fs, args, &o); err != nil {
			if errors.Is(err, flag.ErrHelp) {
				printHelp()
			}
			return usageOrInvalidParams(err)
		}
		brandID := o.brand
		if brandID == "" && fs.NArg() > 0 {
			brandID = fs.Arg(0)
		}
		if brandID == "" || *srcPath == "" {
			return invalidParamsError(errors.New("brand storage import requires <brand> and --path"))
		}
		params := map[string]any{"brand": brandID, "path": *srcPath, "overwrite": *overwrite}
		if *ackRaw != "" {
			ack, err := parseJSONObjectFlag(*ackRaw)
			if err != nil {
				return invalidParamsError(err)
			}
			params["provenance_ack"] = ack
		}
		return callManagementRPC(ctx, o, "brand.storage.import", params, out, seenTokens)
	}
	return invalidParamsError(fmt.Errorf("unknown brand subcommand %q", sub))
}

func parseBrandApplySpecs(raw []byte) ([]map[string]any, error) {
	trimmed := strings.TrimSpace(string(raw))
	if trimmed == "" {
		return nil, errors.New("empty brand apply specification")
	}
	root, err := parseYAMLDocument(raw)
	if err != nil {
		return nil, fmt.Errorf("parse brand specs YAML or JSON: %w", err)
	}
	var items any
	switch value := root.(type) {
	case []any:
		items = value
	case map[string]any:
		items = value["brands"]
	default:
		return nil, errors.New("brand apply file must be a brands mapping or a JSON array")
	}
	list, ok := items.([]any)
	if !ok || len(list) == 0 {
		return nil, errors.New("brand apply file contains no brands")
	}
	specs := make([]map[string]any, 0, len(list))
	for i, item := range list {
		spec, ok := item.(map[string]any)
		if !ok {
			return nil, fmt.Errorf("brand entry %d must be a mapping", i+1)
		}
		specs = append(specs, spec)
	}
	return specs, nil
}

func runBrandApply(ctx context.Context, o options, specs []map[string]any, prune, dryRun bool, out io.Writer, seenTokens *[]string) error {
	tok, err := resolveManagementToken(o)
	if err != nil {
		return err
	}
	if seenTokens != nil {
		*seenTokens = append(*seenTokens, tok)
	}
	conn, err := client.Connect(ctx, o.target, tok)
	if err != nil {
		return err
	}
	defer conn.Close()

	var listed struct {
		Brands []map[string]any `json:"brands"`
	}
	if err := conn.Call(ctx, "brands.list", map[string]any{}, &listed); err != nil {
		return err
	}
	type existingBrand struct {
		uuid   string
		name   string
		config map[string]any
	}
	existingByName := make(map[string]existingBrand, len(listed.Brands))
	for _, b := range listed.Brands {
		name, _ := b["name"].(string)
		uuid, _ := b["uuid"].(string)
		if strings.TrimSpace(name) == "" {
			continue
		}
		existingByName[strings.ToLower(name)] = existingBrand{uuid: uuid, name: name, config: b}
	}

	desiredNames := map[string]bool{}
	for _, spec := range specs {
		nameStr, _ := spec["name"].(string)
		nameStr = strings.TrimSpace(nameStr)
		if nameStr == "" {
			return invalidParamsError(errors.New("every entry in brand apply must have a non-empty name"))
		}
		lowerName := strings.ToLower(nameStr)
		if desiredNames[lowerName] {
			return invalidParamsError(fmt.Errorf("duplicate brand name %q in brand apply specification", nameStr))
		}
		desiredNames[lowerName] = true
	}

	created := []string{}
	updated := []string{}
	unchanged := []string{}
	deleted := []string{}
	for _, spec := range specs {
		nameStr, _ := spec["name"].(string)
		nameStr = strings.TrimSpace(nameStr)
		if existing, exists := existingByName[strings.ToLower(nameStr)]; exists {
			patch := diffBrandPatch(spec, existing.config)
			if len(patch) == 0 {
				unchanged = append(unchanged, nameStr)
				continue
			}
			updated = append(updated, nameStr)
			if dryRun {
				continue
			}
			brandID := existing.uuid
			if brandID == "" {
				brandID = existing.name
			}
			var res json.RawMessage
			if err := conn.Call(ctx, "brand.update", map[string]any{"brand": brandID, "patch": patch}, &res); err != nil {
				return err
			}
		} else {
			created = append(created, nameStr)
			if dryRun {
				continue
			}
			var res json.RawMessage
			if err := conn.Call(ctx, "brand.create", spec, &res); err != nil {
				return err
			}
		}
	}
	if prune {
		for _, b := range listed.Brands {
			name, _ := b["name"].(string)
			uuid, _ := b["uuid"].(string)
			if desiredNames[strings.ToLower(name)] || strings.EqualFold(name, "Default Profile") {
				continue
			}
			deleted = append(deleted, name)
			if dryRun {
				continue
			}
			brandID := uuid
			if brandID == "" {
				brandID = name
			}
			var res json.RawMessage
			if err := conn.Call(ctx, "brand.delete", map[string]any{"brand": brandID, "confirm": name}, &res); err != nil {
				return err
			}
		}
	}
	return printJSON(out, map[string]any{
		"ok":        true,
		"dry_run":   dryRun,
		"created":   created,
		"updated":   updated,
		"unchanged": unchanged,
		"deleted":   deleted,
	}, o.compact)
}

func runCatalogCommand(ctx context.Context, sub string, args []string, o options, out io.Writer, seenTokens *[]string) error {
	fs := flag.NewFlagSet("catalog "+sub, flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	fs.Usage = func() {}
	o.flags(fs)
	printHelp := func() {
		fmt.Fprintf(out, "Usage of catalog %s:\n", sub)
		fs.SetOutput(out)
		fs.PrintDefaults()
		fs.SetOutput(io.Discard)
	}
	switch sub {
	case "backup":
		destPath := fs.String("path", "", "Optional destination backup SQLite path")
		if err := parseFlagsWithOptions(fs, args, &o); err != nil {
			if errors.Is(err, flag.ErrHelp) {
				printHelp()
			}
			return usageOrInvalidParams(err)
		}
		params := map[string]any{}
		if *destPath != "" {
			params["path"] = *destPath
		}
		return callManagementRPC(ctx, o, "catalog.backup", params, out, seenTokens)
	case "restore":
		srcPath := fs.String("path", "", "Source SQLite backup file path")
		if err := parseFlagsWithOptions(fs, args, &o); err != nil {
			if errors.Is(err, flag.ErrHelp) {
				printHelp()
			}
			return usageOrInvalidParams(err)
		}
		p := *srcPath
		if p == "" && fs.NArg() > 0 {
			p = fs.Arg(0)
		}
		if p == "" {
			return invalidParamsError(errors.New("catalog restore requires <path>"))
		}
		return callManagementRPC(ctx, o, "catalog.restore", map[string]any{"path": p}, out, seenTokens)
	}
	return invalidParamsError(fmt.Errorf("unknown catalog subcommand %q", sub))
}

func runAuditCommand(ctx context.Context, sub string, args []string, o options, out io.Writer, seenTokens *[]string) error {
	if sub != "query" {
		return invalidParamsError(fmt.Errorf("unknown audit subcommand %q", sub))
	}
	fs := flag.NewFlagSet("audit query", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	fs.Usage = func() {}
	o.flags(fs)
	printHelp := func() {
		fmt.Fprintln(out, "Usage of audit query:")
		fs.SetOutput(out)
		fs.PrintDefaults()
		fs.SetOutput(io.Discard)
	}
	clientName := fs.String("client", "", "Filter by client name")
	since := fs.String("since", "", "Filter ISO-8601 start timestamp")
	limit := fs.Int("limit", 100, "Maximum entries to return")
	if err := parseFlagsWithOptions(fs, args, &o); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			printHelp()
		}
		return usageOrInvalidParams(err)
	}
	params := map[string]any{"limit": *limit}
	if o.brand != "" {
		params["brand"] = o.brand
	}
	if *clientName != "" {
		params["client"] = *clientName
	}
	if *since != "" {
		params["since"] = *since
	}
	return callManagementRPC(ctx, o, "audit.query", params, out, seenTokens)
}

func cleanAbsPath(p string) string {
	abs, err := filepath.Abs(p)
	if err != nil {
		return p
	}
	return abs
}
