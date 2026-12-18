package cli

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"text/tabwriter"
	"time"

	"brandbrowser-agent/internal/browser"
	"brandbrowser-agent/internal/client"
)

type csvListFlag struct {
	values []string
}

func (f *csvListFlag) String() string {
	return strings.Join(f.values, ",")
}

func (f *csvListFlag) Set(raw string) error {
	for _, item := range splitCSV(raw) {
		f.values = append(f.values, item)
	}
	return nil
}

type multiStringFlag struct {
	values []string
}

func (f *multiStringFlag) String() string {
	return strings.Join(f.values, ", ")
}

func (f *multiStringFlag) Set(raw string) error {
	if s := strings.TrimSpace(raw); s != "" {
		f.values = append(f.values, s)
	}
	return nil
}

func rememberOptionTokens(o options, seenTokens *[]string) {
	if seenTokens == nil {
		return
	}
	if o.session.Token != "" {
		*seenTokens = append(*seenTokens, o.session.Token)
	}
	if o.target.ClientToken != "" {
		*seenTokens = append(*seenTokens, o.target.ClientToken)
	}
}

func appendSeenToken(seenTokens *[]string, mu *sync.Mutex, tok string) {
	if tok == "" || seenTokens == nil {
		return
	}
	if mu != nil {
		mu.Lock()
		defer mu.Unlock()
	}
	*seenTokens = append(*seenTokens, tok)
}

func snapshotSeenTokens(seenTokens *[]string, mu *sync.Mutex) []string {
	if seenTokens == nil {
		return nil
	}
	if mu != nil {
		mu.Lock()
		defer mu.Unlock()
	}
	if len(*seenTokens) == 0 {
		return nil
	}
	cp := make([]string, len(*seenTokens))
	copy(cp, *seenTokens)
	return cp
}

func scrubTextWithTokens(s string, tokens []string) string {
	if len(tokens) == 0 {
		return s
	}
	return browser.ScrubSensitiveText(s, tokens...)
}

func printScrubbedJSON(w io.Writer, value any, compact bool, seenTokens *[]string) error {
	raw, err := json.Marshal(value)
	if err != nil {
		return err
	}
	if seenTokens != nil && len(*seenTokens) > 0 {
		raw = browser.ScrubSensitiveJSON(raw, *seenTokens...)
	}
	return printJSON(w, json.RawMessage(raw), compact)
}

func writeJSONFileAtomic(path string, value any, perm os.FileMode, seenTokens *[]string) error {
	raw, err := json.MarshalIndent(value, "", "  ")
	if err != nil {
		return err
	}
	if seenTokens != nil && len(*seenTokens) > 0 {
		scrubbed := browser.ScrubSensitiveJSON(raw, *seenTokens...)
		var pretty bytes.Buffer
		if json.Indent(&pretty, scrubbed, "", "  ") == nil {
			raw = pretty.Bytes()
		} else {
			raw = scrubbed
		}
	}
	raw = append(raw, '\n')
	return writeDaemonFileAtomic(path, raw, perm)
}

func extractRawToken(m map[string]any) string {
	for _, key := range []string{"token", "client_token"} {
		if s, ok := m[key].(string); ok && strings.TrimSpace(s) != "" {
			return strings.TrimSpace(s)
		}
	}
	return ""
}

func redactClientTokenMap(m map[string]any) {
	if m == nil {
		return
	}
	for _, key := range []string{"token", "client_token", "session_token"} {
		if v, exists := m[key]; exists {
			if s, ok := v.(string); ok && s != "" {
				m[key] = "[redacted]"
			}
		}
	}
}

func stringSliceFromAny(v any) []string {
	switch x := v.(type) {
	case []string:
		out := make([]string, len(x))
		copy(out, x)
		return out
	case []any:
		out := make([]string, 0, len(x))
		for _, item := range x {
			if s, ok := item.(string); ok && strings.TrimSpace(s) != "" {
				out = append(out, strings.TrimSpace(s))
			}
		}
		return out
	case string:
		return splitCSV(x)
	default:
		return nil
	}
}

func intFromAny(v any) (int, bool) {
	switch x := v.(type) {
	case int:
		return x, true
	case int64:
		return int(x), true
	case float64:
		return int(x), true
	case json.Number:
		if n, err := x.Int64(); err == nil {
			return int(n), true
		}
	}
	return 0, false
}

var artifactSlugPattern = regexp.MustCompile("^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$")

func validateArtifactSlug(raw string) (string, error) {
	if !artifactSlugPattern.MatchString(raw) || strings.Contains(raw, "..") {
		return "", invalidParamsError(errors.New("invalid brand slug: use 1 to 64 ASCII letters, digits, dots, underscores or hyphens, starting with a letter or digit and without consecutive dots"))
	}
	return raw, nil
}

func safeJoinInDir(baseDir, filename string) (string, error) {
	if !filepath.IsLocal(filename) || strings.ContainsAny(filename, "/\\") {
		return "", invalidParamsError(errors.New("invalid artifact filename"))
	}
	base, err := filepath.Abs(baseDir)
	if err != nil {
		return "", err
	}
	target := filepath.Join(base, filename)
	rel, err := filepath.Rel(base, target)
	if err != nil || rel == "." || strings.HasPrefix(rel, "..") || filepath.IsAbs(rel) {
		return "", invalidParamsError(errors.New("artifact path escapes output directory"))
	}
	return target, nil
}

func normalizeBrandSlug(raw, stripSuffix string) string {
	s := strings.TrimSpace(raw)
	if stripSuffix != "" && len(s) > len(stripSuffix) && strings.EqualFold(s[len(s)-len(stripSuffix):], stripSuffix) {
		s = s[:len(s)-len(stripSuffix)]
	}
	var b strings.Builder
	lastHyphen := false
	for _, r := range strings.ToLower(strings.TrimSpace(s)) {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') {
			b.WriteRune(r)
			lastHyphen = false
		} else if b.Len() > 0 && !lastHyphen {
			b.WriteByte('-')
			lastHyphen = true
		}
	}
	return strings.Trim(b.String(), "-")
}

func looksLikeChromeProfileDir(dir, profileSubdir string) bool {
	markers := []string{
		"Default",
		"Cookies",
		filepath.Join("Network", "Cookies"),
		"Local Storage",
		"Preferences",
		"Local State",
	}
	if sub := strings.TrimSpace(profileSubdir); sub != "" && sub != "Default" {
		markers = append(markers, sub)
	}
	for _, rel := range markers {
		if _, err := os.Stat(filepath.Join(dir, rel)); err == nil {
			return true
		}
	}
	return false
}

type botMCPConfigOptions struct {
	Brand     string
	Toolset   string
	Instance  string
	SocketDir string
	TokenFile string
}

func buildBotMCPConfig(opts botMCPConfigOptions) map[string]any {
	toolset := strings.TrimSpace(opts.Toolset)
	if toolset == "" {
		toolset = "browse"
	}
	args := []string{"mcp", "--toolset", toolset, "--brand", opts.Brand}
	if inst := strings.TrimSpace(opts.Instance); inst != "" {
		args = append(args, "--instance", inst)
	}
	if sdir := strings.TrimSpace(opts.SocketDir); sdir != "" {
		args = append(args, "--socket-dir", sdir)
	}
	server := map[string]any{
		"command": "stratacat-agent",
		"args":    args,
	}
	if tf := strings.TrimSpace(opts.TokenFile); tf != "" {
		server["env"] = map[string]string{
			"STRATACAT_CLIENT_TOKEN_FILE": tf,
		}
	}
	return map[string]any{
		"mcpServers": map[string]any{
			"stratacat": server,
		},
	}
}

func fetchAllBrandSlugs(ctx context.Context, conn *client.Client) ([]string, error) {
	var resp struct {
		Brands []map[string]any `json:"brands"`
	}
	if err := conn.Call(ctx, "brands.list", map[string]any{}, &resp); err != nil {
		return nil, err
	}
	out := make([]string, 0, len(resp.Brands))
	seen := make(map[string]bool, len(resp.Brands))
	for _, b := range resp.Brands {
		if archived, _ := b["archived"].(bool); archived {
			continue
		}
		rawSlug, _ := b["slug"].(string)
		rawName, _ := b["name"].(string)
		rawUUID, _ := b["uuid"].(string)
		rawSlug = strings.TrimSpace(rawSlug)
		rawName = strings.TrimSpace(rawName)
		rawUUID = strings.TrimSpace(rawUUID)

		var slug string
		var err error
		if rawSlug != "" && (rawUUID == "" || !strings.EqualFold(rawSlug, rawUUID)) {
			slug, err = validateArtifactSlug(rawSlug)
			if err != nil {
				return nil, err
			}
		} else if rawName != "" {
			derived := normalizeBrandSlug(rawName, "")
			if derived != "" {
				slug, err = validateArtifactSlug(derived)
				if err != nil {
					return nil, err
				}
			}
		}
		if slug == "" && rawUUID != "" {
			slug, err = validateArtifactSlug(rawUUID)
			if err != nil {
				return nil, err
			}
		}
		if slug == "" {
			continue
		}
		lower := strings.ToLower(slug)
		if !seen[lower] {
			seen[lower] = true
			out = append(out, slug)
		}
	}
	return out, nil
}

func resolveSessionOrManagementToken(o options, seenTokens *[]string) (string, error) {
	if o.explicitToken && o.session.Token != "" {
		return o.session.Token, nil
	}
	if strings.TrimSpace(o.target.ClientToken) != "" ||
		strings.TrimSpace(os.Getenv("STRATACAT_CLIENT_TOKEN_FILE")) != "" ||
		strings.TrimSpace(os.Getenv("STRATACAT_CLIENT_TOKEN")) != "" {
		return "", nil
	}
	if os.Getenv("STRATACAT_MANAGEMENT_TOKEN") != "" || os.Getenv("STRATACAT_MANAGEMENT_TOKEN_FILE") != "" {
		mgmtTok, err := resolveManagementToken(o)
		if err != nil {
			return "", err
		}
		appendSeenToken(seenTokens, nil, mgmtTok)
		return mgmtTok, nil
	}
	return "", nil
}

func createClientTokenOnConn(ctx context.Context, conn *client.Client, clientName string, brands, scopes []string) (map[string]any, string, error) {
	var raw json.RawMessage
	params := map[string]any{
		"client": clientName,
		"brands": brands,
		"scopes": scopes,
	}
	if err := conn.Call(ctx, "client.token.create", params, &raw); err != nil {
		return nil, "", err
	}
	resp := map[string]any{}
	if len(raw) > 0 {
		dec := json.NewDecoder(bytes.NewReader(raw))
		dec.UseNumber()
		if err := dec.Decode(&resp); err != nil {
			return nil, "", fmt.Errorf("parse client.token.create response: %w", err)
		}
	}
	return resp, extractRawToken(resp), nil
}

func runClientTokenCommand(ctx context.Context, sub string, args []string, o options, out io.Writer, seenTokens *[]string) error {
	fs := flag.NewFlagSet("client-token "+sub, flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	fs.Usage = func() {}
	o.flags(fs)
	printHelp := func() {
		fmt.Fprintf(out, "Usage of client-token %s:\n", sub)
		fs.SetOutput(out)
		fs.PrintDefaults()
		fs.SetOutput(io.Discard)
	}

	switch sub {
	case "create":
		clientFlag := fs.String("client", "", "Client name (optional if passed as positional argument)")
		var brandsFlag csvListFlag
		fs.Var(&brandsFlag, "brands", "Comma-separated or repeated allowed brand slugs (required, e.g. dealpanic or *)")
		var scopesFlag csvListFlag
		fs.Var(&scopesFlag, "scopes", "Comma-separated or repeated scopes (default session)")
		tokenOut := fs.String("token-out", "", "Write raw token atomically to file (mode 0600, refuses symlinks)")
		if err := parseFlagsWithOptions(fs, args, &o); err != nil {
			if errors.Is(err, flag.ErrHelp) {
				printHelp()
			}
			return usageOrInvalidParams(err)
		}
		rememberOptionTokens(o, seenTokens)

		clientName := strings.TrimSpace(*clientFlag)
		if clientName == "" && fs.NArg() > 0 {
			clientName = strings.TrimSpace(fs.Arg(0))
		}
		if clientName == "" {
			return invalidParamsError(errors.New("client-token create requires <client-name> or --client <name>"))
		}
		if len(brandsFlag.values) == 0 {
			return invalidParamsError(errors.New("client-token create requires --brands"))
		}
		scopes := scopesFlag.values
		if len(scopes) == 0 {
			scopes = []string{"session"}
		}

		mgmtTok, err := resolveManagementToken(o)
		if err != nil {
			return err
		}
		appendSeenToken(seenTokens, nil, mgmtTok)

		conn, err := client.Connect(ctx, o.target, mgmtTok)
		if err != nil {
			return err
		}
		defer conn.Close()

		resp, rawToken, err := createClientTokenOnConn(ctx, conn, clientName, brandsFlag.values, scopes)
		if err != nil {
			return err
		}
		if !o.showToken && rawToken != "" {
			appendSeenToken(seenTokens, nil, rawToken)
		}

		tokenOutPath := strings.TrimSpace(*tokenOut)
		if tokenOutPath != "" {
			if rawToken == "" {
				return errors.New("client.token.create response did not include a token for --token-out")
			}
			if err := writeDaemonFileAtomic(tokenOutPath, []byte(rawToken+"\n"), 0o600); err != nil {
				return err
			}
			resp["token_out"] = tokenOutPath
		}
		if _, ok := resp["client"]; !ok {
			resp["client"] = clientName
		}
		if _, ok := resp["brands"]; !ok {
			resp["brands"] = brandsFlag.values
		}
		if _, ok := resp["scopes"]; !ok {
			resp["scopes"] = scopes
		}
		if !o.showToken {
			redactClientTokenMap(resp)
		}
		return printScrubbedJSON(out, resp, o.compact, seenTokens)

	case "list":
		if err := parseFlagsWithOptions(fs, args, &o); err != nil {
			if errors.Is(err, flag.ErrHelp) {
				printHelp()
			}
			return usageOrInvalidParams(err)
		}
		rememberOptionTokens(o, seenTokens)
		if fs.NArg() != 0 {
			return invalidParamsError(errors.New("client-token list takes no positional arguments"))
		}

		mgmtTok, err := resolveManagementToken(o)
		if err != nil {
			return err
		}
		appendSeenToken(seenTokens, nil, mgmtTok)

		conn, err := client.Connect(ctx, o.target, mgmtTok)
		if err != nil {
			return err
		}
		defer conn.Close()

		var raw json.RawMessage
		if err := conn.Call(ctx, "client.token.list", map[string]any{}, &raw); err != nil {
			return err
		}
		resp := map[string]any{}
		if len(raw) > 0 {
			dec := json.NewDecoder(bytes.NewReader(raw))
			dec.UseNumber()
			if err := dec.Decode(&resp); err != nil {
				return fmt.Errorf("parse client.token.list response: %w", err)
			}
		}
		entries := extractClientTokenList(resp)
		for _, item := range entries {
			if tok := extractRawToken(item); tok != "" {
				appendSeenToken(seenTokens, nil, tok)
			}
			redactClientTokenMap(item)
		}
		if o.compact {
			return printScrubbedJSON(out, resp, true, seenTokens)
		}
		if len(entries) == 0 {
			fmt.Fprintln(out, "No client tokens configured.")
			return nil
		}
		tokens := snapshotSeenTokens(seenTokens, nil)
		tw := tabwriter.NewWriter(out, 0, 2, 2, ' ', 0)
		fmt.Fprintln(tw, "CLIENT\tBRANDS\tSCOPES\tTOKEN_FILE")
		for _, item := range entries {
			name, _ := item["client"].(string)
			if name == "" {
				name, _ = item["name"].(string)
			}
			brands := strings.Join(stringSliceFromAny(item["brands"]), ",")
			scopes := strings.Join(stringSliceFromAny(item["scopes"]), ",")
			tokFile, _ := item["token_file"].(string)
			if tokFile == "" {
				tokFile = "-"
			}
			fmt.Fprintf(tw, "%s\t%s\t%s\t%s\n",
				scrubTextWithTokens(name, tokens),
				scrubTextWithTokens(brands, tokens),
				scrubTextWithTokens(scopes, tokens),
				scrubTextWithTokens(tokFile, tokens),
			)
		}
		return tw.Flush()

	case "revoke":
		clientFlag := fs.String("client", "", "Client name to revoke (optional if passed as positional argument)")
		if err := parseFlagsWithOptions(fs, args, &o); err != nil {
			if errors.Is(err, flag.ErrHelp) {
				printHelp()
			}
			return usageOrInvalidParams(err)
		}
		rememberOptionTokens(o, seenTokens)

		clientName := strings.TrimSpace(*clientFlag)
		if clientName == "" && fs.NArg() > 0 {
			clientName = strings.TrimSpace(fs.Arg(0))
		}
		if clientName == "" {
			return invalidParamsError(errors.New("client-token revoke requires <client-name> or --client <name>"))
		}
		return callManagementRPC(ctx, o, "client.token.revoke", map[string]any{"client": clientName}, out, seenTokens)
	}
	return invalidParamsError(fmt.Errorf("unknown client-token subcommand %q", sub))
}

func extractClientTokenList(resp map[string]any) []map[string]any {
	for _, key := range []string{"tokens", "clients", "items"} {
		rawList, ok := resp[key].([]any)
		if !ok {
			continue
		}
		out := make([]map[string]any, 0, len(rawList))
		for _, item := range rawList {
			if m, ok := item.(map[string]any); ok {
				out = append(out, m)
			}
		}
		return out
	}
	return nil
}

type chromeImportTarget struct {
	sourceDir string
	brand     string
}

type chromeImportResult struct {
	Brand         string   `json:"brand"`
	Source        string   `json:"source"`
	OK            bool     `json:"ok"`
	Cookies       int      `json:"cookies"`
	Storage       int      `json:"storage"`
	IDB           int      `json:"idb"`
	Bookmarks     int      `json:"bookmarks"`
	Domains       int      `json:"domains"`
	Warnings      []string `json:"warnings,omitempty"`
	Error         string   `json:"error,omitempty"`
	TokenFile     string   `json:"token_file,omitempty"`
	BotConfigFile string   `json:"bot_config_file,omitempty"`
}

type chromeImportReport struct {
	OK          bool                 `json:"ok"`
	DryRun      bool                 `json:"dry_run"`
	Total       int                  `json:"total"`
	Succeeded   int                  `json:"succeeded"`
	Failed      int                  `json:"failed"`
	SkippedDirs []string             `json:"skipped_dirs"`
	Results     []chromeImportResult `json:"results"`
}

func runBrandImportChrome(ctx context.Context, args []string, o options, out io.Writer, seenTokens *[]string) error {
	fs := flag.NewFlagSet("brand import-chrome", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	fs.Usage = func() {}
	o.flags(fs)
	printHelp := func() {
		fmt.Fprintln(out, "Usage of brand import-chrome:")
		fs.SetOutput(out)
		fs.PrintDefaults()
		fs.SetOutput(io.Discard)
	}

	source := fs.String("source", "", "Path to a single Chrome profile directory")
	batchDir := fs.String("batch-dir", "", "Parent directory containing Chrome profile subdirectories")
	profileSubdir := fs.String("profile-subdir", "Default", "Chrome profile subdirectory inside each source directory")
	includeDomains := fs.String("include-domains", "", "Comma-separated domain allowlist to import")
	excludeDomains := fs.String("exclude-domains", "", "Comma-separated domain denylist to skip")
	skipTrackers := fs.Bool("skip-trackers", false, "Skip known tracker domains during import")
	overwrite := fs.Bool("overwrite", false, "Overwrite existing brand data")
	ackRaw := fs.String("provenance-ack", "", "JSON provenance_ack object for an existing VPN-routed brand")
	noEnableAgent := fs.Bool("no-enable-agent", false, "Do not enable agent access on imported brand")
	noPersistSession := fs.Bool("no-persist-session-cookies", false, "Do not convert session cookies to persistent cookies")
	navigateAllow := fs.String("navigate-allow", "*", "Comma-separated navigate_allow patterns for imported brand")
	noBookmarks := fs.Bool("no-bookmarks", false, "Skip importing bookmarks")
	noHistory := fs.Bool("no-history", false, "Skip importing history")
	noLogins := fs.Bool("no-logins", false, "Skip importing saved logins")
	noStorage := fs.Bool("no-storage", false, "Skip importing localStorage and IndexedDB")
	dryRun := fs.Bool("dry-run", false, "Preview import without modifying state or writing token/config files")
	stripSuffix := fs.String("strip-suffix", "-chrome", "Directory suffix stripped when deriving brand slugs")
	emitTokensDir := fs.String("emit-tokens-dir", "", "Directory to write per-brand <slug>.token files (mode 0600)")
	emitBotConfig := fs.String("emit-bot-config", "", "Directory to write per-brand <slug>.mcp.json config files")

	if err := parseFlagsWithOptions(fs, args, &o); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			printHelp()
		}
		return usageOrInvalidParams(err)
	}
	rememberOptionTokens(o, seenTokens)
	navigateAllowExplicit := false
	fs.Visit(func(f *flag.Flag) {
		if f.Name == "navigate-allow" {
			navigateAllowExplicit = true
		}
	})

	if o.brand != "" {
		if _, err := validateArtifactSlug(o.brand); err != nil {
			return err
		}
	}
	srcVal := strings.TrimSpace(*source)
	batchVal := strings.TrimSpace(*batchDir)
	if srcVal != "" && batchVal != "" {
		return invalidParamsError(errors.New("brand import-chrome: --source and --batch-dir are mutually exclusive"))
	}
	if srcVal == "" && batchVal == "" {
		return invalidParamsError(errors.New("brand import-chrome requires --source <dir> or --batch-dir <dir>"))
	}
	ack, err := parseJSONObjectFlag(*ackRaw)
	if err != nil {
		return invalidParamsError(fmt.Errorf("brand import-chrome --provenance-ack: %w", err))
	}

	targets := make([]chromeImportTarget, 0)
	skippedDirs := make([]string, 0)

	if srcVal != "" {
		info, err := os.Stat(srcVal)
		if err != nil {
			return invalidParamsError(fmt.Errorf("brand import-chrome --source: %w", err))
		}
		if !info.IsDir() {
			return invalidParamsError(fmt.Errorf("brand import-chrome --source is not a directory: %s", srcVal))
		}
		brandSlug := o.brand
		if brandSlug == "" {
			brandSlug, err = validateArtifactSlug(normalizeBrandSlug(filepath.Base(filepath.Clean(srcVal)), *stripSuffix))
			if err != nil {
				return err
			}
		}
		targets = append(targets, chromeImportTarget{
			sourceDir: cleanAbsPath(srcVal),
			brand:     brandSlug,
		})
	} else {
		info, err := os.Stat(batchVal)
		if err != nil {
			return invalidParamsError(fmt.Errorf("brand import-chrome --batch-dir: %w", err))
		}
		if !info.IsDir() {
			return invalidParamsError(fmt.Errorf("brand import-chrome --batch-dir is not a directory: %s", batchVal))
		}
		entries, err := os.ReadDir(batchVal)
		if err != nil {
			return invalidParamsError(fmt.Errorf("read --batch-dir: %w", err))
		}
		seenSlugs := make(map[string]string)
		for _, entry := range entries {
			name := entry.Name()
			if strings.HasPrefix(name, ".") {
				continue
			}
			subDir := filepath.Join(batchVal, name)
			subInfo, serr := os.Stat(subDir)
			if serr != nil || !subInfo.IsDir() {
				continue
			}
			if !looksLikeChromeProfileDir(subDir, *profileSubdir) {
				skippedDirs = append(skippedDirs, name)
				continue
			}
			slug := normalizeBrandSlug(name, *stripSuffix)
			if slug == "" {
				skippedDirs = append(skippedDirs, name)
				continue
			}
			if _, err := validateArtifactSlug(slug); err != nil {
				return err
			}
			if prev, dup := seenSlugs[slug]; dup {
				return invalidParamsError(fmt.Errorf("duplicate derived brand slug %q for directories %q and %q", slug, prev, name))
			}
			seenSlugs[slug] = name
			targets = append(targets, chromeImportTarget{
				sourceDir: cleanAbsPath(subDir),
				brand:     slug,
			})
		}
	}

	var tokensDir, botConfigDir string
	if !*dryRun {
		if d := strings.TrimSpace(*emitTokensDir); d != "" {
			absDir, err := ensureDaemonPrivateDir(d)
			if err != nil {
				return err
			}
			tokensDir = absDir
		}
		if d := strings.TrimSpace(*emitBotConfig); d != "" {
			absDir, err := ensureDaemonPrivateDir(d)
			if err != nil {
				return err
			}
			botConfigDir = absDir
		}
	}

	mgmtTok, err := resolveManagementToken(o)
	if err != nil {
		return err
	}
	appendSeenToken(seenTokens, nil, mgmtTok)

	conn, err := client.Connect(ctx, o.target, mgmtTok)
	if err != nil {
		return err
	}
	defer conn.Close()

	incList := splitCSV(*includeDomains)
	excList := splitCSV(*excludeDomains)
	navList := splitCSV(*navigateAllow)

	results := make([]chromeImportResult, 0, len(targets))
	succeeded := 0
	failed := 0

	for _, item := range targets {
		params := map[string]any{
			"source_path":             item.sourceDir,
			"brand_name":              item.brand,
			"profile_subdir":          *profileSubdir,
			"skip_trackers":           *skipTrackers,
			"overwrite":               *overwrite,
			"enable_agent":            !*noEnableAgent,
			"persist_session_cookies": !*noPersistSession,
			"import_bookmarks":        !*noBookmarks,
			"import_history":          !*noHistory,
			"import_logins":           !*noLogins,
			"import_storage":          !*noStorage,
			"dry_run":                 *dryRun,
		}
		if ack != nil {
			params["provenance_ack"] = ack
		}
		if len(incList) > 0 {
			params["include_domains"] = incList
		}
		if len(excList) > 0 {
			params["exclude_domains"] = excList
		}
		if navigateAllowExplicit {
			params["navigate_allow"] = navList
		}

		res := chromeImportResult{
			Brand:  item.brand,
			Source: item.sourceDir,
		}
		var raw json.RawMessage
		if err := conn.Call(ctx, "brand.import_chrome", params, &raw); err != nil {
			res.OK = false
			res.Error = scrubTextWithTokens(err.Error(), snapshotSeenTokens(seenTokens, nil))
			failed++
			results = append(results, res)
			continue
		}

		parsed := map[string]any{}
		if len(raw) > 0 {
			dec := json.NewDecoder(bytes.NewReader(raw))
			dec.UseNumber()
			_ = dec.Decode(&parsed)
		}
		res.OK = true
		if okVal, hasOK := parsed["ok"].(bool); hasOK && !okVal {
			res.OK = false
			if errStr, _ := parsed["error"].(string); errStr != "" {
				res.Error = scrubTextWithTokens(errStr, snapshotSeenTokens(seenTokens, nil))
			} else {
				res.Error = "brand.import_chrome reported ok=false"
			}
		}
		populateChromeImportCounts(&res, parsed)

		if res.OK && !*dryRun {
			if tokensDir != "" {
				_, rawToken, tokErr := createClientTokenOnConn(ctx, conn, item.brand, []string{item.brand}, []string{"session"})
				if rawToken != "" {
					appendSeenToken(seenTokens, nil, rawToken)
				}
				if tokErr != nil {
					res.OK = false
					res.Error = scrubTextWithTokens("create client token: "+tokErr.Error(), snapshotSeenTokens(seenTokens, nil))
				} else if rawToken == "" {
					res.OK = false
					res.Error = "client.token.create returned an empty token"
				} else {
					tokPath, err := safeJoinInDir(tokensDir, item.brand+".token")
					if err != nil {
						return err
					}
					if werr := writeDaemonFileAtomic(tokPath, []byte(rawToken+"\n"), 0o600); werr != nil {
						res.OK = false
						res.Error = scrubTextWithTokens("write token file: "+werr.Error(), snapshotSeenTokens(seenTokens, nil))
					} else {
						res.TokenFile = tokPath
					}
				}
			}
			if res.OK && botConfigDir != "" {
				cfgPath, err := safeJoinInDir(botConfigDir, item.brand+".mcp.json")
				if err != nil {
					return err
				}
				mcpCfg := buildBotMCPConfig(botMCPConfigOptions{
					Brand:     item.brand,
					Toolset:   "browse",
					Instance:  o.target.Instance,
					SocketDir: o.target.SocketDir,
					TokenFile: res.TokenFile,
				})
				if werr := writeJSONFileAtomic(cfgPath, mcpCfg, 0o600, seenTokens); werr != nil {
					res.OK = false
					res.Error = scrubTextWithTokens("write bot config: "+werr.Error(), snapshotSeenTokens(seenTokens, nil))
				} else {
					res.BotConfigFile = cfgPath
				}
			}
		}

		if res.OK {
			succeeded++
		} else {
			failed++
		}
		results = append(results, res)
	}

	report := chromeImportReport{
		OK:          failed == 0,
		DryRun:      *dryRun,
		Total:       len(results),
		Succeeded:   succeeded,
		Failed:      failed,
		SkippedDirs: skippedDirs,
		Results:     results,
	}
	if o.compact {
		return printScrubbedJSON(out, report, true, seenTokens)
	}

	tokens := snapshotSeenTokens(seenTokens, nil)
	tw := tabwriter.NewWriter(out, 0, 2, 2, ' ', 0)
	fmt.Fprintln(tw, "BRAND\tCOOKIES\tSTORAGE\tIDB\tBOOKMARKS\tDOMAINS\tWARNINGS/ERROR")
	for _, r := range results {
		statusNote := "-"
		if r.Error != "" {
			statusNote = "ERROR: " + scrubTextWithTokens(r.Error, tokens)
		} else if len(r.Warnings) > 0 {
			statusNote = scrubTextWithTokens(strings.Join(r.Warnings, "; "), tokens)
		}
		fmt.Fprintf(tw, "%s\t%d\t%d\t%d\t%d\t%d\t%s\n",
			scrubTextWithTokens(r.Brand, tokens), r.Cookies, r.Storage, r.IDB, r.Bookmarks, r.Domains, statusNote)
	}
	if err := tw.Flush(); err != nil {
		return err
	}
	fmt.Fprintf(out, "Summary: total=%d succeeded=%d failed=%d skipped_dirs=%d dry_run=%v\n",
		report.Total, report.Succeeded, report.Failed, len(report.SkippedDirs), report.DryRun)
	return nil
}

func populateChromeImportCounts(res *chromeImportResult, parsed map[string]any) {
	sources := []map[string]any{parsed}
	for _, nestedKey := range []string{"counts", "summary", "imported"} {
		if m, ok := parsed[nestedKey].(map[string]any); ok {
			sources = append(sources, m)
		}
	}
	lookupInt := func(keys ...string) int {
		for _, src := range sources {
			for _, k := range keys {
				if n, ok := intFromAny(src[k]); ok {
					return n
				}
			}
		}
		return 0
	}
	nestedCount := func(sections []string, fields ...string) (int, bool) {
		for _, section := range sections {
			m, _ := parsed[section].(map[string]any)
			for _, field := range fields {
				if n, ok := intFromAny(m[field]); ok {
					return n, true
				}
			}
		}
		return 0, false
	}
	var ok bool
	if res.Cookies, ok = nestedCount([]string{"cookies"}, "imported"); !ok {
		res.Cookies = lookupInt("cookies", "cookies_imported", "cookie_count")
	}
	if res.Storage, ok = nestedCount([]string{"localStorage", "local_storage"}, "keys", "origins"); !ok {
		res.Storage = lookupInt("storage", "storage_entries", "local_storage", "storage_imported", "local_storage_entries")
	}
	if res.IDB, ok = nestedCount([]string{"indexedDB", "indexed_db"}, "records", "databases"); !ok {
		res.IDB = lookupInt("idb", "indexeddb", "indexeddb_databases", "idb_imported", "indexed_db")
	}
	if res.Bookmarks, ok = nestedCount([]string{"bookmarks"}, "imported"); !ok {
		res.Bookmarks = lookupInt("bookmarks", "bookmarks_imported", "bookmark_count")
	}

	domainsFound := false
	cookies, _ := parsed["cookies"].(map[string]any)
	for _, src := range append([]map[string]any{parsed, cookies}, sources[1:]...) {
		if v, exists := src["domains"]; exists {
			if n, ok := intFromAny(v); ok {
				res.Domains = n
				domainsFound = true
				break
			}
			if list := stringSliceFromAny(v); list != nil {
				res.Domains = len(list)
				domainsFound = true
				break
			}
		}
	}
	if !domainsFound {
		res.Domains = lookupInt("domain_count", "domains_count")
	}
	if warnings := stringSliceFromAny(parsed["warnings"]); len(warnings) > 0 {
		res.Warnings = warnings
	}
}

type sessionTargetEntry struct {
	Site  string `json:"site"`
	URL   string `json:"url"`
	Brand string `json:"brand,omitempty"`
}

type sessionCheckWorkItem struct {
	Brand string
	Site  string
	URL   string
}

type sessionCheckItem struct {
	Brand      string `json:"brand"`
	Site       string `json:"site"`
	URL        string `json:"url"`
	FinalURL   string `json:"final_url,omitempty"`
	Status     string `json:"status"`
	Reason     string `json:"reason,omitempty"`
	DurationMS int64  `json:"duration_ms"`
}

type sessionCheckTotals struct {
	Total      int `json:"total"`
	Pass       int `json:"pass"`
	NeedsLogin int `json:"needs_login"`
	Captcha    int `json:"captcha"`
	Error      int `json:"error"`
}

type sessionCheckReport struct {
	OK          bool               `json:"ok"`
	CheckedAt   string             `json:"checked_at"`
	Concurrency int                `json:"concurrency"`
	Totals      sessionCheckTotals `json:"totals"`
	Results     []sessionCheckItem `json:"results"`
}

func socialPresetTargets() []sessionTargetEntry {
	return []sessionTargetEntry{
		{Site: "google", URL: "https://myaccount.google.com/"},
		{Site: "youtube", URL: "https://www.youtube.com/"},
		{Site: "x", URL: "https://x.com/home"},
		{Site: "facebook", URL: "https://www.facebook.com/"},
		{Site: "linkedin", URL: "https://www.linkedin.com/feed/"},
		{Site: "instagram", URL: "https://www.instagram.com/"},
		{Site: "github", URL: "https://github.com/"},
		{Site: "gitbook", URL: "https://app.gitbook.com/"},
	}
}

func parseTargetsFile(path string) (defaultTargets []sessionTargetEntry, brandTargets map[string][]sessionTargetEntry, err error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, nil, fmt.Errorf("read --targets %s: %w", path, err)
	}
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		return nil, nil, fmt.Errorf("--targets file %s is empty", path)
	}
	brandTargets = make(map[string][]sessionTargetEntry)
	if trimmed[0] == '[' {
		var list []sessionTargetEntry
		if err := json.Unmarshal(trimmed, &list); err != nil {
			return nil, nil, fmt.Errorf("parse --targets array %s: %w", path, err)
		}
		for i, entry := range list {
			entry.Site = strings.TrimSpace(entry.Site)
			entry.URL = strings.TrimSpace(entry.URL)
			entry.Brand = strings.TrimSpace(entry.Brand)
			if entry.URL == "" {
				return nil, nil, fmt.Errorf("--targets entry %d missing url", i+1)
			}
			if entry.Site == "" {
				entry.Site = siteLabelFromURL(entry.URL)
			}
			if entry.Brand != "" {
				brandTargets[entry.Brand] = append(brandTargets[entry.Brand], entry)
			} else {
				defaultTargets = append(defaultTargets, entry)
			}
		}
		return defaultTargets, brandTargets, nil
	}
	var doc struct {
		Default []sessionTargetEntry            `json:"default"`
		Brands  map[string][]sessionTargetEntry `json:"brands"`
	}
	if err := json.Unmarshal(trimmed, &doc); err != nil {
		return nil, nil, fmt.Errorf("parse --targets object %s: %w", path, err)
	}
	for i, entry := range doc.Default {
		entry.Site = strings.TrimSpace(entry.Site)
		entry.URL = strings.TrimSpace(entry.URL)
		if entry.URL == "" {
			return nil, nil, fmt.Errorf("--targets default entry %d missing url", i+1)
		}
		if entry.Site == "" {
			entry.Site = siteLabelFromURL(entry.URL)
		}
		defaultTargets = append(defaultTargets, entry)
	}
	for brand, entries := range doc.Brands {
		b := strings.TrimSpace(brand)
		if b == "" {
			continue
		}
		for i, entry := range entries {
			entry.Site = strings.TrimSpace(entry.Site)
			entry.URL = strings.TrimSpace(entry.URL)
			entry.Brand = b
			if entry.URL == "" {
				return nil, nil, fmt.Errorf("--targets brands[%q] entry %d missing url", b, i+1)
			}
			if entry.Site == "" {
				entry.Site = siteLabelFromURL(entry.URL)
			}
			brandTargets[b] = append(brandTargets[b], entry)
		}
	}
	return defaultTargets, brandTargets, nil
}

func siteLabelFromURL(rawURL string) string {
	if u, err := url.Parse(strings.TrimSpace(rawURL)); err == nil && u.Hostname() != "" {
		return strings.TrimPrefix(strings.ToLower(u.Hostname()), "www.")
	}
	return strings.TrimSpace(rawURL)
}

func runBrandCheckSessions(ctx context.Context, args []string, o options, out io.Writer, seenTokens *[]string) error {
	fs := flag.NewFlagSet("brand check-sessions", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	fs.Usage = func() {}
	o.flags(fs)
	printHelp := func() {
		fmt.Fprintln(out, "Usage of brand check-sessions:")
		fs.SetOutput(out)
		fs.PrintDefaults()
		fs.SetOutput(io.Discard)
	}

	var brandsFlag csvListFlag
	fs.Var(&brandsFlag, "brands", "Comma-separated or repeated brand slugs to check")
	allBrands := fs.Bool("all", false, "Check all brands returned by brands.list")
	targetsFile := fs.String("targets", "", "Path to JSON targets file (array or {default, brands} object)")
	var siteFlags multiStringFlag
	fs.Var(&siteFlags, "site", "Repeatable target site in <name>=<url> format")
	preset := fs.String("preset", "", "Built-in target preset (supported: social)")
	concurrency := fs.Int("concurrency", 4, "Maximum concurrent brands (1 to 16)")
	timeout := fs.Duration("timeout", 20*time.Second, "Timeout per session check")
	outReport := fs.String("out-report", "", "Write atomic JSON report to path (mode 0600)")

	if err := parseFlagsWithOptions(fs, args, &o); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			printHelp()
		}
		return usageOrInvalidParams(err)
	}
	rememberOptionTokens(o, seenTokens)

	if *concurrency <= 0 {
		return invalidParamsError(errors.New("brand check-sessions --concurrency must be positive"))
	}
	maxConc := *concurrency
	if maxConc > 16 {
		maxConc = 16
	}
	if *timeout <= 0 {
		return invalidParamsError(errors.New("brand check-sessions --timeout must be positive"))
	}

	var defaultTargets []sessionTargetEntry
	brandSpecific := make(map[string][]sessionTargetEntry)

	if p := strings.TrimSpace(*preset); p != "" {
		switch strings.ToLower(p) {
		case "social":
			defaultTargets = append(defaultTargets, socialPresetTargets()...)
		default:
			return invalidParamsError(fmt.Errorf("unknown --preset %q (supported: social)", p))
		}
	}
	for _, spec := range siteFlags.values {
		siteName, siteURL, ok := strings.Cut(spec, "=")
		siteName = strings.TrimSpace(siteName)
		siteURL = strings.TrimSpace(siteURL)
		if !ok || siteName == "" || siteURL == "" {
			return invalidParamsError(fmt.Errorf("invalid --site %q (expected <name>=<url>)", spec))
		}
		defaultTargets = append(defaultTargets, sessionTargetEntry{Site: siteName, URL: siteURL})
	}
	if tf := strings.TrimSpace(*targetsFile); tf != "" {
		fileDefault, fileByBrand, err := parseTargetsFile(tf)
		if err != nil {
			return invalidParamsError(err)
		}
		defaultTargets = append(defaultTargets, fileDefault...)
		for b, list := range fileByBrand {
			brandSpecific[b] = append(brandSpecific[b], list...)
		}
	}

	connectToken, err := resolveSessionOrManagementToken(o, seenTokens)
	if err != nil {
		return err
	}

	selectedBrands := make([]string, 0)
	selectedSet := make(map[string]bool)
	addBrand := func(b string) {
		b = strings.TrimSpace(b)
		if b == "" {
			return
		}
		lower := strings.ToLower(b)
		if !selectedSet[lower] {
			selectedSet[lower] = true
			selectedBrands = append(selectedBrands, b)
		}
	}
	if strings.TrimSpace(o.brand) != "" {
		addBrand(o.brand)
	}
	for _, b := range brandsFlag.values {
		addBrand(b)
	}
	if *allBrands {
		listConn, err := client.Connect(ctx, o.target, connectToken)
		if err != nil {
			return err
		}
		allSlugs, err := fetchAllBrandSlugs(ctx, listConn)
		listConn.Close()
		if err != nil {
			return err
		}
		for _, slug := range allSlugs {
			addBrand(slug)
		}
	}
	brandKeys := make([]string, 0, len(brandSpecific))
	for b := range brandSpecific {
		brandKeys = append(brandKeys, b)
	}
	sort.Strings(brandKeys)
	if len(selectedBrands) == 0 {
		for _, b := range brandKeys {
			addBrand(b)
		}
	}
	if len(selectedBrands) == 0 {
		return invalidParamsError(errors.New("brand check-sessions requires --brands, --all, or brand-scoped entries in --targets"))
	}

	var workItems []sessionCheckWorkItem
	var brandRanges [][2]int
	seenWork := make(map[string]bool)
	appendWork := func(brand, site, targetURL string) {
		key := strings.ToLower(brand) + "\x00" + strings.ToLower(site) + "\x00" + targetURL
		if seenWork[key] {
			return
		}
		seenWork[key] = true
		workItems = append(workItems, sessionCheckWorkItem{
			Brand: brand,
			Site:  site,
			URL:   targetURL,
		})
	}
	for _, brand := range selectedBrands {
		first := len(workItems)
		for _, t := range defaultTargets {
			appendWork(brand, t.Site, t.URL)
		}
		for _, bKey := range brandKeys {
			if strings.EqualFold(bKey, brand) {
				for _, t := range brandSpecific[bKey] {
					appendWork(brand, t.Site, t.URL)
				}
			}
		}
		if first < len(workItems) {
			brandRanges = append(brandRanges, [2]int{first, len(workItems)})
		}
	}
	if len(workItems) == 0 {
		return invalidParamsError(errors.New("brand check-sessions requires at least one target via --targets, --site, or --preset"))
	}

	results := make([]sessionCheckItem, len(workItems))
	sem := make(chan struct{}, maxConc)
	var wg sync.WaitGroup
	var tokensMu sync.Mutex

	// Each brand owns a disjoint range in input order and one session.
	for _, bounds := range brandRanges {
		wg.Add(1)
		sem <- struct{}{}
		go func(first, end int) {
			defer wg.Done()
			defer func() { <-sem }()
			runBrandSessionChecks(ctx, o.target, connectToken, workItems[first:end], results[first:end], *timeout, seenTokens, &tokensMu)
		}(bounds[0], bounds[1])
	}
	wg.Wait()

	var totals sessionCheckTotals
	totals.Total = len(results)
	for _, r := range results {
		switch r.Status {
		case "PASS":
			totals.Pass++
		case "NEEDS_LOGIN":
			totals.NeedsLogin++
		case "CAPTCHA":
			totals.Captcha++
		default:
			totals.Error++
		}
	}

	report := sessionCheckReport{
		OK:          totals.NeedsLogin == 0 && totals.Captcha == 0 && totals.Error == 0,
		CheckedAt:   time.Now().UTC().Format(time.RFC3339),
		Concurrency: maxConc,
		Totals:      totals,
		Results:     results,
	}

	if rp := strings.TrimSpace(*outReport); rp != "" {
		if err := writeJSONFileAtomic(rp, report, 0o600, seenTokens); err != nil {
			return err
		}
	}
	if o.compact {
		return printScrubbedJSON(out, report, true, seenTokens)
	}

	tokens := snapshotSeenTokens(seenTokens, &tokensMu)
	tw := tabwriter.NewWriter(out, 0, 2, 2, ' ', 0)
	fmt.Fprintln(tw, "BRAND\tSITE\tSTATUS\tMS\tREASON")
	for _, r := range results {
		detail := r.Reason
		if r.FinalURL != "" && r.FinalURL != r.URL {
			if detail != "" {
				detail += " (" + r.FinalURL + ")"
			} else {
				detail = r.FinalURL
			}
		}
		fmt.Fprintf(tw, "%s\t%s\t%s\t%d\t%s\n",
			scrubTextWithTokens(r.Brand, tokens), scrubTextWithTokens(r.Site, tokens), r.Status, r.DurationMS, scrubTextWithTokens(detail, tokens))
	}
	if err := tw.Flush(); err != nil {
		return err
	}
	fmt.Fprintf(out, "Totals: total=%d PASS=%d NEEDS_LOGIN=%d CAPTCHA=%d ERROR=%d\n",
		totals.Total, totals.Pass, totals.NeedsLogin, totals.Captcha, totals.Error)
	return nil
}

func runBrandSessionChecks(
	ctx context.Context, target client.Target, connectToken string,
	items []sessionCheckWorkItem, results []sessionCheckItem,
	timeout time.Duration, seenTokens *[]string, tokensMu *sync.Mutex,
) {
	start := time.Now()
	fail := func(msg string) {
		reason := scrubTextWithTokens(msg, snapshotSeenTokens(seenTokens, tokensMu))
		elapsed := time.Since(start).Milliseconds()
		for i, item := range items {
			results[i] = sessionCheckItem{Brand: item.Brand, Site: item.Site, URL: item.URL,
				Status: "ERROR", Reason: reason, DurationMS: elapsed}
		}
	}

	startCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	conn, err := client.Connect(startCtx, target, connectToken)
	if err != nil {
		fail(err.Error())
		return
	}
	defer conn.Close()

	var session browser.SessionHandle
	if err := conn.Call(startCtx, "session.start", map[string]any{
		"brand":        items[0].Brand,
		"capabilities": []string{"read"},
	}, &session); err != nil {
		fail("session.start: " + err.Error())
		return
	}
	cancel()
	appendSeenToken(seenTokens, tokensMu, session.Token)
	if session.ID == "" {
		fail("session.start returned empty session_id")
		return
	}
	defer cleanupSessionResource(conn, session, "")
	tokens := snapshotSeenTokens(seenTokens, tokensMu)
	for i, item := range items {
		results[i] = runSingleSessionCheck(ctx, conn, session, item, timeout, tokens)
	}
}

// Cleanup must still run after a site timeout or parent cancellation.
func cleanupSessionResource(conn *client.Client, session browser.SessionHandle, tabID string) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	method := "session.stop"
	params := map[string]any{"session_id": session.ID}
	if tabID != "" {
		method = "tab.close"
		params["tab_id"] = tabID
	}
	if session.Token != "" {
		params["session_token"] = session.Token
	}
	_ = conn.Call(ctx, method, params, nil)
}

func runSingleSessionCheck(
	parentCtx context.Context, conn *client.Client, session browser.SessionHandle,
	item sessionCheckWorkItem, timeout time.Duration, tokens []string,
) (res sessionCheckItem) {
	start := time.Now()
	res = sessionCheckItem{Brand: item.Brand, Site: item.Site, URL: item.URL, Status: "ERROR"}
	defer func() {
		res.DurationMS = time.Since(start).Milliseconds()
		res.Reason = scrubTextWithTokens(res.Reason, tokens)
		res.FinalURL = scrubTextWithTokens(res.FinalURL, tokens)
	}()

	checkCtx, cancel := context.WithTimeout(parentCtx, timeout)
	defer cancel()
	openParams := map[string]any{
		"session_id": session.ID,
		"url":        item.URL,
		"wait_until": "domcontentloaded",
		"background": true,
	}
	if session.Token != "" {
		openParams["session_token"] = session.Token
	}
	var opened map[string]any
	if err := conn.Call(checkCtx, "tab.open", openParams, &opened); err != nil {
		res.Reason = "tab.open: " + err.Error()
		return res
	}
	tabID := firstMapString(opened, "tab_id", "id")
	if tabID != "" {
		defer cleanupSessionResource(conn, session, tabID)
	}

	httpStatus, ok := intFromAny(opened["http_status"])
	if !ok {
		httpStatus, _ = intFromAny(opened["status"])
	}
	netError := firstMapString(opened, "net_error")
	switch {
	case netError != "":
		res.Reason = "tab.open: " + netError
	case httpStatus >= 500:
		res.Reason = fmt.Sprintf("tab.open: HTTP %d", httpStatus)
	case httpStatus == 401:
		res.Status, res.Reason = "NEEDS_LOGIN", "HTTP 401"
	case strings.EqualFold(firstMapString(opened, "outcome"), "error"):
		res.Reason = firstMapString(opened, "error_message", "error")
		if res.Reason == "" {
			res.Reason = "tab.open: navigation failed"
		}
	case tabID == "":
		res.Reason = "tab.open returned empty tab_id"
	}
	if res.Reason != "" {
		return res
	}

	obsParams := map[string]any{
		"session_id": session.ID,
		"tab_id":     tabID,
		"max_bytes":  2048,
	}
	if session.Token != "" {
		obsParams["session_token"] = session.Token
	}
	var obs map[string]any
	if err := conn.Call(checkCtx, "page.observe", obsParams, &obs); err != nil {
		res.Reason = "page.observe: " + err.Error()
		return res
	}

	res.Status, res.Reason, res.FinalURL = classifySessionObserve(item.URL, obs)
	return res
}

func hasObservationSignal(value any) bool {
	switch v := value.(type) {
	case bool:
		return v
	case string:
		return strings.TrimSpace(v) != ""
	case map[string]any:
		return len(v) > 0
	case []any:
		return len(v) > 0
	case float64:
		return v != 0
	default:
		return false
	}
}

func classifySessionObserve(targetURL string, obs map[string]any) (status, reason, finalURL string) {
	finalURL = strings.TrimSpace(targetURL)
	if obs == nil {
		return "ERROR", "empty page.observe response", finalURL
	}

	// Support optional nested page metadata map if returned by a server.
	pageMap := obs
	if nested, ok := obs["page"].(map[string]any); ok {
		pageMap = nested
	}

	for _, key := range []string{"url", "final_url", "current_url"} {
		if u, ok := pageMap[key].(string); ok && strings.TrimSpace(u) != "" {
			finalURL = strings.TrimSpace(u)
			break
		}
		if u, ok := obs[key].(string); ok && strings.TrimSpace(u) != "" {
			finalURL = strings.TrimSpace(u)
			break
		}
	}

	if errMsg, ok := obs["error"].(string); ok && strings.TrimSpace(errMsg) != "" {
		return "ERROR", strings.TrimSpace(errMsg), finalURL
	}
	lowerFinalURL := strings.ToLower(finalURL)
	if strings.HasPrefix(lowerFinalURL, "about:neterror") || strings.HasPrefix(lowerFinalURL, "chrome-error://") {
		return "ERROR", "browser navigation error page", finalURL
	}

	humanReason := strings.TrimSpace(firstMapString(obs, "human_reason"))
	if humanReason == "" {
		humanReason = strings.TrimSpace(firstMapString(pageMap, "human_reason"))
	}
	if hasObservationSignal(obs["challenge"]) || hasObservationSignal(pageMap["challenge"]) ||
		containsAny(strings.ToLower(humanReason), "captcha", "challenge", "bot", "turnstile") {
		return "CAPTCHA", "captcha or anti-bot challenge detected", finalURL
	}
	if obs["needs_human"] == true || pageMap["needs_human"] == true {
		if humanReason == "" {
			humanReason = "human intervention required"
		}
		return "NEEDS_LOGIN", humanReason, finalURL
	}

	title := ""
	if t, ok := pageMap["title"].(string); ok {
		title = strings.TrimSpace(t)
	} else if t, ok := obs["title"].(string); ok {
		title = strings.TrimSpace(t)
	}
	lowerTitle := strings.ToLower(title)

	var textParts []string
	if title != "" {
		textParts = append(textParts, title)
	}
	for _, key := range []string{"text", "summary", "excerpt", "content", "markdown"} {
		if s, ok := obs[key].(string); ok && strings.TrimSpace(s) != "" {
			textParts = append(textParts, s)
		}
	}
	if headings := stringSliceFromAny(obs["headings"]); len(headings) > 0 {
		textParts = append(textParts, strings.Join(headings, " "))
	}

	hasPasswordInput := false
	hasSignInAction := false
	hasAuthMarker := false

	inspectNode := func(m map[string]any) {
		if m == nil {
			return
		}
		typ := strings.ToLower(strings.TrimSpace(firstMapString(m, "type", "input_type")))
		role := strings.ToLower(strings.TrimSpace(firstMapString(m, "role", "tag")))
		name := strings.ToLower(strings.TrimSpace(firstMapString(m, "name", "id", "label", "placeholder", "text", "aria_label")))
		if typ == "password" || role == "password" {
			hasPasswordInput = true
		}
		if (role == "input" || role == "textbox" || typ == "text") && strings.Contains(name, "password") {
			hasPasswordInput = true
		}
		if name != "" {
			textParts = append(textParts, name)
			if containsAny(name, "sign out", "log out", "logout", "account settings", "my profile", "my account", "new repository", "compose", "notifications") {
				hasAuthMarker = true
			}
			if containsAny(name, "sign in", "log in", "login", "continue with google", "forgot password") {
				hasSignInAction = true
			}
		}
	}

	for _, listKey := range []string{"forms", "inputs", "fields", "actions", "elements", "links", "buttons"} {
		if rawList, ok := obs[listKey].([]any); ok {
			for _, item := range rawList {
				m, ok := item.(map[string]any)
				if !ok {
					continue
				}
				inspectNode(m)
				if nestedFields, ok := m["fields"].([]any); ok {
					for _, nf := range nestedFields {
						if nm, ok := nf.(map[string]any); ok {
							inspectNode(nm)
						}
					}
				}
				if nestedInputs, ok := m["inputs"].([]any); ok {
					for _, ni := range nestedInputs {
						if nm, ok := ni.(map[string]any); ok {
							inspectNode(nm)
						}
					}
				}
			}
		}
	}

	lowerText := strings.ToLower(strings.Join(textParts, " "))

	// 1. CAPTCHA / anti-bot challenge detection.
	if isCaptchaURL(lowerFinalURL) ||
		containsAny(lowerTitle, "captcha", "cf-challenge", "challenge", "recaptcha", "hcaptcha", "turnstile", "verify you are human", "just a moment", "attention required", "are you a robot") ||
		containsAny(lowerText, "verify you are human", "cf-challenge", "recaptcha", "hcaptcha", "turnstile", "complete the captcha", "security challenge", "checking your browser") {
		return "CAPTCHA", "captcha or anti-bot challenge detected", finalURL
	}

	// 2. Auth / login URL detection.
	if hasObservationSignal(obs["login_hints"]) || hasObservationSignal(pageMap["login_hints"]) {
		return "NEEDS_LOGIN", "login hints detected", finalURL
	}
	if isLoginURL(lowerFinalURL) {
		return "NEEDS_LOGIN", "login URL detected", finalURL
	}

	// 3. Authenticated markers check (from title/text too).
	if containsAny(lowerText, "sign out", "log out", "logout", "account settings", "dashboard", "notifications", "inbox", "repositories") {
		hasAuthMarker = true
	}

	// 4. Password input or strong sign-in prompts with no authenticated markers.
	if hasPasswordInput && !hasAuthMarker {
		return "NEEDS_LOGIN", "password input form detected", finalURL
	}
	if !hasAuthMarker && (containsAny(lowerTitle, "sign in", "log in", "login", "sign up or log in") ||
		containsAny(lowerText, "sign in to", "log in to", "enter your password", "forgot password") ||
		(hasSignInAction && containsAny(lowerText, "sign in", "log in", "create account", "password"))) {
		return "NEEDS_LOGIN", "sign-in prompt detected", finalURL
	}

	return "PASS", "session active", finalURL
}

func firstMapString(m map[string]any, keys ...string) string {
	for _, k := range keys {
		if s, ok := m[k].(string); ok && strings.TrimSpace(s) != "" {
			return s
		}
	}
	return ""
}

func containsAny(haystack string, needles ...string) bool {
	for _, n := range needles {
		if strings.Contains(haystack, n) {
			return true
		}
	}
	return false
}

func isCaptchaURL(lowerURL string) bool {
	if containsAny(lowerURL, "captcha", "cf-challenge", "cdn-cgi/challenge", "challenge-platform", "recaptcha", "hcaptcha", "turnstile", "arkose", "funcaptcha", "datadome") {
		return true
	}
	u, err := url.Parse(lowerURL)
	if err != nil {
		return false
	}
	path := strings.TrimSuffix(u.Path, "/")
	return path == "/challenge" || strings.HasPrefix(path, "/challenge/") || strings.Contains(path, "/challenge/")
}

func isLoginURL(lowerURL string) bool {
	if containsAny(lowerURL,
		"accounts.google.com/servicelogin",
		"accounts.google.com/v3/signin",
		"accounts.google.com/signin",
		"accounts.google.com/identifier",
	) {
		return true
	}
	u, err := url.Parse(lowerURL)
	if err != nil {
		return false
	}
	host := strings.ToLower(u.Hostname())
	path := strings.ToLower(u.Path)
	trimmedPath := strings.TrimSuffix(path, "/")

	exactOrPrefixPaths := []string{
		"/login",
		"/signin",
		"/sign-in",
		"/i/flow/login",
		"/accounts/login",
		"/auth/login",
		"/account/login",
		"/session",
		"/checkpoint",
		"/login.php",
		"/uas/login",
		"/ap/signin",
		"/oauth/authorize",
	}
	for _, p := range exactOrPrefixPaths {
		if trimmedPath == p || strings.HasPrefix(trimmedPath, p+"/") {
			return true
		}
	}
	if strings.HasSuffix(trimmedPath, "/login") || strings.HasSuffix(trimmedPath, "/signin") || strings.HasSuffix(trimmedPath, "/sign-in") {
		return true
	}
	if strings.HasPrefix(host, "login.") || strings.HasPrefix(host, "signin.") || strings.HasPrefix(host, "auth.") {
		return true
	}
	return false
}

type loginSprintTarget struct {
	Brand string
	Site  string
	URL   string
}

type loginSprintItemResult struct {
	Brand    string `json:"brand"`
	Site     string `json:"site"`
	URL      string `json:"url"`
	FinalURL string `json:"final_url,omitempty"`
	Status   string `json:"status"`
	SignedIn bool   `json:"signed_in"`
	Reason   string `json:"reason,omitempty"`
	Error    string `json:"error,omitempty"`
}

type loginSprintReport struct {
	OK              bool                    `json:"ok"`
	Total           int                     `json:"total"`
	SignedIn        int                     `json:"signed_in"`
	StillNeedsLogin int                     `json:"still_needs_login"`
	SkippedPass     int                     `json:"skipped_pass"`
	Errors          int                     `json:"errors"`
	Results         []loginSprintItemResult `json:"results"`
}

func loadLoginSprintReportItems(path string) (items []loginSprintTarget, skippedPass int, err error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, 0, fmt.Errorf("read --report %s: %w", path, err)
	}
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		return nil, 0, fmt.Errorf("--report file %s is empty", path)
	}
	var results []sessionCheckItem
	if trimmed[0] == '[' {
		if err := json.Unmarshal(trimmed, &results); err != nil {
			return nil, 0, fmt.Errorf("parse --report %s: %w", path, err)
		}
	} else {
		var rep struct {
			Results []sessionCheckItem `json:"results"`
		}
		if err := json.Unmarshal(trimmed, &rep); err != nil {
			return nil, 0, fmt.Errorf("parse --report %s: %w", path, err)
		}
		results = rep.Results
	}
	for _, r := range results {
		st := strings.ToUpper(strings.TrimSpace(r.Status))
		switch st {
		case "PASS":
			skippedPass++
		case "NEEDS_LOGIN", "CAPTCHA":
			site := strings.TrimSpace(r.Site)
			if site == "" {
				site = siteLabelFromURL(r.URL)
			}
			items = append(items, loginSprintTarget{
				Brand: strings.TrimSpace(r.Brand),
				Site:  site,
				URL:   strings.TrimSpace(r.URL),
			})
		}
	}
	return items, skippedPass, nil
}

func runBrandLoginSprint(ctx context.Context, args []string, o options, out io.Writer, seenTokens *[]string) error {
	fs := flag.NewFlagSet("brand login-sprint", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	fs.Usage = func() {}
	o.flags(fs)
	printHelp := func() {
		fmt.Fprintln(out, "Usage of brand login-sprint:")
		fs.SetOutput(out)
		fs.PrintDefaults()
		fs.SetOutput(io.Discard)
	}

	reportFile := fs.String("report", "", "Path to check-sessions JSON report (filters to NEEDS_LOGIN and CAPTCHA items)")
	var targetFlags multiStringFlag
	fs.Var(&targetFlags, "target", "Repeatable target in <brand>=<url> format")
	singleURL := fs.String("url", "", "Target URL paired with --brand")
	timeout := fs.Duration("timeout", 10*time.Minute, "Timeout per login handoff item")
	continueOnError := fs.Bool("continue-on-error", true, "Continue remaining items if an item fails")

	if err := parseFlagsWithOptions(fs, args, &o); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			printHelp()
		}
		return usageOrInvalidParams(err)
	}
	rememberOptionTokens(o, seenTokens)

	if *timeout <= 0 {
		return invalidParamsError(errors.New("brand login-sprint --timeout must be positive"))
	}

	items := make([]loginSprintTarget, 0)
	skippedPass := 0
	hasSource := false

	if rf := strings.TrimSpace(*reportFile); rf != "" {
		hasSource = true
		repItems, skipped, err := loadLoginSprintReportItems(rf)
		if err != nil {
			return invalidParamsError(err)
		}
		items = append(items, repItems...)
		skippedPass += skipped
	}
	for _, spec := range targetFlags.values {
		hasSource = true
		brand, targetURL, ok := strings.Cut(spec, "=")
		brand = strings.TrimSpace(brand)
		targetURL = strings.TrimSpace(targetURL)
		if !ok || brand == "" || targetURL == "" {
			return invalidParamsError(fmt.Errorf("invalid --target %q (expected <brand>=<url>)", spec))
		}
		items = append(items, loginSprintTarget{
			Brand: brand,
			Site:  siteLabelFromURL(targetURL),
			URL:   targetURL,
		})
	}
	if u := strings.TrimSpace(*singleURL); u != "" {
		hasSource = true
		brand := strings.TrimSpace(o.brand)
		if brand == "" {
			return invalidParamsError(errors.New("brand login-sprint --url requires --brand"))
		}
		items = append(items, loginSprintTarget{
			Brand: brand,
			Site:  siteLabelFromURL(u),
			URL:   u,
		})
	}
	if !hasSource {
		return invalidParamsError(errors.New("brand login-sprint requires --report, --target <brand>=<url>, or --brand with --url"))
	}

	connectToken, err := resolveSessionOrManagementToken(o, seenTokens)
	if err != nil {
		return err
	}

	results := make([]loginSprintItemResult, 0, len(items))
	signedIn := 0
	stillNeedsLogin := 0
	errCount := 0
	total := len(items)

	for idx, item := range items {
		seq := idx + 1
		label := func() string {
			return scrubTextWithTokens(fmt.Sprintf("[%d/%d] Brand: %s | Site: %s", seq, total, item.Brand, item.Site), snapshotSeenTokens(seenTokens, nil))
		}
		if !o.compact {
			fmt.Fprintf(out, "%s - Opening login tab...\n", label())
		}
		res, stepErr := runSingleLoginSprintItem(ctx, o.target, connectToken, item, seq, total, *timeout, seenTokens)
		results = append(results, res)
		if stepErr != nil {
			errCount++
			if !o.compact {
				fmt.Fprintf(out, "%s -> ERROR: %s\n", label(), res.Error)
			}
			if !*continueOnError {
				return stepErr
			}
			continue
		}
		if res.SignedIn {
			signedIn++
		} else {
			stillNeedsLogin++
		}
		if !o.compact {
			fmt.Fprintf(out, "%s -> %s (%s)\n", label(), res.Status, res.Reason)
		}
	}

	report := loginSprintReport{
		OK:              errCount == 0 && stillNeedsLogin == 0,
		Total:           total,
		SignedIn:        signedIn,
		StillNeedsLogin: stillNeedsLogin,
		SkippedPass:     skippedPass,
		Errors:          errCount,
		Results:         results,
	}
	if o.compact {
		return printScrubbedJSON(out, report, true, seenTokens)
	}
	fmt.Fprintf(out, "Summary: signed_in=%d still_needs_login=%d skipped_pass=%d errors=%d\n",
		report.SignedIn, report.StillNeedsLogin, report.SkippedPass, report.Errors)
	return nil
}

func runSingleLoginSprintItem(
	parentCtx context.Context,
	target client.Target,
	connectToken string,
	item loginSprintTarget,
	seq, total int,
	timeout time.Duration,
	seenTokens *[]string,
) (loginSprintItemResult, error) {
	res := loginSprintItemResult{
		Brand: item.Brand,
		Site:  item.Site,
		URL:   item.URL,
	}
	itemCtx, cancel := context.WithTimeout(parentCtx, timeout+30*time.Second)
	defer cancel()

	conn, err := client.Connect(itemCtx, target, connectToken)
	if err != nil {
		res.Status = "ERROR"
		res.Error = scrubTextWithTokens(err.Error(), snapshotSeenTokens(seenTokens, nil))
		return res, err
	}
	defer conn.Close()

	var started browser.SessionHandle
	if err := conn.Call(itemCtx, "session.start", map[string]any{
		"brand": item.Brand,
	}, &started); err != nil {
		res.Status = "ERROR"
		res.Error = scrubTextWithTokens("session.start: "+err.Error(), snapshotSeenTokens(seenTokens, nil))
		return res, err
	}
	sessID, sessToken := started.ID, started.Token
	appendSeenToken(seenTokens, nil, sessToken)
	if sessID == "" {
		err := errors.New("session.start returned empty session_id")
		res.Status = "ERROR"
		res.Error = err.Error()
		return res, err
	}

	defer cleanupSessionResource(conn, started, "")
	openParams := map[string]any{
		"session_id": sessID,
		"url":        item.URL,
		"background": false,
	}
	if sessToken != "" {
		openParams["session_token"] = sessToken
	}
	var opened struct {
		TabID string `json:"tab_id"`
		ID    string `json:"id"`
	}
	if err := conn.Call(itemCtx, "tab.open", openParams, &opened); err != nil {
		res.Status = "ERROR"
		res.Error = scrubTextWithTokens("tab.open: "+err.Error(), snapshotSeenTokens(seenTokens, nil))
		return res, err
	}
	tabID := opened.TabID
	if tabID == "" {
		tabID = opened.ID
	}
	if tabID == "" {
		err := errors.New("tab.open returned empty tab_id")
		res.Status = "ERROR"
		res.Error = err.Error()
		return res, err
	}

	timeoutSeconds := 1 + int64((timeout-1)/time.Second)
	banner := fmt.Sprintf("[%d/%d] Brand: %s | Site: %s - Sign in, then click Return to Bot", seq, total, item.Brand, item.Site)
	reqParams := map[string]any{
		"session_id": sessID,
		"tab_id":     tabID,
		"reason":     "login",
		"timeout_s":  timeoutSeconds,
		"message":    banner,
	}
	if sessToken != "" {
		reqParams["session_token"] = sessToken
	}
	var requested struct {
		HandoffID string `json:"handoff_id"`
		ID        string `json:"id"`
	}
	if err := conn.Call(itemCtx, "handoff.request", reqParams, &requested); err != nil {
		res.Status = "ERROR"
		res.Error = scrubTextWithTokens("handoff.request: "+err.Error(), snapshotSeenTokens(seenTokens, nil))
		return res, err
	}
	handoffID := requested.HandoffID
	if handoffID == "" {
		handoffID = requested.ID
	}
	if handoffID == "" {
		err := errors.New("handoff.request returned empty handoff_id")
		res.Status = "ERROR"
		res.Error = err.Error()
		return res, err
	}

	waitParams := map[string]any{
		"session_id":          sessID,
		"handoff_id":          handoffID,
		"timeout_s":           timeoutSeconds,
		"include_observation": false,
	}
	if sessToken != "" {
		waitParams["session_token"] = sessToken
	}
	var waited struct {
		Status string `json:"status"`
	}
	if err := conn.Call(itemCtx, "handoff.wait", waitParams, &waited); err != nil {
		res.Status = "ERROR"
		res.Error = scrubTextWithTokens("handoff.wait: "+err.Error(), snapshotSeenTokens(seenTokens, nil))
		return res, err
	}

	if !strings.EqualFold(waited.Status, "returned") {
		res.Status = "ERROR"
		res.Error = scrubTextWithTokens(fmt.Sprintf("handoff.wait: unexpected status %q", waited.Status), snapshotSeenTokens(seenTokens, nil))
		return res, errors.New(res.Error)
	}

	obsParams := map[string]any{
		"session_id": sessID,
		"tab_id":     tabID,
		"max_bytes":  2048,
	}
	if sessToken != "" {
		obsParams["session_token"] = sessToken
	}
	var obs map[string]any
	if err := conn.Call(itemCtx, "page.observe", obsParams, &obs); err != nil {
		res.Status = "ERROR"
		res.Error = scrubTextWithTokens("page.observe: "+err.Error(), snapshotSeenTokens(seenTokens, nil))
		return res, err
	}

	status, reason, finalURL := classifySessionObserve(item.URL, obs)
	tokens := snapshotSeenTokens(seenTokens, nil)
	res.Status = status
	res.FinalURL = scrubTextWithTokens(finalURL, tokens)
	res.Reason = scrubTextWithTokens(reason, tokens)
	if status == "ERROR" {
		res.Error = res.Reason
		return res, errors.New(res.Error)
	}
	res.SignedIn = status == "PASS"
	return res, nil
}

type onboardItemResult struct {
	Brand      string `json:"brand"`
	ConfigFile string `json:"config_file,omitempty"`
	TokenFile  string `json:"token_file,omitempty"`
}

func runBrandOnboard(ctx context.Context, args []string, o options, out io.Writer, seenTokens *[]string) error {
	fs := flag.NewFlagSet("brand onboard", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	fs.Usage = func() {}
	o.flags(fs)
	printHelp := func() {
		fmt.Fprintln(out, "Usage of brand onboard:")
		fs.SetOutput(out)
		fs.PrintDefaults()
		fs.SetOutput(io.Discard)
	}

	allBrands := fs.Bool("all", false, "Onboard all brands returned by brands.list (requires --out-dir)")
	toolset := fs.String("toolset", "browse", "MCP toolset for bot config: browse, core, or all")
	tokensDir := fs.String("tokens-dir", "", "Directory containing or receiving per-brand <slug>.token files")
	tokenFile := fs.String("token-file", "", "Explicit per-bot client token file path (single brand only)")
	createToken := fs.Bool("create-token", false, "Create per-brand client token via client.token.create and write atomic 0600 file")
	outFile := fs.String("out", "", "Destination file path for single-brand MCP config JSON")
	outDir := fs.String("out-dir", "", "Destination directory for <slug>.mcp.json config files")

	if err := parseFlagsWithOptions(fs, args, &o); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			printHelp()
		}
		return usageOrInvalidParams(err)
	}
	rememberOptionTokens(o, seenTokens)

	ts := strings.TrimSpace(*toolset)
	if ts != "browse" && ts != "core" && ts != "all" {
		return invalidParamsError(fmt.Errorf("brand onboard invalid --toolset %q (expected browse, core, or all)", ts))
	}

	outFilePath := strings.TrimSpace(*outFile)
	outDirPath := strings.TrimSpace(*outDir)
	tokenFilePath := strings.TrimSpace(*tokenFile)
	tokensDirPath := strings.TrimSpace(*tokensDir)

	if outFilePath != "" && outDirPath != "" {
		return invalidParamsError(errors.New("brand onboard: --out and --out-dir are mutually exclusive"))
	}

	brandSlug := o.brand
	if brandSlug == "" && fs.NArg() > 0 {
		brandSlug = fs.Arg(0)
	}

	if *allBrands {
		if brandSlug != "" {
			return invalidParamsError(errors.New("brand onboard: --all and --brand are mutually exclusive"))
		}
		if outDirPath == "" {
			return invalidParamsError(errors.New("brand onboard --all requires --out-dir <dir>"))
		}
		if outFilePath != "" {
			return invalidParamsError(errors.New("brand onboard --all cannot be combined with --out"))
		}
		if tokenFilePath != "" {
			return invalidParamsError(errors.New("brand onboard --all cannot be combined with --token-file; use --tokens-dir"))
		}
	} else if brandSlug == "" {
		return invalidParamsError(errors.New("brand onboard requires --brand <slug> or --all --out-dir <dir>"))
	}

	if !*allBrands {
		if _, err := validateArtifactSlug(brandSlug); err != nil {
			return err
		}
	}

	if *createToken && tokenFilePath == "" && tokensDirPath == "" {
		return invalidParamsError(errors.New("brand onboard --create-token requires --token-file or --tokens-dir"))
	}

	var conn *client.Client
	if *createToken || *allBrands {
		var connectTok string
		if *createToken {
			mgmtTok, err := resolveManagementToken(o)
			if err != nil {
				return err
			}
			appendSeenToken(seenTokens, nil, mgmtTok)
			connectTok = mgmtTok
		} else {
			tok, err := resolveSessionOrManagementToken(o, seenTokens)
			if err != nil {
				return err
			}
			connectTok = tok
		}
		c, err := client.Connect(ctx, o.target, connectTok)
		if err != nil {
			return err
		}
		conn = c
		defer conn.Close()
	}

	var brands []string
	if *allBrands {
		listed, err := fetchAllBrandSlugs(ctx, conn)
		if err != nil {
			return err
		}
		brands = listed
	} else {
		brands = []string{brandSlug}
	}

	if tokensDirPath != "" && *createToken {
		absDir, err := ensureDaemonPrivateDir(tokensDirPath)
		if err != nil {
			return err
		}
		tokensDirPath = absDir
	}
	if outDirPath != "" {
		absDir, err := ensureDaemonPrivateDir(outDirPath)
		if err != nil {
			return err
		}
		outDirPath = absDir
	}

	results := make([]onboardItemResult, 0, len(brands))
	var singleConfig map[string]any

	for _, slug := range brands {
		resolvedTokenFile := ""
		if tokenFilePath != "" {
			resolvedTokenFile = filepath.Clean(tokenFilePath)
		} else if tokensDirPath != "" {
			var err error
			resolvedTokenFile, err = safeJoinInDir(tokensDirPath, slug+".token")
			if err != nil {
				return err
			}
		}

		if *createToken {
			_, rawToken, err := createClientTokenOnConn(ctx, conn, slug, []string{slug}, []string{"session"})
			if rawToken != "" {
				appendSeenToken(seenTokens, nil, rawToken)
			}
			if err != nil {
				return fmt.Errorf("create client token for %s: %w", slug, err)
			}
			if rawToken == "" {
				return fmt.Errorf("client.token.create returned empty token for %s", slug)
			}
			if err := writeDaemonFileAtomic(resolvedTokenFile, []byte(rawToken+"\n"), 0o600); err != nil {
				return err
			}
		}

		mcpCfg := buildBotMCPConfig(botMCPConfigOptions{
			Brand:     slug,
			Toolset:   ts,
			Instance:  o.target.Instance,
			SocketDir: o.target.SocketDir,
			TokenFile: resolvedTokenFile,
		})
		singleConfig = mcpCfg

		item := onboardItemResult{
			Brand:     slug,
			TokenFile: resolvedTokenFile,
		}
		if outFilePath != "" {
			if err := writeJSONFileAtomic(outFilePath, mcpCfg, 0o600, seenTokens); err != nil {
				return err
			}
			item.ConfigFile = outFilePath
		} else if outDirPath != "" {
			cfgPath, err := safeJoinInDir(outDirPath, slug+".mcp.json")
			if err != nil {
				return err
			}
			if err := writeJSONFileAtomic(cfgPath, mcpCfg, 0o600, seenTokens); err != nil {
				return err
			}
			item.ConfigFile = cfgPath
		}
		results = append(results, item)
	}

	if outFilePath == "" && outDirPath == "" {
		return printScrubbedJSON(out, singleConfig, o.compact, seenTokens)
	}
	return printScrubbedJSON(out, map[string]any{
		"ok":      true,
		"toolset": ts,
		"count":   len(results),
		"results": results,
	}, o.compact, seenTokens)
}
