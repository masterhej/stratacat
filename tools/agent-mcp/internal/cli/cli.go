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
	"strconv"
	"strings"

	"brandbrowser-agent/internal/browser"
	"brandbrowser-agent/internal/client"
	"brandbrowser-agent/internal/fsbroker"
	"brandbrowser-agent/internal/mcp"
	"brandbrowser-agent/internal/protocol"
)

type options struct {
	target                      client.Target
	session                     browser.SessionHandle
	compact, noCache, showToken bool
}

func (o *options) flags(fs *flag.FlagSet) {
	fs.StringVar(&o.target.Socket, "socket", o.target.Socket, "Browser agent socket path")
	fs.StringVar(&o.target.Profile, "profile", o.target.Profile, "Browser profile name or hash")
	fs.StringVar(&o.session.ID, "session", o.session.ID, "Agent session ID")
	fs.StringVar(&o.session.Token, "token", o.session.Token, "Agent session token")
	fs.BoolVar(&o.compact, "json", o.compact, "Print compact JSON")
	fs.BoolVar(&o.noCache, "no-cache", o.noCache, "Skip the persistent CLI session handle")
	fs.BoolVar(&o.showToken, "show-token", o.showToken, "Show the session token in session start output")
}

func Run(ctx context.Context, args []string, in io.Reader, out, stderr io.Writer) int {
	var seenTokens []string
	err := run(ctx, args, in, out, stderr, &seenTokens)
	if err == nil || errors.Is(err, flag.ErrHelp) {
		return 0
	}
	structured := describeCLIError(err)
	structured.Message = browser.ScrubSensitiveText(structured.Message, seenTokens...)
	structured.Hint = browser.ScrubSensitiveText(structured.Hint, seenTokens...)
	if len(structured.Data) != 0 {
		redacted := browser.RedactTokenFieldsJSON(structured.Data)
		structured.Data = json.RawMessage(browser.ScrubSensitiveText(string(redacted), seenTokens...))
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
	o := options{session: browser.SessionHandle{
		ID:    envOrLegacy("STRATACAT_SESSION", "BRANDBROWSER_SESSION"),
		Token: envOrLegacy("STRATACAT_SESSION_TOKEN", "BRANDBROWSER_SESSION_TOKEN"),
	}}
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
	rememberToken(o.session.Token)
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
			return invalidParamsError(errors.New("usage: stratacat-agent session start|status|stop"))
		}
		if args[0] == "-h" || args[0] == "--help" || args[0] == "-help" {
			fmt.Fprintln(out, "Usage: stratacat-agent session start|status|stop [flags]")
			return flag.ErrHelp
		}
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
	case "mcp", "discover":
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
			return mcp.Serve(ctx, in, out, mcp.Options{Target: o.target, Session: o.session})
		}
		if o.target.Socket != "" || o.target.Profile != "" || client.AgentSocketEnv() != "" {
			found, err := o.target.Resolve()
			if err != nil {
				return err
			}
			return printJSON(out, []client.Discovery{found}, o.compact)
		}
		return printJSON(out, client.Discover(), o.compact)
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
			return err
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
	params, output, err := commandArgs(fs, args, cmd, tool)
	if err != nil {
		if errors.Is(err, flag.ErrHelp) {
			printHelp()
		}
		return usageOrInvalidParams(err)
	}
	return runCommand(ctx, o, tool, params, output, out, stderr, seenTokens)
}

func runCommand(ctx context.Context, o options, tool browser.Tool, params map[string]json.RawMessage, output string, out, stderr io.Writer, seenTokens *[]string) error {
	if tool.Session && !o.noCache {
		if err := o.useCachedSession(); err != nil {
			return err
		}
	}
	if o.session.Token != "" && seenTokens != nil {
		*seenTokens = append(*seenTokens, o.session.Token)
	}
	if tool.Session {
		if o.session.ID == "" {
			return withErrorCode("session_not_found", errors.New("no active session; run session start or supply --session"))
		}
		params["session_id"], _ = json.Marshal(o.session.ID)
	}
	ctx, cancel := browser.PrepareCall(ctx, tool.Method, params)
	defer cancel()
	conn, err := client.Connect(ctx, o.target, o.session.Token)
	if err != nil {
		return err
	}
	defer conn.Close()

	var result json.RawMessage
	if err := conn.Call(ctx, tool.Method, params, &result); err != nil {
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
		if !o.noCache {
			if err := saveSession(cachedSession{SessionHandle: started, Socket: conn.SocketPath()}); err != nil {
				fmt.Fprintln(stderr, "could not save session handle:", err)
			}
		}
		if !o.showToken {
			redacted := browser.RedactTokenFieldsJSON(result)
			printedResult = json.RawMessage(browser.ScrubSensitiveText(string(redacted), *seenTokens...))
		}
	case "session.stop":
		if !o.noCache {
			if err := clearSession(o.session.ID, conn.SocketPath()); err != nil {
				fmt.Fprintln(stderr, "could not clear session handle:", err)
			}
		}
	case "page.screenshot":
		if output != "" {
			return writeScreenshot(output, result)
		}
	}
	if !(tool.Method == "session.start" && o.showToken) && seenTokens != nil && len(*seenTokens) > 0 {
		printedResult = json.RawMessage(browser.ScrubSensitiveText(string(printedResult), *seenTokens...))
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
  mcp, discover, stage-file
  brands, session start|status|stop, tabs, open, close, release, navigate
  snapshot, extract, fetch, screenshot, click, hover, drag, scroll
  fill, insert, press, select, batch, upload, wait, dialog, handoff

Options: --socket PATH, --profile NAME, --session ID, --token TOKEN, --json, --no-cache, --show-token
Run a command with --help for its flags.
`)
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
