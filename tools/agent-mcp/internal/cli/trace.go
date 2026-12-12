package cli

import (
	"archive/zip"
	"bufio"
	"encoding/base64"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"html"
	"io"
	"net/http"
	"os"
	"path"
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

type traceInput struct {
	events        []traceEvent
	displayPath   string
	assetDir      string
	fromZip       bool
	frameMetadata []json.RawMessage
	cleanup       func()
}

func runTraceCommand(sub string, args []string, o options, out io.Writer) error {
	if sub != "view" && sub != "replay" {
		return invalidParamsError(fmt.Errorf("unknown trace subcommand %q (expected: view or replay)", sub))
	}
	fs := flag.NewFlagSet("trace "+sub, flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	fs.Usage = func() {}
	o.flags(fs)
	outPath := fs.String("out", "", "Destination HTML report path (default: trace.html next to the input)")
	if err := parseFlags(fs, args); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			fmt.Fprintf(out, "Usage: stratacat-agent trace %s <trace.jsonl|trace.zip|dir>", sub)
			if sub == "view" {
				fmt.Fprint(out, " [--out report.html]")
			}
			fmt.Fprintln(out)
		}
		return usageOrInvalidParams(err)
	}
	if fs.NArg() < 1 {
		return invalidParamsError(fmt.Errorf("trace %s requires <trace.jsonl|trace.zip|dir>", sub))
	}
	input, err := openTraceInput(fs.Arg(0))
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return withErrorCode("not_found", err)
		}
		var rep *reportedError
		if errors.As(err, &rep) {
			return err
		}
		return invalidParamsError(err)
	}
	defer input.cleanup()

	if sub == "replay" {
		return printJSON(out, map[string]any{
			"ok":             true,
			"source":         cleanAbsPath(input.displayPath),
			"events":         input.events,
			"event_count":    len(input.events),
			"frames":         len(input.frameMetadata),
			"frame_metadata": input.frameMetadata,
		}, o.compact)
	}

	dest := *outPath
	if dest == "" {
		dest = filepath.Join(filepath.Dir(input.displayPath), "trace.html")
	}
	if info, err := os.Lstat(dest); err == nil {
		if info.Mode()&os.ModeSymlink != 0 {
			return withErrorCode("symlink_rejected", fmt.Errorf("refusing to write trace HTML through symlink: %s", dest))
		}
		if info.IsDir() {
			return invalidParamsError(fmt.Errorf("trace HTML destination is a directory: %s", dest))
		}
	}
	rendered := renderTraceHTML(input, input.events)
	if err := writePrivateFileAtomic(dest, []byte(rendered)); err != nil {
		return err
	}
	return printJSON(out, map[string]any{
		"ok":     true,
		"source": cleanAbsPath(input.displayPath),
		"html":   cleanAbsPath(dest),
		"events": len(input.events),
		"frames": len(input.frameMetadata),
	}, o.compact)
}

func openTraceInput(inputPath string) (*traceInput, error) {
	resolved := inputPath
	zipPath := ""
	if st, err := os.Stat(inputPath); err == nil && st.IsDir() {
		jsonl := filepath.Join(inputPath, "trace.jsonl")
		if _, err := os.Stat(jsonl); err == nil {
			resolved = jsonl
		} else {
			entries, readErr := os.ReadDir(inputPath)
			if readErr != nil {
				return nil, readErr
			}
			for _, entry := range entries {
				name := entry.Name()
				if !entry.IsDir() && strings.EqualFold(filepath.Ext(name), ".zip") {
					if zipPath != "" {
						return nil, fmt.Errorf("trace directory contains multiple .zip archives; pass one explicitly")
					}
					zipPath = filepath.Join(inputPath, name)
				}
			}
			if zipPath == "" {
				return nil, fmt.Errorf("trace directory contains neither trace.jsonl nor a .zip archive: %s", inputPath)
			}
			resolved = zipPath
		}
	}
	if strings.EqualFold(filepath.Ext(resolved), ".zip") {
		return openZipTraceInput(resolved)
	}
	events, err := loadTraceEvents(resolved)
	if err != nil {
		return nil, err
	}
	return &traceInput{
		events:      events,
		displayPath: resolved,
		assetDir:    filepath.Dir(resolved),
		cleanup:     func() {},
	}, nil
}

func openZipTraceInput(zipPath string) (*traceInput, error) {
	const (
		maxFiles     = 512
		maxTotalSize = 256 << 20
		maxFileSize  = 64 << 20
	)
	return openZipTraceInputWithLimits(zipPath, maxFiles, maxFileSize, maxTotalSize)
}

func openZipTraceInputWithLimits(zipPath string, maxFiles int, maxFileSize, maxTotalSize uint64) (*traceInput, error) {
	reader, err := zip.OpenReader(zipPath)
	if err != nil {
		return nil, fmt.Errorf("open trace zip archive: %w", err)
	}
	defer reader.Close()
	tmp, err := os.MkdirTemp("", "stratacat-trace-*")
	if err != nil {
		return nil, err
	}
	ok := false
	defer func() {
		if !ok {
			os.RemoveAll(tmp)
		}
	}()
	if err := os.Chmod(tmp, 0700); err != nil {
		return nil, err
	}

	traceRel := ""
	var frameMetadata []json.RawMessage
	files := 0
	var total uint64
	for _, zf := range reader.File {
		if zf.Mode()&os.ModeSymlink != 0 {
			return nil, withErrorCode("symlink_rejected", fmt.Errorf("trace zip archive contains disallowed symlink member: %s", zf.Name))
		}
		rel, valid := safeZipMemberName(zf.Name)
		if !valid {
			return nil, invalidParamsError(fmt.Errorf("trace zip archive contains unsafe member path: %s", zf.Name))
		}
		if zf.FileInfo().IsDir() {
			continue
		}
		files++
		if files > maxFiles || zf.UncompressedSize64 > maxFileSize || zf.UncompressedSize64 > maxTotalSize-total {
			return nil, invalidParamsError(errors.New("trace zip archive exceeds safe extraction limits"))
		}
		remaining := maxTotalSize - total
		limit := uint64(maxFileSize)
		if remaining < limit {
			limit = remaining
		}
		data, err := readZipMember(zf, limit)
		if err != nil {
			return nil, invalidParamsError(err)
		}
		total += uint64(len(data))
		dest := filepath.Join(tmp, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(dest), 0700); err != nil {
			return nil, err
		}
		if err := os.WriteFile(dest, data, 0600); err != nil {
			return nil, err
		}
		lower := strings.ToLower(rel)
		if lower == "trace.jsonl" {
			traceRel = rel
		} else if traceRel == "" && path.Base(lower) == "trace.jsonl" {
			traceRel = rel
		}
		if isTraceFrameMetadata(lower) && len(frameMetadata) < 1000 {
			var decoded json.RawMessage
			if err := json.Unmarshal(data, &decoded); err == nil && len(decoded) != 0 {
				frameMetadata = append(frameMetadata, decoded)
			} else {
				encoded, _ := json.Marshal(string(data))
				frameMetadata = append(frameMetadata, json.RawMessage(encoded))
			}
		}
	}
	if traceRel == "" {
		return nil, fmt.Errorf("trace zip archive does not contain trace.jsonl: %s", zipPath)
	}
	events, err := loadTraceEvents(filepath.Join(tmp, filepath.FromSlash(traceRel)))
	if err != nil {
		return nil, err
	}
	ok = true
	return &traceInput{
		events:        events,
		displayPath:   zipPath,
		assetDir:      tmp,
		fromZip:       true,
		frameMetadata: frameMetadata,
		cleanup:       func() { os.RemoveAll(tmp) },
	}, nil
}

func safeZipMemberName(name string) (string, bool) {
	if name == "" || strings.HasPrefix(name, "/") || strings.Contains(name, "\\") || strings.Contains(name, ":") || strings.ContainsRune(name, '\x00') {
		return "", false
	}
	for _, segment := range strings.Split(name, "/") {
		if segment == ".." {
			return "", false
		}
	}
	clean := path.Clean(name)
	if clean == "." || clean == ".." || strings.HasPrefix(clean, "../") || path.IsAbs(clean) || !filepath.IsLocal(filepath.FromSlash(clean)) {
		return "", false
	}
	return clean, true
}

func readZipMember(zf *zip.File, maxSize uint64) ([]byte, error) {
	r, err := zf.Open()
	if err != nil {
		return nil, err
	}
	defer r.Close()
	data, err := io.ReadAll(io.LimitReader(r, int64(maxSize)+1))
	if err != nil {
		return nil, err
	}
	if uint64(len(data)) > maxSize {
		return nil, fmt.Errorf("zip member %s exceeds size limit", zf.Name)
	}
	return data, nil
}

func isTraceFrameMetadata(lower string) bool {
	if lower == "frames.json" || lower == "frame-metadata.json" || lower == "metadata.json" {
		return true
	}
	return strings.HasSuffix(lower, ".json") &&
		(strings.HasPrefix(lower, "frames/") || strings.HasPrefix(lower, "frame_metadata/"))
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

func traceImageReference(input *traceInput, rawShot string) (string, bool) {
	if input.fromZip {
		return embeddedZipTraceImage(input.assetDir, rawShot)
	}
	return safeRelativeTraceShot(input.assetDir, rawShot)
}

func embeddedZipTraceImage(assetDir, rawShot string) (string, bool) {
	shot := strings.TrimSpace(rawShot)
	lower := strings.ToLower(shot)
	if shot == "" || strings.Contains(shot, "://") || strings.HasPrefix(lower, "javascript:") || strings.HasPrefix(lower, "data:") || strings.Contains(shot, "..") {
		return "", false
	}
	clean := path.Clean(strings.TrimPrefix(filepath.ToSlash(shot), "/"))
	if clean == "." || path.IsAbs(clean) {
		return "", false
	}
	candidate := filepath.Join(assetDir, filepath.FromSlash(clean))
	if st, err := os.Lstat(candidate); err != nil || !st.Mode().IsRegular() {
		base := path.Base(clean)
		candidate = ""
		_ = filepath.WalkDir(assetDir, func(p string, d os.DirEntry, err error) error {
			if err != nil || d.IsDir() || candidate != "" {
				return nil
			}
			if d.Name() == base {
				candidate = p
			}
			return nil
		})
		if candidate == "" {
			return "", false
		}
	}
	const maxImageBytes = 32 << 20
	info, err := os.Stat(candidate)
	if err != nil || info.Size() > maxImageBytes {
		return "", false
	}
	data, err := os.ReadFile(candidate)
	if err != nil {
		return "", false
	}
	mime := ""
	switch strings.ToLower(filepath.Ext(candidate)) {
	case ".jpg", ".jpeg":
		mime = "image/jpeg"
	case ".png":
		mime = "image/png"
	case ".webp":
		mime = "image/webp"
	case ".gif":
		mime = "image/gif"
	default:
		sample := data
		if len(sample) > 512 {
			sample = sample[:512]
		}
		mime = http.DetectContentType(sample)
	}
	if !strings.HasPrefix(mime, "image/") {
		return "", false
	}
	return "data:" + mime + ";base64," + base64.StdEncoding.EncodeToString(data), true
}

func renderTraceHTML(input *traceInput, events []traceEvent) string {
	var b strings.Builder
	b.WriteString(`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'">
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
	fmt.Fprintf(&b, "<div class=\"meta\">Source: <code>%s</code> | Events: %d | Frame metadata records: %d</div>\n", html.EscapeString(input.displayPath), len(events), len(input.frameMetadata))
	if len(input.frameMetadata) != 0 {
		metadataJSON, err := json.MarshalIndent(input.frameMetadata, "", "  ")
		if err == nil {
			fmt.Fprintf(&b, "<details><summary>Frame metadata</summary><pre>%s</pre></details>\n", html.EscapeString(string(metadataJSON)))
		}
	}
	b.WriteString("<table><thead><tr><th>Time</th><th>Method</th><th>Tab</th><th>Outcome</th><th>Duration</th><th>Details</th></tr></thead><tbody>\n")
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
			if src, ok := traceImageReference(input, ev.ErrorScreenshot); ok {
				fmt.Fprintf(&b, "<img class=\"shot\" src=\"%s\" alt=\"error screenshot\">", html.EscapeString(src))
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
