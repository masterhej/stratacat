#!/usr/bin/env bash
# shellcheck source-path=SCRIPTDIR
set -euo pipefail

stratacat_version=1.2.2
desktop_icon_sizes=(16 22 24 32 48 64 128 256)

die() {
    printf 'Stratacat: %s\n' "$*" >&2
    exit 1
}

linux_platform() {
    local version loader
    version=$(ldd --version 2>&1) || :
    case "$version" in
        *musl*) printf '%s\n' alpine; return ;;
        *GLIBC*|*"GNU libc"*) printf '%s\n' linux; return ;;
    esac
    for loader in /lib/ld-musl-*.so.1; do
        if [[ -e "$loader" ]]; then
            printf '%s\n' alpine
            return
        fi
    done
    printf '%s\n' linux
}

# Mach sources its mozconfig in a POSIX shell, while this library requires Bash.
if [[ ${BASH_SOURCE[0]} == "$0" && ${1:-} == --linux-platform ]]; then
    linux_platform
    exit
fi

latest_build_pointer() {
    printf '%s/build/latest-obj-dir\n' "$repo_dir"
}

# The launcher only needs checkout and desktop integration settings.
if [[ ${stratacat_launcher_only:-} == 1 ]]; then
    return 0
fi

repo_dir=${STRATACAT_REPO_DIR:-${BRANDBROWSER_REPO_DIR:-$(dirname -- "${BASH_SOURCE[0]}")/..}}
repo_dir=$(CDPATH= cd -- "$repo_dir" && pwd -P) || die "Could not resolve repository directory"
build_dir="$repo_dir/build"
patch_dir="$repo_dir/patches"
overlay_dir="$repo_dir/overlay"

[[ -f "$repo_dir/upstream.lock" ]] || die "Missing $repo_dir/upstream.lock"
# shellcheck source=../upstream.lock
source "$repo_dir/upstream.lock"
archive="$build_dir/downloads/$UPSTREAM_TARBALL"
ublock_xpi="$build_dir/downloads/$UBLOCK_ORIGIN_XPI"
localcdn_xpi="$build_dir/downloads/$LOCALCDN_XPI"

shell_path() {
    if command -v cygpath >/dev/null; then
        cygpath -u -- "${1%$'\r'}"
    else
        printf '%s\n' "$1"
    fi
}

mach_path() {
    if [[ -z ${1:-} ]]; then
        printf '\n'
    elif command -v cygpath >/dev/null; then
        cygpath -m -- "${1%$'\r'}"
    else
        printf '%s\n' "$1"
    fi
}

mozillabuild_python() {
    if [[ -n ${MOZILLABUILD:-} ]]; then
        shell_path "${MOZILLABUILD%/}/python3/python.exe"
    fi
}

find_mach_python() {
    local python managed_python configured_python=
    if [[ -n ${STRATACAT_PYTHON:-} ]]; then
        configured_python=$(shell_path "$STRATACAT_PYTHON") || return
    fi
    for python in "$configured_python" python3.12; do
        if [[ -n "$python" ]] && is_python_312 "$python"; then
            printf '%s\n' "$python"
            return
        fi
    done
    if command -v uv >/dev/null && managed_python=$(uv python find --managed-python 3.12 2>/dev/null); then
        shell_path "$managed_python"
        return
    fi
    for python in "$(mozillabuild_python)" python3 python; do
        if [[ -n "$python" ]] && is_python_312 "$python"; then
            printf '%s\n' "$python"
            return
        fi
    done
    return 1
}

is_python_312() {
    "$1" -c 'import sys; sys.exit(sys.version_info[:2] != (3, 12))' >/dev/null 2>&1
}

portable_python() {
    local python
    for python in python3 python3.12 "$(mozillabuild_python)" python; do
        if [[ -n "$python" ]] && "$python" -c 'import sys; sys.exit(sys.version_info[0] != 3)' >/dev/null 2>&1; then
            "$python" "$@"
            return
        fi
    done
    python=$(find_mach_python) || die "Install Python 3 or set STRATACAT_PYTHON to Python 3.12."
    "$python" "$@"
}

sha256_digest() {
    local result
    if command -v sha256sum >/dev/null; then
        result=$(sha256sum -b) || return
    elif command -v shasum >/dev/null; then
        result=$(shasum -a 256 -b) || return
    else
        result=$(portable_python -c '
import hashlib
import sys

digest = hashlib.sha256()
for block in iter(lambda: sys.stdin.buffer.read(1024 * 1024), b""):
    digest.update(block)
print(digest.hexdigest())
') || return
    fi
    result=${result%$'\r'}
    printf '%s\n' "${result%% *}"
}

# Merge BuildLab artifacts into the Linux release manifest under the same lock
# as package.sh. Each name is relative to the output directory.
update_linux_checksums() (
    CDPATH= cd -- "$1"
    shift
    exec 8<.
    flock -x 8
    local sums
    sums=$(mktemp .checksums.XXXXXXXX)
    trap 'rm -f -- "$sums"' EXIT
    if [[ -f SHA256SUMS ]]; then
        awk -v names="$*" 'BEGIN { split(names, list); for (i in list) drop[list[i]] = 1 }
            !($2 in drop)' SHA256SUMS > "$sums"
    fi
    sha256sum -- "$@" >> "$sums"
    chmod 644 "$sums"
    mv -f -- "$sums" SHA256SUMS
)

verify_sha256() {
    local actual
    actual=$(sha256_digest < "$2") && [[ "$actual" == "$1" ]]
}

verify_archive() {
    verify_sha256 "$UPSTREAM_SHA256" "$1"
}

verify_ublock_xpi() {
    verify_sha256 "$UBLOCK_ORIGIN_SHA256" "$1"
}

verify_localcdn_xpi() {
    verify_sha256 "$LOCALCDN_SHA256" "$1"
}

ensure_xpi() (
    local xpi="$1" url="$2" verify="$3" download
    local filename="${xpi##*/}"
    if [[ -f "$xpi" ]] && "$verify" "$xpi"; then
        return 0
    fi

    mkdir -p -- "$(dirname -- "$xpi")"
    download=$(mktemp "$xpi.part.XXXXXXXX")
    trap 'rm -f -- "$download"' EXIT
    curl --http1.1 --fail --location --silent --show-error --retry 5 --retry-delay 3 --retry-all-errors --output "$download" "$url" ||
        die "Failed to download $filename"
    "$verify" "$download" || die "SHA-256 mismatch for $filename"
    [[ ! -d "$xpi" ]] || die "Expected a file at $xpi"
    mv -f -- "$download" "$xpi"
)

ensure_ublock_xpi() {
    ensure_xpi "$ublock_xpi" "$UBLOCK_ORIGIN_URL" verify_ublock_xpi
}

ensure_localcdn_xpi() {
    ensure_xpi "$localcdn_xpi" "$LOCALCDN_URL" verify_localcdn_xpi
}

hash_overlay_entries() {
    portable_python - <<'PY'
import hashlib
import os
from pathlib import Path
import stat
import sys

def raise_walk_error(error):
    raise error

root = Path("overlay")
paths = [root]
for directory, dirs, files in os.walk(root, onerror=raise_walk_error):
    paths.extend(Path(directory, name) for name in dirs + files)

# Preserve the existing cache-key format, including bytewise path ordering.
kinds = {
    stat.S_IFREG: "regular file",
    stat.S_IFDIR: "directory",
    stat.S_IFLNK: "symbolic link",
    stat.S_IFBLK: "block special file",
    stat.S_IFCHR: "character special file",
    stat.S_IFIFO: "fifo",
    stat.S_IFSOCK: "socket",
}
out = sys.stdout.buffer
for path in sorted(paths, key=lambda entry: os.fsencode(entry.as_posix())):
    info = path.lstat()
    mode = info.st_mode
    kind = kinds[stat.S_IFMT(mode)]
    if stat.S_ISREG(mode) and not info.st_size:
        kind = "regular empty file"
    out.write(os.fsencode(path.as_posix()) + b"\0")
    out.write(f"{kind}\0{stat.S_IMODE(mode):o}\0".encode("ascii"))
    if stat.S_ISLNK(mode):
        out.write(os.fsencode(os.readlink(path)) + b"\0")
    elif stat.S_ISREG(mode):
        digest = hashlib.sha256()
        with path.open("rb") as stream:
            for block in iter(lambda: stream.read(1024 * 1024), b""):
                digest.update(block)
        out.write(digest.hexdigest().encode("ascii") + b"  -\n")
PY
}

hash_patch_entries() {
    local path digest prefix
    for path in "$@"; do
        digest=$(sha256_digest < "$path") || return
        prefix=
        if [[ "$path" == *$'\n'* || "$path" == *\\* || "$path" == *$'\r'* ]]; then
            prefix='\'
            path=${path//\\/\\\\}
            path=${path//$'\n'/\\n}
            path=${path//$'\r'/\\r}
        fi
        printf '%s%s  %s\n' "$prefix" "$digest" "$path"
    done
}

resolve_path() {
    local path
    path=$(portable_python -c '
from pathlib import Path
import sys

print(Path(sys.argv[1]).resolve(strict=sys.argv[2] == "existing").as_posix())
' "$1" "${2:-}") || return
    shell_path "$path"
}

select_source() {
    local series="$patch_dir/series" patch patch_id cache_root pinned_root provenance
    [[ -f "$series" ]] || die "Missing $series"
    patches=()
    while IFS= read -r patch || [[ -n "$patch" ]]; do
        patch=${patch%%#*}
        patch=${patch#"${patch%%[![:space:]]*}"}
        patch=${patch%"${patch##*[![:space:]]}"}
        [[ -n "$patch" ]] || continue
        [[ -f "$patch_dir/$patch" ]] || die "Missing patch listed in $series: $patch_dir/$patch"
        patches+=("$patch_dir/$patch")
    done < "$series"
    (( ${#patches[@]} > 0 )) || die "No Firefox patches listed in $series"

    patch_id=$(
        CDPATH= cd -- "$repo_dir" && {
            hash_patch_entries patches/series "${patches[@]#"$repo_dir/"}" || exit 1
            if [[ -e "$overlay_dir" || -L "$overlay_dir" ]]; then
                [[ -d "$overlay_dir" && ! -L "$overlay_dir" ]] || exit 1
                hash_overlay_entries
            fi
        } | sha256_digest
    ) || die "Could not hash patch and overlay inputs"
    pinned_root=$(resolve_path "$build_dir/$UPSTREAM_EXTRACTED_DIR")
    cache_root="$pinned_root"
    upstream_dir=${STRATACAT_UPSTREAM_DIR:-${BRANDBROWSER_UPSTREAM_DIR:-}}
    if [[ -n "$upstream_dir" ]]; then
        upstream_dir=$(resolve_path "$upstream_dir" existing) ||
            die "Could not resolve upstream override"
        provenance=$(printf '%s\0' "$upstream_dir" | sha256_digest)
        cache_root="$build_dir/upstream-overrides/$provenance/$UPSTREAM_EXTRACTED_DIR"
    fi
    local default_source="$cache_root/${UPSTREAM_SHA256:0:16}-${patch_id:0:16}"
    source_dir=$(resolve_path "${STRATACAT_SRC_DIR:-${BRANDBROWSER_SRC_DIR:-$default_source}}")
    if [[ -n "$upstream_dir" && ( "$source_dir" == "$pinned_root" || "$source_dir" == "$pinned_root/"* ) ]]; then
        die "Upstream overrides cannot use the pinned upstream source cache: $source_dir"
    fi
    obj_dir=$(resolve_path "${STRATACAT_OBJ_DIR:-${BRANDBROWSER_OBJ_DIR:-$source_dir/obj-brand-browser}}")
}

hold_directory_lock() {
    local lock_dir=$1 unused
    # The owning shell keeps the pipe open, even if it installs its own EXIT trap.
    IFS= read -r unused || :
    rmdir -- "$lock_dir"
}

keep_lock_descriptor() {
    # Bash 3.2 on macOS requires literal numbers on the left of a redirection.
    case "$1" in
        7) exec 7>&6 ;;
        9) exec 9>&6 ;;
        *) die "Unsupported lock descriptor $1" ;;
    esac
}

acquire_lock() {
    local lock_path=$1 fd=$2 attempts=0 lock_dir="$1.d"
    if command -v flock >/dev/null; then
        keep_lock_descriptor "$fd" 6>"$lock_path"
        flock -x "$fd" || die "Could not lock $lock_path"
    elif portable_python -c 'import fcntl' 2>/dev/null; then
        keep_lock_descriptor "$fd" 6>"$lock_path"
        portable_python -c 'import fcntl, sys; fcntl.flock(int(sys.argv[1]), fcntl.LOCK_EX)' "$fd" ||
            die "Could not lock $lock_path"
    else
        until mkdir -- "$lock_dir" 2>/dev/null; do
            (( attempts < 120 )) ||
                die "Could not lock $lock_dir. Check for an active process before removing it."
            attempts=$((attempts + 1))
            sleep 1
        done
        keep_lock_descriptor "$fd" 6> >(hold_directory_lock "$lock_dir")
    fi
}

enter_source() {
    select_source
    [[ -f "$source_dir/mach" ]] || die "Missing $source_dir/mach. Run scripts/apply-patches.sh first."
    acquire_lock "$source_dir/.mach.lock" 9
    mkdir -p -- "$(dirname -- "$obj_dir")"
    acquire_lock "$obj_dir.mach.lock" 7
    CDPATH= cd -- "$source_dir"
}

require_build() {
    [[ -f "$obj_dir/dist/bin/application.ini" ]] ||
        die "Missing $obj_dir/dist/bin/application.ini. Run scripts/build.sh first."
}

run_mach() {
    local python
    local -x PATH="$PATH${HOME:+:$HOME/.cargo/bin}"
    if [[ $(uname -s) == Linux && -x /opt/rocm/lib/llvm/bin/ld.lld ]] && ! command -v ld.lld >/dev/null; then
        PATH="/opt/rocm/lib/llvm/bin:$PATH"
    fi

    python=$(find_mach_python) || die "Install Python 3.12 or run uv python install 3.12."
    local mach_repo mach_src mach_obj mach_upstream mach_mozconfig mach_ceiling
    mach_repo=$(mach_path "$repo_dir")
    mach_src=$(mach_path "$source_dir")
    mach_obj=$(mach_path "$obj_dir")
    mach_upstream=$(mach_path "$upstream_dir")
    mach_mozconfig=$(mach_path "${MOZCONFIG:-$repo_dir/scripts/mozconfig}")
    mach_ceiling=$(mach_path "$(dirname -- "$source_dir")")
    STRATACAT_REPO_DIR="$mach_repo" BRANDBROWSER_REPO_DIR="$mach_repo" \
    STRATACAT_SRC_DIR="$mach_src" BRANDBROWSER_SRC_DIR="$mach_src" \
    STRATACAT_OBJ_DIR="$mach_obj" BRANDBROWSER_OBJ_DIR="$mach_obj" \
    STRATACAT_UPSTREAM_DIR="$mach_upstream" BRANDBROWSER_UPSTREAM_DIR="$mach_upstream" \
        MACH_BUILD_PYTHON_NATIVE_PACKAGE_SOURCE=none \
        MOZCONFIG="$mach_mozconfig" \
        GIT_CEILING_DIRECTORIES="$mach_ceiling" \
        "$python" ./mach "$@" 7>&- 9>&-
}
