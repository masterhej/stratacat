#!/usr/bin/env bash
# shellcheck source-path=SCRIPTDIR
set -euo pipefail
# shellcheck source=common.sh
source "$(dirname -- "${BASH_SOURCE[0]}")/common.sh"

test_xdg_dir=$(mktemp -d)
trap 'rm -rf -- "$test_xdg_dir"' EXIT
export XDG_CONFIG_HOME="$test_xdg_dir/config"
export XDG_CACHE_HOME="$test_xdg_dir/cache"
mkdir -- "$XDG_CONFIG_HOME" "$XDG_CACHE_HOME"

if (( $# == 0 )); then
    node "$repo_dir/scripts/gen-agent-contract.mjs" --check
    node --test "$repo_dir/tests/unit/"*.test.mjs
    node --test "$overlay_dir/browser/components/brandbrowser/content/brand-ui.test.mjs"
    go test -C "$repo_dir/tools/vpn-bridge" -count=1 -race ./...
    go test -C "$repo_dir/tools/agent-mcp" -count=1 -race ./...
fi

enter_source
require_build
if (( $# > 0 )); then
    run_mach test "$@"
else
    run_mach xpcshell-test browser/components/brandbrowser/tests/unit/
    run_mach mochitest --headless browser/components/brandbrowser/tests/browser/
fi
