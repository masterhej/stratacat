// Package cli provides the stratacat-agent command line.
package cli

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"runtime"
	"strconv"
	"strings"
	"time"

	"brandbrowser-agent/internal/browser"
	"brandbrowser-agent/internal/client"
	"brandbrowser-agent/internal/fsbroker"
	"brandbrowser-agent/internal/mcp"
	"brandbrowser-agent/internal/protocol"
	"brandbrowser-agent/internal/secrets"
)

type options struct {
	target                      client.Target
	session                     browser.SessionHandle
	brand                       string
	cacheKey                    string
	envSession                  bool
	compact, noCache, showToken bool
	explicitToken               bool
}

// FlagSet captures String at registration time, including for inherited values.
type secretFlagValue struct {
	target   *string
	explicit *bool
}

func (v secretFlagValue) String() string { return "" }

func (v secretFlagValue) Set(value string) error {
	*v.target = value
	if v.explicit != nil {
		*v.explicit = true
	}
	return nil
}

func (o *options) flags(fs *flag.FlagSet) {
	fs.StringVar(&o.target.Socket, "socket", o.target.Socket, "Browser agent socket path")
	fs.StringVar(&o.target.Profile, "profile", o.target.Profile, "Browser profile name or hash")
	fs.StringVar(&o.target.Instance, "instance", o.target.Instance, "Browser instance name")
	fs.StringVar(&o.target.SocketDir, "socket-dir", o.target.SocketDir, "Directory containing browser agent sockets")
	fs.Var(secretFlagValue{target: &o.target.ClientToken}, "client-token", "Per-bot client ACL token")
	fs.StringVar(&o.brand, "brand", o.brand, "Brand profile name or UUID (selects cached session)")
	fs.StringVar(&o.cacheKey, "cache-key", o.cacheKey, "CLI session cache namespace key")
	fs.StringVar(&o.session.ID, "session", o.session.ID, "Agent session ID")
	fs.Var(secretFlagValue{target: &o.session.Token, explicit: &o.explicitToken}, "token", "Agent session token")
	fs.BoolVar(&o.compact, "json", o.compact, "Print compact JSON")
	fs.BoolVar(&o.noCache, "no-cache", o.noCache, "Skip the persistent CLI session handle")
	fs.BoolVar(&o.showToken, "show-token", o.showToken, "Show the session token in session start output")
}

func applyOptionFlagVisits(fs *flag.FlagSet, o *options) {
	fs.Visit(func(f *flag.Flag) {
		if f.Name == "session" {
			o.envSession = false
		}
	})
}

func Run(ctx context.Context, args []string, in io.Reader, out, stderr io.Writer) int {
	var seenTokens []string
	err := run(ctx, args, in, out, stderr, &seenTokens)
	if err == nil || errors.Is(err, flag.ErrHelp) {
		return 0
	}
	var reported *reportedError
	if errors.As(err, &reported) {
		return cliExitCode(reported.code)
	}
	structured := describeCLIError(err)
	structured.Message = browser.ScrubSensitiveText(structured.Message, seenTokens...)
	structured.Hint = browser.ScrubSensitiveText(structured.Hint, seenTokens...)
	if len(structured.Data) != 0 {
		redacted := browser.RedactTokenFieldsJSON(structured.Data)
		structured.Data = browser.ScrubSensitiveJSON(redacted, seenTokens...)
	}
	if jsonRequested(args) {
		_ = printJSON(stderr, struct {
			Error browser.StructuredError `json:"error"`
		}{Error: structured}, true)
	} else {
		fmt.Fprintln(stderr, "error:", browser.ScrubSensitiveText(err.Error(), seenTokens...))
	}
	return cliExitCode(structured.Code)
}

type codedError struct {
	code string
	err  error
}

func (e *codedError) Error() string { return e.err.Error() }
func (e *codedError) Unwrap() error { return e.err }

func withErrorCode(code string, err error) error {
	if err == nil {
		return nil
	}
	return &codedError{code: code, err: err}
}

func invalidParamsError(err error) error {
	return withErrorCode("invalid_params", err)
}

func usageOrInvalidParams(err error) error {
	if errors.Is(err, flag.ErrHelp) {
		return err
	}
	return invalidParamsError(err)
}

func describeCLIError(err error) browser.StructuredError {
	var rpc *protocol.Error
	if errors.As(err, &rpc) {
		return browser.DescribeError(rpc)
	}
	var coded *codedError
	if errors.As(err, &coded) && coded.code != "" {
		meta := browser.LookupErrorMeta(coded.code)
		return browser.StructuredError{
			Code:      coded.code,
			Message:   coded.err.Error(),
			Retryable: meta.Retryable,
			Hint:      meta.Hint,
		}
	}
	return browser.DescribeError(err)
}

func cliExitCode(code string) int {
	exit := browser.LookupErrorMeta(code).CLIExit
	if exit >= 2 && exit <= 7 {
		return exit
	}
	return 1
}

func jsonRequested(args []string) bool {
	enabled := false
	for _, arg := range args {
		if arg == "--" {
			break
		}
		switch {
		case arg == "--json" || arg == "-json":
			enabled = true
		case strings.HasPrefix(arg, "--json=") || strings.HasPrefix(arg, "-json="):
			value := strings.TrimPrefix(strings.TrimPrefix(arg, "--json="), "-json=")
			parsed, err := strconv.ParseBool(value)
			if err == nil {
				enabled = parsed
			}
		}
	}
	return enabled
}

func run(ctx context.Context, args []string, in io.Reader, out, stderr io.Writer, seenTokens *[]string) error {
	envSessionID := envOrLegacy("STRATACAT_SESSION", "BRANDBROWSER_SESSION")
	o := options{
		session: browser.SessionHandle{
			ID:    envSessionID,
			Token: envOrLegacy("STRATACAT_SESSION_TOKEN", "BRANDBROWSER_SESSION_TOKEN"),
		},
		envSession: envSessionID != "",
	}
	rememberToken := func(tok string) {
		if tok != "" && seenTokens != nil {
			*seenTokens = append(*seenTokens, tok)
		}
	}
	rememberToken(o.session.Token)
	global := flag.NewFlagSet("stratacat-agent", flag.ContinueOnError)
	global.SetOutput(io.Discard)
	global.Usage = func() {}
	o.flags(global)
	if err := global.Parse(args); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			usage(out)
			return err
		}
		return usageOrInvalidParams(err)
	}
	applyOptionFlagVisits(global, &o)
	rememberToken(o.session.Token)
	rememberToken(o.target.ClientToken)
	if resolvedClientTok, err := client.ResolveClientToken(o.target.ClientToken); err == nil {
		rememberToken(resolvedClientTok)
	}
	args = global.Args()
	if len(args) == 0 {
		if !o.compact {
			usage(stderr)
		}
		return invalidParamsError(errors.New("a subcommand is required"))
	}

	name, args := args[0], args[1:]
	if name == "help" {
		usage(out)
		return nil
	}
	if name == "session" {
		if len(args) == 0 {
			return invalidParamsError(errors.New("usage: stratacat-agent session start|attach|detach|status|heartbeat|renew|stop|force-stop|list|forget"))
		}
		if args[0] == "-h" || args[0] == "--help" || args[0] == "-help" {
			fmt.Fprintln(out, "Usage: stratacat-agent session start|attach|detach|status|heartbeat|renew|stop|force-stop|list|forget [flags]")
			return flag.ErrHelp
		}
		name, args = name+" "+args[0], args[1:]
	} else if name == "network" {
		if len(args) == 0 {
			return invalidParamsError(errors.New("usage: stratacat-agent network log|capture|body"))
		}
		if args[0] == "-h" || args[0] == "--help" || args[0] == "-help" {
			fmt.Fprintln(out, "Usage: stratacat-agent network log|capture|body [flags]")
			return flag.ErrHelp
		}
		name, args = name+" "+args[0], args[1:]
	} else if name == "downloads" {
		if len(args) == 0 {
			return invalidParamsError(errors.New("usage: stratacat-agent downloads list|read|history"))
		}
		if args[0] == "-h" || args[0] == "--help" || args[0] == "-help" {
			fmt.Fprintln(out, "Usage: stratacat-agent downloads list|read|history [flags]")
			return flag.ErrHelp
		}
		name, args = name+" "+args[0], args[1:]
	} else if name == "credential" {
		if len(args) == 0 {
			return invalidParamsError(errors.New("usage: stratacat-agent credential status|list|fill|generate-password"))
		}
		if args[0] == "-h" || args[0] == "--help" || args[0] == "-help" {
			fmt.Fprintln(out, "Usage: stratacat-agent credential status|list|fill|generate-password [flags]")
			return flag.ErrHelp
		}
		name, args = name+" "+args[0], args[1:]
	} else if name == "bookmarks" {
		if len(args) == 0 {
			return invalidParamsError(errors.New("usage: stratacat-agent bookmarks list|add|remove"))
		}
		if args[0] == "-h" || args[0] == "--help" || args[0] == "-help" {
			fmt.Fprintln(out, "Usage: stratacat-agent bookmarks list|add|remove [flags]")
			return flag.ErrHelp
		}
		name, args = name+" "+args[0], args[1:]
	} else if name == "history" {
		if len(args) == 0 {
			return invalidParamsError(errors.New("usage: stratacat-agent history search"))
		}
		if args[0] == "-h" || args[0] == "--help" || args[0] == "-help" {
			fmt.Fprintln(out, "Usage: stratacat-agent history search [flags]")
			return flag.ErrHelp
		}
		name, args = name+" "+args[0], args[1:]
	} else if name == "brand" {
		if len(args) == 0 {
			return invalidParamsError(errors.New("usage: stratacat-agent brand create|apply|update|clone|delete|export|import|import-chrome|check-sessions|login-sprint|onboard|policy|cookies|storage"))
		}
		if args[0] == "-h" || args[0] == "--help" || args[0] == "-help" {
			fmt.Fprintln(out, "Usage: stratacat-agent brand create|apply|update|clone|delete|export|import|import-chrome|check-sessions|login-sprint|onboard|policy|cookies|storage [flags]")
			return flag.ErrHelp
		}
		sub := args[0]
		rest := args[1:]
		if (sub == "policy" || sub == "cookies" || sub == "storage") && len(rest) > 0 {
			sub = sub + " " + rest[0]
			rest = rest[1:]
		}
		return runBrandCommand(ctx, sub, rest, o, out, seenTokens)
	} else if name == "client-token" {
		if len(args) == 0 {
			return invalidParamsError(errors.New("usage: stratacat-agent client-token create|list|revoke"))
		}
		if args[0] == "-h" || args[0] == "--help" || args[0] == "-help" {
			fmt.Fprintln(out, "Usage: stratacat-agent client-token create|list|revoke [flags]")
			return flag.ErrHelp
		}
		return runClientTokenCommand(ctx, args[0], args[1:], o, out, seenTokens)
	} else if name == "catalog" {
		if len(args) == 0 {
			return invalidParamsError(errors.New("usage: stratacat-agent catalog backup|restore"))
		}
		if args[0] == "-h" || args[0] == "--help" || args[0] == "-help" {
			fmt.Fprintln(out, "Usage: stratacat-agent catalog backup|restore [flags]")
			return flag.ErrHelp
		}
		return runCatalogCommand(ctx, args[0], args[1:], o, out, seenTokens)
	} else if name == "audit" {
		if len(args) == 0 {
			return invalidParamsError(errors.New("usage: stratacat-agent audit query"))
		}
		if args[0] == "-h" || args[0] == "--help" || args[0] == "-help" {
			fmt.Fprintln(out, "Usage: stratacat-agent audit query [flags]")
			return flag.ErrHelp
		}
		return runAuditCommand(ctx, args[0], args[1:], o, out, seenTokens)
	} else if name == "trace" {
		if len(args) == 0 {
			return invalidParamsError(errors.New("usage: stratacat-agent trace view|replay <trace.jsonl|trace.zip|dir>"))
		}
		if args[0] == "-h" || args[0] == "--help" || args[0] == "-help" {
			fmt.Fprintln(out, "Usage: stratacat-agent trace view|replay <trace.jsonl|trace.zip|dir> [flags]")
			return flag.ErrHelp
		}
		return runTraceCommand(args[0], args[1:], o, out)
	} else if name == "secret" {
		if len(args) == 0 {
			return invalidParamsError(errors.New("usage: stratacat-agent secret list|show [name]"))
		}
		if args[0] == "-h" || args[0] == "--help" || args[0] == "-help" {
			fmt.Fprintln(out, "Usage: stratacat-agent secret list|show [name] [--origin URL] [--brand NAME] [--json]")
			return flag.ErrHelp
		}
		return runSecretCommand(args[0], args[1:], o, out)
	} else if name == "handoff" && len(args) > 0 &&
		(args[0] == "request" || args[0] == "status" || args[0] == "wait" || args[0] == "complete") {
		name, args = name+" "+args[0], args[1:]
	}

	fs := flag.NewFlagSet(name, flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	fs.Usage = func() {}
	printHelp := func() {
		fmt.Fprintf(out, "Usage of %s:\n", name)
		fs.SetOutput(out)
		fs.PrintDefaults()
		fs.SetOutput(io.Discard)
	}
	o.flags(fs)
	switch name {
	case "version":
		if err := parseFlags(fs, args); err != nil {
			if errors.Is(err, flag.ErrHelp) {
				printHelp()
			}
			return usageOrInvalidParams(err)
		}
		browserVersion := discoverBrowserVersion(ctx, o.target)
		payload := map[string]any{
			"client":           "stratacat-agent",
			"version":          browser.ServerVersion,
			"client_version":   browser.ServerVersion,
			"browser_version":  browserVersion,
			"protocol_version": browser.ProtocolVersion,
			"go_version":       runtime.Version(),
			"os":               runtime.GOOS,
			"arch":             runtime.GOARCH,
		}
		if o.compact {
			return printJSON(out, payload, true)
		}
		fmt.Fprintf(out, "stratacat-agent %s (protocol %s, %s/%s)\n",
			browser.ServerVersion, browser.ProtocolVersion, runtime.GOOS, runtime.GOARCH)
		return nil

	case "doctor":
		if err := parseFlags(fs, args); err != nil {
			if errors.Is(err, flag.ErrHelp) {
				printHelp()
			}
			return usageOrInvalidParams(err)
		}
		return runDoctor(ctx, o, out)

	case "daemon":
		dfs := flag.NewFlagSet("daemon", flag.ContinueOnError)
		dfs.SetOutput(io.Discard)
		dfs.Usage = func() {}
		defaultInstance := o.target.Instance
		if defaultInstance == "" {
			defaultInstance = "agentd"
		}
		stratacatBin := dfs.String("stratacat", "", "Path to Stratacat binary (defaults to STRATACAT_BIN or auto-detected stratacat)")
		profileDir := dfs.String("profile-dir", "", "Dedicated Stratacat profile directory for the daemon")
		instance := dfs.String("instance", defaultInstance, "Browser instance name")
		socketDir := dfs.String("socket-dir", o.target.SocketDir, "Directory containing browser agent sockets")
		headless := dfs.Bool("headless", false, "Force headless mode")
		headful := dfs.Bool("headful", false, "Force headful mode")
		management := dfs.Bool("management", false, "Enable management RPC tier (--agent-management)")
		requireClientTokens := dfs.Bool("require-client-tokens", false, "Require per-bot client tokens (--agent-require-client-tokens)")
		memoryProfile := dfs.String("memory-profile", "compact", "Memory profile: compact or standard")
		healthInterval := dfs.Duration("health-interval", 5*time.Second, "Interval between agent.health probes")
		probeTimeout := dfs.Duration("probe-timeout", 2*time.Second, "Maximum duration of one health probe")
		startupTimeout := dfs.Duration("startup-timeout", 60*time.Second, "Maximum time to wait for initial readiness")
		maxFailures := dfs.Int("max-failures", 6, "Consecutive health probe failures before restarting child")
		backoffMin := dfs.Duration("backoff-min", 1*time.Second, "Minimum restart backoff duration")
		backoffMax := dfs.Duration("backoff-max", 30*time.Second, "Maximum restart backoff duration")
		pidFile := dfs.String("pid-file", "", "Optional supervisor PID file path (mode 0600)")
		dfs.BoolVar(&o.compact, "json", o.compact, "Print compact JSON")
		if err := parseFlags(dfs, args); err != nil {
			if errors.Is(err, flag.ErrHelp) {
				fmt.Fprintln(out, "Usage of daemon:")
				dfs.SetOutput(out)
				dfs.PrintDefaults()
				dfs.SetOutput(io.Discard)
			}
			return usageOrInvalidParams(err)
		}
		cfg := daemonConfig{
			jsonOutput:          o.compact,
			scrubTokens:         snapshotSeenTokens(seenTokens, nil),
			stratacatBin:        *stratacatBin,
			profileDir:          *profileDir,
			instanceName:        *instance,
			socketDir:           *socketDir,
			headless:            *headless,
			headful:             *headful,
			management:          *management,
			requireClientTokens: *requireClientTokens,
			memoryProfile:       *memoryProfile,
			healthInterval:      *healthInterval,
			probeTimeout:        *probeTimeout,
			startupTimeout:      *startupTimeout,
			maxFailures:         *maxFailures,
			backoffMin:          *backoffMin,
			backoffMax:          *backoffMax,
			pidFile:             *pidFile,
			extraArgs:           dfs.Args(),
		}
		return runDaemon(ctx, cfg, out, stderr)

	case "watchdog":
		interval := fs.Duration("interval", defaultWatchdogInterval(), "Interval between agent.health probes and WATCHDOG notifications")
		probeTimeout := fs.Duration("probe-timeout", 2*time.Second, "Maximum duration of one agent.health probe")
		maxFailures := fs.Int("max-failures", 3, "Consecutive probe failures before exiting non-zero")
		once := fs.Bool("once", false, "Run exactly one probe and exit")
		if err := parseFlags(fs, args); err != nil {
			if errors.Is(err, flag.ErrHelp) {
				printHelp()
			}
			return usageOrInvalidParams(err)
		}
		if fs.NArg() != 0 {
			return invalidParamsError(errors.New("watchdog takes no positional arguments"))
		}
		return runWatchdog(ctx, o.target, watchdogConfig{
			interval: *interval, probeTimeout: *probeTimeout, maxFailures: *maxFailures, once: *once,
		})

	case "session list":
		if err := parseFlags(fs, args); err != nil {
			if errors.Is(err, flag.ErrHelp) {
				printHelp()
			}
			return usageOrInvalidParams(err)
		}
		return runSessionList(ctx, o, out)

	case "session forget":
		all := fs.Bool("all", false, "Forget all cached sessions in this cache namespace")
		if err := parseFlags(fs, args); err != nil {
			if errors.Is(err, flag.ErrHelp) {
				printHelp()
			}
			return usageOrInvalidParams(err)
		}
		brand := o.brand
		if brand == "" && fs.NArg() > 0 {
			brand = fs.Arg(0)
		}
		if !*all && brand == "" {
			return invalidParamsError(errors.New("session forget requires --brand NAME or --all"))
		}
		removed, err := forgetCachedSessions(o.cacheKey, brand, *all)
		if err != nil {
			return err
		}
		return printJSON(out, map[string]any{
			"ok":        true,
			"removed":   removed,
			"cache_key": resolveCacheKey(o.cacheKey),
		}, o.compact)

	case "mcp", "discover":
		var toolset string
		if name == "mcp" {
			fs.StringVar(&toolset, "toolset", "all", "MCP toolset to advertise: all, core (20 tools), or browse (12 compact browsing tools)")
		}
		if err := parseFlags(fs, args); err != nil {
			if errors.Is(err, flag.ErrHelp) {
				printHelp()
			}
			return usageOrInvalidParams(err)
		}
		if fs.NArg() != 0 {
			return invalidParamsError(fmt.Errorf("%s takes no positional arguments", name))
		}
		if name == "mcp" {
			if toolset != "all" && toolset != "core" && toolset != "browse" {
				return invalidParamsError(fmt.Errorf("invalid --toolset %q (expected all, core, or browse)", toolset))
			}
			return mcp.Serve(ctx, in, out, mcp.Options{Target: o.target, Session: o.session, Toolset: toolset, Brand: o.brand})
		}
		if o.target.Socket != "" || o.target.Profile != "" || o.target.Instance != "" || client.AgentSocketEnv() != "" {
			found, err := o.target.Resolve()
			if err != nil {
				return err
			}
			return printJSON(out, []client.Discovery{found}, o.compact)
		}
		return printJSON(out, client.DiscoverInDirs(o.target.SocketDir), o.compact)

	case "stage-file":
		root := fs.String("root", "", "Session upload root")
		path := fs.String("path", "", "File to stage relative to the root, or an absolute path beneath it")
		dest := fs.String("dest", "", "Private staging directory")
		limit := fs.Int64("max-bytes", fsbroker.DefaultMaxSize, "Maximum upload size in bytes")
		if err := parseFlags(fs, args); err != nil {
			if errors.Is(err, flag.ErrHelp) {
				printHelp()
			}
			return usageOrInvalidParams(err)
		}
		if fs.NArg() != 0 {
			return invalidParamsError(errors.New("stage-file requires --root, --path, and --dest"))
		}
		asset, err := fsbroker.StageFileWithLimit(*root, *path, *dest, *limit)
		if err != nil {
			return writeStageFileError(stderr, *root, *path, err)
		}
		return printJSON(out, asset, true)
	}

	cmd, ok := commands[name]
	if !ok {
		return invalidParamsError(fmt.Errorf("unknown command %q", name))
	}
	tool, ok := browser.Lookup(cmd.tool)
	if !ok {
		return withErrorCode("internal_error", fmt.Errorf("tool %q is not registered", cmd.tool))
	}
	params, output, err := commandArgs(fs, args, cmd, tool, &o.brand, &o.session)
	if err != nil {
		if errors.Is(err, flag.ErrHelp) {
			printHelp()
		}
		return usageOrInvalidParams(err)
	}
	applyOptionFlagVisits(fs, &o)
	rememberToken(o.session.Token)
	rememberToken(o.target.ClientToken)
	return runCommand(ctx, o, tool, params, output, out, stderr, seenTokens)
}

func discoverBrowserVersion(ctx context.Context, target client.Target) string {
	fallback := browser.ServerVersion
	probeCtx, cancel := context.WithTimeout(ctx, 1200*time.Millisecond)
	defer cancel()

	var discovery client.Discovery
	var err error
	hasExplicitTarget := target.Socket != "" || target.Profile != "" || target.Instance != "" || client.AgentSocketEnv() != "" || client.AgentInstanceEnv() != ""
	if hasExplicitTarget {
		discovery, err = target.Resolve()
	} else {
		instances := client.DiscoverInDirs(target.SocketDir)
		if len(instances) > 0 {
			discovery = instances[0]
		} else {
			err = errors.New("no discovered agent instance")
		}
	}
	if err != nil {
		return fallback
	}
	if discovery.VersionString != "" {
		fallback = discovery.VersionString
	}
	conn, err := client.Connect(probeCtx, client.Target{Socket: discovery.Address(), ClientToken: target.ClientToken}, "")
	if err != nil {
		return fallback
	}
	defer conn.Close()
	var info struct {
		BrowserVersion string `json:"browser_version"`
		Version        string `json:"version"`
	}
	if err := conn.Call(probeCtx, "agent.info", map[string]any{}, &info); err != nil {
		return fallback
	}
	if info.BrowserVersion != "" {
		return info.BrowserVersion
	}
	if info.Version != "" {
		return info.Version
	}
	return fallback
}

func runSessionList(ctx context.Context, o options, out io.Writer) error {
	cached, dir, err := listCachedSessions(o.cacheKey)
	if err != nil {
		return err
	}
	type item struct {
		Brand     string `json:"brand"`
		SessionID string `json:"session_id"`
		Socket    string `json:"socket_path"`
		SavedAt   int64  `json:"saved_at,omitempty"`
		Live      bool   `json:"live"`
		Status    string `json:"status,omitempty"`
	}
	items := make([]item, 0, len(cached))
	for _, c := range cached {
		entry := item{
			Brand:     c.brandLabel(),
			SessionID: c.ID,
			Socket:    c.Socket,
			SavedAt:   c.SavedAt,
		}
		probeCtx, cancel := context.WithTimeout(ctx, 2*time.Second)
		conn, err := client.Connect(probeCtx, client.Target{Socket: c.Socket}, c.Token)
		if err == nil {
			var status struct {
				Status string `json:"status"`
			}
			if callErr := conn.Call(probeCtx, "session.status", map[string]string{"session_id": c.ID}, &status); callErr == nil {
				entry.Live = true
				entry.Status = status.Status
			}
			conn.Close()
		}
		cancel()
		items = append(items, entry)
	}
	return printJSON(out, map[string]any{
		"cache_key": resolveCacheKey(o.cacheKey),
		"cache_dir": dir,
		"sessions":  items,
	}, o.compact)
}

func runDoctor(ctx context.Context, o options, out io.Writer) error {
	dirs := client.DiscoveryDirs(o.target.SocketDir)
	type dirReport struct {
		Path   string `json:"path"`
		Exists bool   `json:"exists"`
		Mode   string `json:"mode,omitempty"`
	}
	dirReports := make([]dirReport, 0, len(dirs))
	for _, dir := range dirs {
		rep := dirReport{Path: dir}
		if st, err := os.Lstat(dir); err == nil {
			rep.Exists = true
			rep.Mode = fmt.Sprintf("%04o", st.Mode().Perm())
		}
		dirReports = append(dirReports, rep)
	}
	instances := client.DiscoverInDirs(o.target.SocketDir)
	discoveryFiles := inspectDiscoveryFiles(dirs)
	cached, cacheDir, cacheErr := listCachedSessions(o.cacheKey)
	cacheDiagnostics, cacheInspectErr := inspectCacheFiles(cacheDir)
	if cacheErr != nil {
		cacheDiagnostics = append(cacheDiagnostics, describeCacheDirError(cacheDir, cacheErr))
	}
	if cacheInspectErr != nil {
		cacheDiagnostics = append(cacheDiagnostics, describeCacheDirError(cacheDir, cacheInspectErr))
	}
	type cachedSummary struct {
		Brand     string `json:"brand"`
		SessionID string `json:"session_id"`
		Socket    string `json:"socket_path"`
	}
	cacheSummaries := make([]cachedSummary, 0, len(cached))
	for _, c := range cached {
		cacheSummaries = append(cacheSummaries, cachedSummary{
			Brand:     c.brandLabel(),
			SessionID: c.ID,
			Socket:    c.Socket,
		})
	}

	envVars := map[string]string{}
	for _, key := range []string{
		"STRATACAT_AGENT_SOCK", "BRANDBROWSER_AGENT_SOCK",
		"STRATACAT_AGENT_SOCKET_DIR", "STRATACAT_INSTANCE", "STRATACAT_INSTANCE_NAME",
		"STRATACAT_AGENT_PROFILE", "STRATACAT_SESSION", "STRATACAT_ENABLE_AGENT",
		"STRATACAT_CLIENT_NAME", "STRATACAT_CLIENT_ID", "STRATACAT_CLIENT_PURPOSE",
		"XDG_STATE_HOME", "XDG_RUNTIME_DIR", "DISPLAY",
	} {
		if val := os.Getenv(key); val != "" {
			envVars[key] = val
		}
	}

	var warnings []string
	if o.envSession && len(cached) > 0 {
		matched := false
		for _, c := range cached {
			if c.ID == o.session.ID {
				matched = true
				break
			}
		}
		if !matched {
			warnings = append(warnings, fmt.Sprintf("STRATACAT_SESSION=%q disagrees with cached session(s) in %s", o.session.ID, cacheDir))
		}
	}
	if len(instances) == 0 {
		warnings = append(warnings, "No live Stratacat agent instances discovered. Launch Stratacat with --agent (or STRATACAT_ENABLE_AGENT=1, or Settings > Tabs and browsing > Enable local AI agent runtime).")
	}
	staleCount := 0
	for _, file := range discoveryFiles {
		if file.State == "stale" {
			staleCount++
		}
	}
	if staleCount > 0 {
		warnings = append(warnings, fmt.Sprintf("%d stale discovery file(s) advertise sockets that do not accept connections. Restart Stratacat, or remove the stale .json and .sock files listed in discovery_files.", staleCount))
	}
	for _, diagnostic := range cacheDiagnostics {
		warnings = append(warnings, fmt.Sprintf("Cache file problem at %s: %s. %s", diagnostic.Path, diagnostic.Error, diagnostic.Remediation))
	}
	var agentBrands []any
	agentReachable := false
	var probeTarget client.Target
	hasExplicitTarget := o.target.Socket != "" || o.target.Profile != "" || o.target.Instance != "" || client.AgentSocketEnv() != "" || client.AgentInstanceEnv() != ""
	if hasExplicitTarget {
		if resolved, err := o.target.Resolve(); err == nil {
			probeTarget = client.Target{Socket: resolved.Address(), ClientToken: o.target.ClientToken}
		} else {
			warnings = append(warnings, "Target resolution failed: "+err.Error())
		}
	} else if len(instances) > 0 {
		probeTarget = client.Target{Socket: instances[0].Address(), ClientToken: o.target.ClientToken}
	}
	if probeTarget.Socket != "" {
		probeCtx, cancel := context.WithTimeout(ctx, 2*time.Second)
		conn, err := client.Connect(probeCtx, probeTarget, "")
		if err == nil {
			agentReachable = true
			var resp struct {
				Brands []any `json:"brands"`
			}
			if conn.Call(probeCtx, "brands.list", map[string]any{}, &resp) == nil {
				agentBrands = resp.Brands
			}
			conn.Close()
		}
		cancel()
	}

	agentEnablement := inspectAgentEnablement(instances, discoveryFiles)
	brandTotal, brandEnabled := summarizeAgentEnabledBrands(agentBrands)
	agentEnablement["brand_total"] = brandTotal
	agentEnablement["brand_enabled_count"] = brandEnabled
	if status, _ := agentEnablement["status"].(string); status == "disabled_by_environment" || status == "disabled_in_prefs" {
		warnings = append(warnings, "The local agent runtime appears explicitly disabled. Remove the disabling pref or environment override, then restart Stratacat.")
	}
	if agentReachable && brandTotal > 0 && brandEnabled == 0 {
		hint := "No discovered brand has agent.enabled=true. Enable agent access and navigate_allow on a brand in the Brand Editor, or provision one with brand apply before starting sessions."
		agentEnablement["brand_remediation"] = hint
		warnings = append(warnings, hint)
	}

	report := map[string]any{
		"client_version":   browser.ServerVersion,
		"protocol_version": browser.ProtocolVersion,
		"socket_dirs":      dirReports,
		"instances":        instances,
		"discovery_files":  discoveryFiles,
		"agent_reachable":  agentReachable,
		"agent_enabled":    agentEnablement,
		"brands":           agentBrands,
		"cache_key":        resolveCacheKey(o.cacheKey),
		"cache_dir":        cacheDir,
		"cached_sessions":  cacheSummaries,
		"cache_errors":     cacheDiagnostics,
		"env_overrides":    envVars,
		"warnings":         warnings,
	}
	return printJSON(out, report, o.compact)
}

func runCommand(ctx context.Context, o options, tool browser.Tool, params map[string]json.RawMessage, output string, out, stderr io.Writer, seenTokens *[]string) error {
	if tool.Session && !o.noCache {
		if err := o.useCachedSession(stderr); err != nil {
			return err
		}
	}
	if o.session.Token != "" && seenTokens != nil {
		*seenTokens = append(*seenTokens, o.session.Token)
	}
	if o.target.ClientToken != "" && seenTokens != nil {
		*seenTokens = append(*seenTokens, o.target.ClientToken)
	}
	if tool.Session {
		if o.session.ID == "" {
			return withErrorCode("session_not_found", errors.New("no active session; run session start or supply --session"))
		}
		params["session_id"], _ = json.Marshal(o.session.ID)
	}
	if tool.Method == "session.start" {
		if params["client_name"] == nil {
			if name := os.Getenv("STRATACAT_CLIENT_NAME"); name != "" {
				params["client_name"], _ = json.Marshal(name)
			}
		}
		if params["client_id"] == nil {
			if cid := os.Getenv("STRATACAT_CLIENT_ID"); cid != "" {
				params["client_id"], _ = json.Marshal(cid)
			}
		}
		if params["purpose"] == nil {
			if purpose := os.Getenv("STRATACAT_CLIENT_PURPOSE"); purpose != "" {
				params["purpose"], _ = json.Marshal(purpose)
			}
		}
	}
	var attachID, attachToken string
	if tool.Method == "session.attach" {
		if raw := params["session_id"]; len(raw) > 0 {
			_ = json.Unmarshal(raw, &attachID)
		}
		if raw := params["session_token"]; len(raw) > 0 {
			_ = json.Unmarshal(raw, &attachToken)
		}
		if attachToken != "" && seenTokens != nil {
			*seenTokens = append(*seenTokens, attachToken)
		}
	}
	ctx, cancel := browser.PrepareCall(ctx, tool.Method, params)
	defer cancel()
	connectToken := o.session.Token
	if tool.AuthTier == "management" {
		managementToken, resolveErr := resolveManagementToken(o)
		if resolveErr != nil {
			return resolveErr
		}
		connectToken = managementToken
		if seenTokens != nil {
			*seenTokens = append(*seenTokens, managementToken)
		}
	}
	if tool.Method == "session.attach" {
		// session.attach authenticates at bootstrap tier so live and crash-recovered sessions can both be reattached.
		connectToken = ""
	}
	conn, err := client.Connect(ctx, o.target, connectToken)
	if err != nil {
		if tool.Method == "agent.health" && errors.Is(err, client.ErrClientTokenRequired) {
			health, probeErr := client.ProbeHealth(ctx, o.target)
			if probeErr != nil {
				return probeErr
			}
			return printJSON(out, health, o.compact)
		}
		return err
	}
	defer conn.Close()

	var result json.RawMessage
	cliRPCCall := func(c context.Context, method string, p map[string]json.RawMessage) (json.RawMessage, error) {
		var out json.RawMessage
		if e := conn.Call(c, method, p, &out); e != nil {
			return nil, e
		}
		return out, nil
	}
	cliRecordSecret := func(sec string) {
		if seenTokens != nil && sec != "" {
			*seenTokens = append(*seenTokens, sec)
		}
	}
	cliSecretBroker := func() *secrets.Broker {
		brands := make([]string, 0, 3)
		for _, cand := range []string{o.session.BrandName, o.session.BrandUUID, o.brand} {
			if trimmed := strings.TrimSpace(cand); trimmed != "" {
				brands = append(brands, trimmed)
			}
		}
		if len(brands) == 0 && o.session.ID != "" {
			var st struct {
				BrandName string `json:"brand_name"`
				BrandUUID string `json:"brand_uuid"`
			}
			statusParams := map[string]any{"session_id": o.session.ID}
			if conn.Call(ctx, "session.status", statusParams, &st) == nil {
				if st.BrandName != "" {
					brands = append(brands, st.BrandName)
				}
				if st.BrandUUID != "" {
					brands = append(brands, st.BrandUUID)
				}
			}
		}
		return secrets.BrandScopedBroker(brands...).WithProfileDir(conn.ProfileDir(), true)
	}
	switch tool.Method {
	case "input.fill_secret":
		result, err = secrets.ExecuteFillSecret(ctx, cliSecretBroker(), cliRPCCall, cliRecordSecret, params)
	case "input.fill_http_auth":
		result, err = secrets.ExecuteFillHTTPAuth(ctx, cliSecretBroker(), cliRPCCall, cliRecordSecret, params)
	case "input.batch":
		if secrets.BatchHasFillSecret(params) {
			result, err = secrets.ExecuteBatchActions(ctx, cliSecretBroker(), cliRPCCall, cliRecordSecret, params)
		} else {
			err = conn.Call(ctx, tool.Method, params, &result)
		}
	default:
		err = conn.Call(ctx, tool.Method, params, &result)
	}
	if err != nil {
		return err
	}
	printedResult := result
	switch tool.Method {
	case "session.start":
		var started browser.SessionHandle
		if err := json.Unmarshal(result, &started); err != nil || started.ID == "" || started.Token == "" {
			return errors.New("browser did not return a reconnectable session handle")
		}
		if seenTokens != nil {
			*seenTokens = append(*seenTokens, started.Token)
		}
		var brandArg string
		if raw := params["brand"]; len(raw) > 0 {
			_ = json.Unmarshal(raw, &brandArg)
		}
		brandLabel := started.BrandName
		if brandLabel == "" {
			brandLabel = brandArg
		}
		if !o.noCache {
			if err := saveSession(o.cacheKey, cachedSession{
				SessionHandle: started,
				Socket:        conn.SocketPath(),
				Brand:         brandLabel,
			}); err != nil {
				fmt.Fprintln(stderr, "could not save session handle:", err)
			}
		}
		if !o.showToken {
			redacted := browser.RedactTokenFieldsJSON(result)
			printedResult = browser.ScrubSensitiveJSON(redacted, *seenTokens...)
		}
	case "session.attach":
		var attached struct {
			SessionID string `json:"session_id"`
			BrandUUID string `json:"brand_uuid"`
			BrandName string `json:"brand_name"`
		}
		_ = json.Unmarshal(result, &attached)
		if attached.SessionID != "" {
			attachID = attached.SessionID
		}
		if !o.noCache && attachID != "" && attachToken != "" {
			brandLabel := attached.BrandName
			if brandLabel == "" {
				brandLabel = o.brand
			}
			if err := saveSession(o.cacheKey, cachedSession{
				SessionHandle: browser.SessionHandle{
					ID:        attachID,
					Token:     attachToken,
					BrandUUID: attached.BrandUUID,
					BrandName: attached.BrandName,
				},
				Socket: conn.SocketPath(),
				Brand:  brandLabel,
			}); err != nil {
				fmt.Fprintln(stderr, "could not save session handle:", err)
			}
		}
		printedResult = browser.RedactTokenFieldsJSON(result)
	case "session.stop":
		if !o.noCache {
			if err := clearSession(o.cacheKey, o.session.ID, conn.SocketPath()); err != nil {
				fmt.Fprintln(stderr, "could not clear session handle:", err)
			}
		}
	case "page.screenshot":
		if output != "" {
			return writeScreenshot(output, result)
		}
	}
	if !(tool.Method == "session.start" && o.showToken) && seenTokens != nil && len(*seenTokens) > 0 {
		printedResult = browser.ScrubSensitiveJSON(printedResult, *seenTokens...)
	}
	return printJSON(out, printedResult, o.compact)
}

func writeScreenshot(path string, result json.RawMessage) error {
	var image browser.Screenshot
	if err := json.Unmarshal(result, &image); err != nil {
		return err
	}
	if image.Base64 == "" || !browser.IsSupportedImageMIME(image.MIMEType) {
		return errors.New("browser returned an invalid screenshot")
	}
	data, err := base64.StdEncoding.DecodeString(image.Base64)
	if err != nil {
		return fmt.Errorf("decode screenshot: %w", err)
	}
	return os.WriteFile(path, data, 0600)
}

func printJSON(w io.Writer, value any, compact bool) error {
	enc := json.NewEncoder(w)
	if !compact {
		enc.SetIndent("", "  ")
	}
	return enc.Encode(value)
}

func envOrLegacy(primary, legacy string) string {
	if value := os.Getenv(primary); value != "" {
		return value
	}
	return os.Getenv(legacy)
}

func usage(w io.Writer) {
	fmt.Fprint(w, `Usage: stratacat-agent [options] command [arguments]
Commands:
  mcp, daemon, discover, doctor, watchdog, health, status, info, version, stage-file
  brands, brand create|apply|update|clone|delete|export|import|import-chrome|check-sessions|login-sprint|onboard|policy|cookies|storage
  client-token create|list|revoke, catalog backup|restore, audit query, trace view|replay
  session start|attach|status|heartbeat|renew|stop|force-stop|list|forget
  events, lock, tabs, open, claim, close, release, navigate
  snapshot, observe, find, extract, fetch, screenshot, save-pdf, eval, downloads list|read
  click, hover, drag, scroll, fill, fill-secret, fill-http-auth, insert, press, select, batch, upload
  wait, dialog, network log|capture|body, console, handoff

Options: --socket PATH, --socket-dir DIR, --instance NAME, --profile NAME, --client-token TOKEN, --brand NAME, --cache-key KEY, --session ID, --token TOKEN, --json, --no-cache, --show-token
Run a command with --help for its flags.
`)
}

func parseFlagsWithOptions(fs *flag.FlagSet, args []string, o *options) error {
	err := parseFlags(fs, args)
	applyOptionFlagVisits(fs, o)
	return err
}

// parseFlags allows flags before or after positional arguments.
func parseFlags(fs *flag.FlagSet, args []string) error {
	var flags, positional []string
	for i := 0; i < len(args); i++ {
		arg := args[i]
		if arg == "--" {
			positional = append(positional, args[i+1:]...)
			break
		}
		if !strings.HasPrefix(arg, "-") || arg == "-" {
			positional = append(positional, arg)
			continue
		}
		flags = append(flags, arg)
		name, _, assigned := strings.Cut(strings.TrimLeft(arg, "-"), "=")
		f := fs.Lookup(name)
		if assigned || f == nil {
			continue
		}
		if b, ok := f.Value.(interface{ IsBoolFlag() bool }); ok && b.IsBoolFlag() {
			continue
		}
		if i+1 < len(args) {
			i++
			flags = append(flags, args[i])
		}
	}
	if len(positional) > 0 {
		flags = append(append(flags, "--"), positional...)
	}
	return fs.Parse(flags)
}
