#!/usr/bin/env bash
# shellcheck source-path=SCRIPTDIR
set -euo pipefail
# shellcheck source=common.sh
source "$(dirname -- "${BASH_SOURCE[0]}")/common.sh"

test_xdg_dir=$(mktemp -d)
purge_marker=
restore_purge_marker=0
cleanup() {
    if (( restore_purge_marker )) && [[ -n "$purge_marker" && -d "${purge_marker%/*}" ]]; then
        touch -- "$purge_marker"
    fi
    rm -rf -- "$test_xdg_dir"
}
trap cleanup EXIT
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
purge_marker="$obj_dir/dist/bin/browser/.purgecaches"
if [[ -e "$purge_marker" ]]; then
    restore_purge_marker=1
fi
if (( $# > 0 )); then
    run_mach test "$@"
else
    run_mach xpcshell-test browser/components/brandbrowser/tests/unit/
    run_mach mochitest --headless browser/components/brandbrowser/tests/browser/
fi
