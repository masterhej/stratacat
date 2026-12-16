package cli

import (
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"strings"

	"brandbrowser-agent/internal/client"
	"brandbrowser-agent/internal/secrets"
)

func explicitSecretTarget(target client.Target) bool {
	return strings.TrimSpace(target.Socket) != "" ||
		strings.TrimSpace(target.SocketDir) != "" ||
		strings.TrimSpace(target.Profile) != "" ||
		strings.TrimSpace(target.Instance) != "" ||
		strings.TrimSpace(client.AgentSocketEnv()) != "" ||
		strings.TrimSpace(client.AgentSocketDirEnv()) != "" ||
		strings.TrimSpace(client.AgentInstanceEnv()) != ""
}

func secretCommandVaultPath(o options, vaultFlag string) (string, error) {
	if strings.TrimSpace(vaultFlag) != "" {
		return secrets.ResolveGeneratedVaultPath(vaultFlag, "", false)
	}
	if strings.TrimSpace(os.Getenv("STRATACAT_GENERATED_SECRETS_FILE")) != "" {
		return secrets.ResolveGeneratedVaultPath("", "", false)
	}
	d, err := o.target.Resolve()
	if err == nil {
		return secrets.ResolveGeneratedVaultPath("", d.EffectiveProfileDir(), true)
	}
	if explicitSecretTarget(o.target) {
		return "", err
	}
	if len(client.DiscoverInDirs(o.target.SocketDir)) != 0 {
		return "", err
	}
	return secrets.ResolveGeneratedVaultPath("", "", false)
}

func runSecretCommand(sub string, args []string, o options, out io.Writer) error {
	fs := flag.NewFlagSet("secret "+sub, flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	fs.Usage = func() {}
	o.flags(fs)
	var origin string
	var vaultFile string
	fs.StringVar(&origin, "origin", "", "Filter by origin (e.g. https://example.com)")
	fs.StringVar(&vaultFile, "vault", "", "Override generated secrets vault path")
	printHelp := func() {
		fmt.Fprintf(out, "Usage: stratacat-agent secret %s [flags]\n", sub)
		fs.SetOutput(out)
		fs.PrintDefaults()
		fs.SetOutput(io.Discard)
	}
	if err := parseFlags(fs, args); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			printHelp()
		}
		return usageOrInvalidParams(err)
	}
	if sub != "list" && sub != "show" {
		return invalidParamsError(fmt.Errorf("unknown secret subcommand %q (expected list or show)", sub))
	}
	vaultFile, err := secretCommandVaultPath(o, vaultFile)
	if err != nil {
		return err
	}
	switch sub {
	case "list":
		entries, err := secrets.ListGenerated(vaultFile, o.brand, origin)
		if err != nil {
			return err
		}
		if o.compact {
			return printJSON(out, map[string]any{
				"vault_path": vaultFile,
				"entries":    entries,
			}, true)
		}
		if len(entries) == 0 {
			fmt.Fprintf(out, "No generated secrets found in %s\n", vaultFile)
			return nil
		}
		for _, e := range entries {
			fmt.Fprintf(out, "%s\t%s\t%s\t%s\n", e.Name, e.Brand, e.Origin, e.UpdatedAt)
		}
		return nil
	case "show":
		name := strings.TrimSpace(fs.Arg(0))
		if name == "" {
			return invalidParamsError(errors.New("usage: stratacat-agent secret show <name> [--origin URL] [--brand NAME]"))
		}
		entry, err := secrets.GetGenerated(vaultFile, name, o.brand, origin)
		if err != nil {
			return err
		}
		if o.compact {
			return printJSON(out, entry, true)
		}
		fmt.Fprintln(out, entry.Password)
		return nil
	default:
		return invalidParamsError(fmt.Errorf("unknown secret subcommand %q (expected list or show)", sub))
	}
}
