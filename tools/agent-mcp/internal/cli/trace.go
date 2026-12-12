package cli

import (
	"bufio"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"html"
	"io"
	"os"
	"path/filepath"
	"strings"
)

type traceEvent struct {
	TS              string `json:"ts"`
	Method          string `json:"method"`
	TabID           string `json:"tab_id,omitempty"`
	URL             string `json:"url,omitempty"`
	Outcome         string `json:"outcome"`
	MS              int    `json:"ms"`
	Ref             string `json:"ref,omitempty"`
	ErrorCode       string `json:"error_code,omitempty"`
	Detail          string `json:"detail,omitempty"`
	ErrorScreenshot string `json:"error_screenshot,omitempty"`
	SnapshotLines   string `json:"snapshot_lines,omitempty"`
}

func runTraceCommand(sub string, args []string, o options, out io.Writer) error {
	if sub != "view" {
		return invalidParamsError(fmt.Errorf("unknown trace subcommand %q (expected: view)", sub))
	}
	fs := flag.NewFlagSet("trace view", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	fs.Usage = func() {}
	o.flags(fs)
	outPath := fs.String("out", "", "Destination HTML report path (default: trace.html next to trace.jsonl)")
	if err := parseFlags(fs, args); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			fmt.Fprintln(out, "Usage: stratacat-agent trace view <trace.jsonl|dir> [--out report.html]")
		}
		return usageOrInvalidParams(err)
	}
	if fs.NArg() < 1 {
		return invalidParamsError(errors.New("trace view requires <trace.jsonl|dir>"))
	}
	inputPath := fs.Arg(0)
	if st, err := os.Stat(inputPath); err == nil && st.IsDir() {
		inputPath = filepath.Join(inputPath, "trace.jsonl")
	}
	events, err := loadTraceEvents(inputPath)
	if err != nil {
		return withErrorCode("not_found", err)
	}
	dest := *outPath
	if dest == "" {
		dest = filepath.Join(filepath.Dir(inputPath), "trace.html")
	}
	if info, err := os.Lstat(dest); err == nil {
		if info.Mode()&os.ModeSymlink != 0 {
			return withErrorCode("symlink_rejected", fmt.Errorf("refusing to write trace HTML through symlink: %s", dest))
		}
		if info.IsDir() {
			return invalidParamsError(fmt.Errorf("trace HTML destination is a directory: %s", dest))
		}
	}
	rendered := renderTraceHTML(inputPath, events)
	if err := writePrivateFileAtomic(dest, []byte(rendered)); err != nil {
		return err
	}
	return printJSON(out, map[string]any{
		"ok":     true,
		"source": cleanAbsPath(inputPath),
		"html":   cleanAbsPath(dest),
		"events": len(events),
	}, o.compact)
}

func writePrivateFileAtomic(dest string, data []byte) error {
	dir := filepath.Dir(dest)
	if err := os.MkdirAll(dir, 0700); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(dir, ".trace-*.html")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	ok := false
	defer func() {
		if !ok {
			os.Remove(tmpName)
		}
	}()
	if err := tmp.Chmod(0600); err != nil {
		tmp.Close()
		return err
	}
	if _, err := tmp.Write(data); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmpName, dest); err != nil {
		return err
	}
	ok = true
	return nil
}

func safeRelativeTraceShot(traceDir, rawShot string) (string, bool) {
	shot := strings.TrimSpace(rawShot)
	if shot == "" || strings.Contains(shot, "://") || strings.HasPrefix(strings.ToLower(shot), "javascript:") || strings.HasPrefix(strings.ToLower(shot), "data:") {
		return "", false
	}
	absDir, err := filepath.Abs(traceDir)
	if err != nil {
		return "", false
	}
	candidate := shot
	if !filepath.IsAbs(candidate) {
		candidate = filepath.Join(absDir, candidate)
	}
	absShot, err := filepath.Abs(candidate)
	if err != nil {
		return "", false
	}
	rel, err := filepath.Rel(absDir, absShot)
	if err != nil || rel == "" || rel == "." || filepath.IsAbs(rel) || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return "", false
	}
	return filepath.ToSlash(rel), true
}

func loadTraceEvents(path string) ([]traceEvent, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	var events []traceEvent
	scanner := bufio.NewScanner(f)
	scanner.Buffer(make([]byte, 0, 64*1024), 4*1024*1024)
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" {
			continue
		}
		var ev traceEvent
		if err := json.Unmarshal([]byte(line), &ev); err != nil {
			continue
		}
		events = append(events, ev)
	}
	if err := scanner.Err(); err != nil {
		return nil, err
	}
	return events, nil
}

func renderTraceHTML(sourcePath string, events []traceEvent) string {
	var b strings.Builder
	b.WriteString(`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src 'self'; style-src 'unsafe-inline'">
<title>Stratacat Agent Trace</title>
<style>
  body { font-family: system-ui, -apple-system, sans-serif; background: #0f131a; color: #e6ecf5; margin: 0; padding: 24px; }
  h1 { margin: 0 0 8px; font-size: 20px; }
  .meta { color: #8b9ab2; font-size: 13px; margin-bottom: 18px; }
  table { width: 100%; border-collapse: collapse; background: #161c26; border: 1px solid #263042; }
  th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid #222b3a; font-size: 13px; vertical-align: top; }
  th { background: #1b2230; color: #9db0cd; font-weight: 600; }
  .badge { display: inline-block; padding: 2px 6px; font-size: 11px; font-weight: 600; text-transform: uppercase; }
  .ok { background: #163a2b; color: #6ee7b7; }
  .err { background: #451a24; color: #fda4af; }
  pre { margin: 6px 0 0; padding: 8px; background: #0d1117; border: 1px solid #263042; overflow-x: auto; font-size: 12px; }
  img.shot { max-width: 320px; margin-top: 6px; border: 1px solid #334155; display: block; }
  code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
</style>
</head>
<body>
<h1>Stratacat Agent Action Trace</h1>
`)
	fmt.Fprintf(&b, "<div class=\"meta\">Source: <code>%s</code> | Events: %d</div>\n", html.EscapeString(sourcePath), len(events))
	b.WriteString("<table><thead><tr><th>Time</th><th>Method</th><th>Tab</th><th>Outcome</th><th>Duration</th><th>Details</th></tr></thead><tbody>\n")
	traceDir := filepath.Dir(sourcePath)
	for _, ev := range events {
		okClass := "ok"
		if ev.Outcome != "ok" && ev.Outcome != "done" && ev.Outcome != "ready" && ev.Outcome != "matched" {
			okClass = "err"
		}
		b.WriteString("<tr>")
		fmt.Fprintf(&b, "<td><code>%s</code></td>", html.EscapeString(ev.TS))
		fmt.Fprintf(&b, "<td><code>%s</code>", html.EscapeString(ev.Method))
		if ev.Ref != "" {
			fmt.Fprintf(&b, " <code>%s</code>", html.EscapeString(ev.Ref))
		}
		b.WriteString("</td>")
		fmt.Fprintf(&b, "<td><code>%s</code></td>", html.EscapeString(ev.TabID))
		fmt.Fprintf(&b, "<td><span class=\"badge %s\">%s</span></td>", okClass, html.EscapeString(ev.Outcome))
		fmt.Fprintf(&b, "<td>%dms</td>", ev.MS)
		b.WriteString("<td>")
		if ev.URL != "" {
			fmt.Fprintf(&b, "<div><code>%s</code></div>", html.EscapeString(ev.URL))
		}
		if ev.ErrorCode != "" || ev.Detail != "" {
			fmt.Fprintf(&b, "<div>%s %s</div>", html.EscapeString(ev.ErrorCode), html.EscapeString(ev.Detail))
		}
		if ev.ErrorScreenshot != "" {
			if rel, ok := safeRelativeTraceShot(traceDir, ev.ErrorScreenshot); ok {
				escaped := html.EscapeString(rel)
				fmt.Fprintf(&b, "<img class=\"shot\" src=\"%s\" alt=\"error screenshot\">", escaped)
			}
		}
		if ev.SnapshotLines != "" {
			fmt.Fprintf(&b, "<details><summary>Compact snapshot</summary><pre>%s</pre></details>", html.EscapeString(ev.SnapshotLines))
		}
		b.WriteString("</td></tr>\n")
	}
	b.WriteString("</tbody></table></body></html>\n")
	return b.String()
}
