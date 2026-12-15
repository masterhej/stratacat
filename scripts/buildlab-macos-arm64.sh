#!/usr/bin/env bash
# Build, package, and natively runtime-verify Stratacat for macOS ARM64 inside a
# disposable BuildLab job directory, optionally backed by a persistent host cache
# (disable with STRATACAT_NO_CACHE=1) for toolchains, upstream downloads, and sccache.
set -euo pipefail

if [[ -z "${STRATACAT_CAFFEINATED:-}" ]] && command -v caffeinate >/dev/null 2>&1; then
  export STRATACAT_CAFFEINATED=1
  exec caffeinate -ims -- "$0" "$@"
fi

REPO_DIR=$(CDPATH= cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
JOB_TOOLS="$REPO_DIR/.job-tools"
ARTIFACTS_DIR="${BUILDLAB_ARTIFACTS:-$REPO_DIR/dist}"

mkdir -p "$JOB_TOOLS/bin" "$JOB_TOOLS/uv-stage" "$ARTIFACTS_DIR"
MNT="$JOB_TOOLS/dmg-mount"
WORK_LOCK=""
WORK_ROOT=""
WORK_SRC=""
WORK_OBJ=""
SCCACHE_BIN=""

stop_sccache_server() {
  if [[ -n "$SCCACHE_BIN" && -x "$SCCACHE_BIN" ]]; then
    "$SCCACHE_BIN" --stop-server >/dev/null 2>&1 || true
  fi
}

clean_work_dir() {
  if [[ -n "$WORK_SRC" ]]; then
    rm -rf -- "$WORK_SRC" 2>/dev/null || true
  fi
  if [[ -n "$WORK_OBJ" ]]; then
    rm -rf -- "$WORK_OBJ" 2>/dev/null || true
  fi
  if [[ -n "$WORK_ROOT" && -d "$WORK_ROOT" ]]; then
    find "$WORK_ROOT" -maxdepth 1 \( -name '.patch.*' -o -name '*.lock*' \) -exec rm -rf -- {} + 2>/dev/null || true
  fi
}

cleanup_job() {
  stop_sccache_server
  if mount | grep -Fq " on $MNT "; then
    hdiutil detach -force "$MNT" >/dev/null 2>&1 || true
  fi
  clean_work_dir
  if [[ -n "$WORK_LOCK" && -d "$WORK_LOCK" ]]; then
    rm -rf -- "$WORK_LOCK" 2>/dev/null || true
  fi
  chmod -R u+w "$JOB_TOOLS" 2>/dev/null || true
}
trap cleanup_job EXIT

# Opt-in-by-default persistent host cache (disable with STRATACAT_NO_CACHE=1).
USE_CACHE=1
if [[ "${STRATACAT_NO_CACHE:-0}" == "1" ]]; then
  USE_CACHE=0
fi
CACHE_ROOT="${STRATACAT_MACOS_CACHE_DIR:-$HOME/stratacat-cache}"
if (( USE_CACHE == 1 )); then
  if mkdir -p "$CACHE_ROOT" 2>/dev/null && touch "$CACHE_ROOT/.write-probe.$$" 2>/dev/null; then
    rm -f -- "$CACHE_ROOT/.write-probe.$$"
  else
    echo "Cache root $CACHE_ROOT is not writable; falling back to job-scoped staging."
    USE_CACHE=0
  fi
fi

if (( USE_CACHE == 1 )); then
  TOOL_CACHE="$CACHE_ROOT/tools/v1"
  CACHE_DOWNLOADS="$CACHE_ROOT/downloads"
  SCCACHE_DATA_DIR="$CACHE_ROOT/sccache"
  mkdir -p "$TOOL_CACHE/bin" "$CACHE_DOWNLOADS" "$SCCACHE_DATA_DIR"
  export MOZBUILD_STATE_PATH="$TOOL_CACHE/mb"
  export RUSTUP_HOME="$TOOL_CACHE/rustup"
  export CARGO_HOME="$TOOL_CACHE/cargo"
  export UV_CACHE_DIR="$TOOL_CACHE/uv-cache"
  export UV_PYTHON_INSTALL_DIR="$TOOL_CACHE/uv-python"
  export GOROOT="$TOOL_CACHE/go-1.27.5"
  export GOPATH="$JOB_TOOLS/gopath"
  export GOCACHE="$CACHE_ROOT/gocache"
  export GOMODCACHE="$CACHE_ROOT/gomodcache"
  export XDG_CACHE_HOME="$JOB_TOOLS/xdg-cache"
  export XDG_CONFIG_HOME="$JOB_TOOLS/xdg-config"
  export XDG_DATA_HOME="$JOB_TOOLS/xdg-data"

  # Acquire a canonical fixed workspace path inside the cache so compiler and
  # Rust source/objdir paths stay identical across BuildLab runs for sccache hits.
  cand_lock="$CACHE_ROOT/w.lock"
  if [[ -d "$cand_lock" && -f "$cand_lock/pid" ]]; then
    stale_pid=$(cat "$cand_lock/pid" 2>/dev/null || true)
    if [[ -n "$stale_pid" ]] && ! kill -0 "$stale_pid" 2>/dev/null; then
      rm -rf -- "$cand_lock"
    fi
  fi
  if mkdir "$cand_lock" 2>/dev/null; then
    printf '%s\n' "$$" > "$cand_lock/pid"
    WORK_LOCK="$cand_lock"
    WORK_ROOT="$CACHE_ROOT/w"
    mkdir -p "$WORK_ROOT"
    WORK_SRC="$WORK_ROOT/s"
    WORK_OBJ="$WORK_ROOT/o"
    clean_work_dir
    export STRATACAT_SRC_DIR="$WORK_SRC"
    export STRATACAT_OBJ_DIR="$WORK_OBJ"
  else
    echo "Canonical cache workspace lock $cand_lock is busy; using job-scoped build paths."
  fi
else
  TOOL_CACHE="$JOB_TOOLS"
  CACHE_DOWNLOADS=""
  SCCACHE_DATA_DIR=""
  export MOZBUILD_STATE_PATH="$JOB_TOOLS/mozbuild"
  export RUSTUP_HOME="$JOB_TOOLS/rustup"
  export CARGO_HOME="$JOB_TOOLS/cargo"
  export UV_CACHE_DIR="$JOB_TOOLS/uv-cache"
  export UV_PYTHON_INSTALL_DIR="$JOB_TOOLS/uv-python"
  export GOROOT="$JOB_TOOLS/go-1.27.5"
  export GOPATH="$JOB_TOOLS/gopath"
  export GOCACHE="$JOB_TOOLS/gocache"
  export GOMODCACHE="$JOB_TOOLS/gomodcache"
  export XDG_CACHE_HOME="$JOB_TOOLS/xdg-cache"
  export XDG_CONFIG_HOME="$JOB_TOOLS/xdg-config"
  export XDG_DATA_HOME="$JOB_TOOLS/xdg-data"
fi

if (( USE_CACHE == 1 )); then
  echo "=== [1/6] Staging macOS ARM64 toolchain using persistent cache at $CACHE_ROOT ==="
else
  echo "=== [1/6] Staging job-scoped macOS ARM64 toolchain in $JOB_TOOLS ==="
fi

# 1a. uv
UV_EXE="$TOOL_CACHE/bin/uv"
if [[ ! -f "$TOOL_CACHE/bin/.uv.ready" || ! -x "$UV_EXE" ]]; then
  rm -rf -- "$JOB_TOOLS/uv-stage"
  mkdir -p "$JOB_TOOLS/uv-stage" "$TOOL_CACHE/bin"
  curl --http1.1 -4 -fsSL --retry 5 --retry-all-errors --connect-timeout 15 --speed-time 30 --speed-limit 10240 \
    https://github.com/astral-sh/uv/releases/latest/download/uv-aarch64-apple-darwin.tar.gz \
    | tar -xz -C "$JOB_TOOLS/uv-stage"
  UV_BIN=$(find "$JOB_TOOLS/uv-stage" -maxdepth 3 -name uv -type f | head -n 1)
  [[ -n "$UV_BIN" ]] || { echo "Failed to locate extracted uv binary" >&2; exit 1; }
  install -m755 "$UV_BIN" "$UV_EXE.tmp.$$"
  mv -f -- "$UV_EXE.tmp.$$" "$UV_EXE"
  printf 'ok\n' > "$TOOL_CACHE/bin/.uv.ready"
fi

# 1b. Go 1.27.5
if [[ ! -f "$GOROOT/.ready" || ! -x "$GOROOT/bin/go" ]]; then
  rm -rf -- "$GOROOT"
  GO_TMP="$TOOL_CACHE/go-1.27.5.tmp.$$"
  rm -rf -- "$GO_TMP"
  mkdir -p "$GO_TMP"
  curl --http1.1 -4 -fsSL --retry 5 --retry-all-errors --connect-timeout 15 --speed-time 30 --speed-limit 10240 \
    https://dl.google.com/go/go1.27.5.darwin-arm64.tar.gz \
    | tar -xz -C "$GO_TMP"
  [[ -x "$GO_TMP/go/bin/go" ]] || { rm -rf -- "$GO_TMP"; echo "Failed to extract Go 1.27.5" >&2; exit 1; }
  mv -- "$GO_TMP/go" "$GOROOT"
  rmdir -- "$GO_TMP" 2>/dev/null || rm -rf -- "$GO_TMP"
  printf 'go1.27.5\n' > "$GOROOT/.ready"
fi

export PATH="$GOROOT/bin:$CARGO_HOME/bin:$TOOL_CACHE/bin:$JOB_TOOLS/bin:$PATH"

# 1c. Rust toolchain (pinned in cache once installed to keep rustc sccache keys stable)
if [[ ! -f "$RUSTUP_HOME/.ready" || ! -x "$CARGO_HOME/bin/rustc" || ! -x "$CARGO_HOME/bin/cargo" ]]; then
  rm -rf -- "$RUSTUP_HOME" "$CARGO_HOME"
  curl --http1.1 -4 -fsSL --retry 5 --retry-all-errors --connect-timeout 15 --speed-time 30 --speed-limit 10240 \
    -o "$JOB_TOOLS/bin/rustup-init" \
    https://static.rust-lang.org/rustup/dist/aarch64-apple-darwin/rustup-init
  chmod +x "$JOB_TOOLS/bin/rustup-init"
  RUSTUP_USE_CURL=1 "$JOB_TOOLS/bin/rustup-init" -y --no-modify-path --profile minimal --default-toolchain stable
  printf 'stable\n' > "$RUSTUP_HOME/.ready"
fi

# 1d. Node.js 22.21.1
NODE_DIR="$TOOL_CACHE/node-v22.21.1-darwin-arm64"
if [[ ! -f "$NODE_DIR/.ready" || ! -x "$NODE_DIR/bin/node" ]]; then
  rm -rf -- "$NODE_DIR"
  NODE_TMP="$TOOL_CACHE/node-22.21.1.tmp.$$"
  rm -rf -- "$NODE_TMP"
  mkdir -p "$NODE_TMP"
  curl --http1.1 -4 -fsSL --retry 5 --retry-all-errors --connect-timeout 15 --speed-time 30 --speed-limit 10240 \
    https://nodejs.org/dist/v22.21.1/node-v22.21.1-darwin-arm64.tar.xz \
    | tar -xJ -C "$NODE_TMP"
  [[ -x "$NODE_TMP/node-v22.21.1-darwin-arm64/bin/node" ]] || { rm -rf -- "$NODE_TMP"; echo "Failed to extract Node.js 22.21.1" >&2; exit 1; }
  mv -- "$NODE_TMP/node-v22.21.1-darwin-arm64" "$NODE_DIR"
  rmdir -- "$NODE_TMP" 2>/dev/null || rm -rf -- "$NODE_TMP"
  printf '22.21.1\n' > "$NODE_DIR/.ready"
fi
export PATH="$NODE_DIR/bin:$PATH"
export NODEJS="$NODE_DIR/bin/node"

# 1e. Python 3.12 via uv
STRATACAT_PYTHON=$("$UV_EXE" python find --managed-python 3.12 2>/dev/null || true)
if [[ -z "$STRATACAT_PYTHON" || ! -x "$STRATACAT_PYTHON" ]]; then
  "$UV_EXE" python install 3.12
  STRATACAT_PYTHON=$("$UV_EXE" python find --managed-python 3.12)
fi
export STRATACAT_PYTHON

# 1f. Mozilla's pinned macOS ARM64 clang-23 + ld64.lld + libclang toolchain
# (built against MacOSX27.2.sdk with full arm64e.x1 TAPI support; Apple CLT omits lld).
CLANG_URL="https://firefox-ci-tc.services.mozilla.com/api/queue/v1/task/B7EVYsFKR1S6z2mTbSCRHQ/artifacts/public/build/clang.tar.zst"
CLANG_SHA256="fca085c1929abfd98c30ee4a35a90325e25b12c9226a5cc7901af053a6df0ba6"
CLANG_DIR="$TOOL_CACHE/clang-${CLANG_SHA256:0:12}"
if [[ ! -f "$CLANG_DIR/.ready" || ! -x "$CLANG_DIR/bin/clang" || ! -x "$CLANG_DIR/bin/ld64.lld" ]]; then
  rm -rf -- "$CLANG_DIR"
  CLANG_TAR="$JOB_TOOLS/clang.tar.zst"
  CLANG_TMP="$TOOL_CACHE/clang.tmp.$$"
  rm -rf -- "$CLANG_TMP"
  mkdir -p "$CLANG_TMP"
  clang_fetched=0
  for _attempt in $(seq 1 20); do
    if curl --http1.1 -4 --fail --location --silent --show-error \
        --connect-timeout 20 --speed-time 30 --speed-limit 10240 \
        --continue-at - --output "$CLANG_TAR" "$CLANG_URL"; then
      clang_fetched=1
      break
    fi
    sleep 3
  done
  (( clang_fetched == 1 )) || { rm -rf -- "$CLANG_TMP"; echo "Failed to download Mozilla macOS ARM64 clang toolchain" >&2; exit 1; }
  actual_clang_sha=$(shasum -a 256 "$CLANG_TAR" | awk '{print $1}')
  [[ "$actual_clang_sha" == "$CLANG_SHA256" ]] || {
    rm -rf -- "$CLANG_TMP" "$CLANG_TAR"
    echo "SHA-256 mismatch for clang.tar.zst: got $actual_clang_sha expected $CLANG_SHA256" >&2
    exit 1
  }
  if ! tar -xf "$CLANG_TAR" -C "$CLANG_TMP" 2>/dev/null; then
    "$UV_EXE" run --python "$STRATACAT_PYTHON" --with zstandard python3 - "$CLANG_TAR" "$CLANG_TMP" <<'PY'
import sys, tarfile, zstandard
src, dst = sys.argv[1], sys.argv[2]
with open(src, "rb") as fh, zstandard.ZstdDecompressor().stream_reader(fh) as reader:
    with tarfile.open(fileobj=reader, mode="r|") as tf:
        tf.extractall(dst, filter="tar")
PY
  fi
  rm -f -- "$CLANG_TAR"
  [[ -x "$CLANG_TMP/clang/bin/clang" && -x "$CLANG_TMP/clang/bin/ld64.lld" ]] || {
    rm -rf -- "$CLANG_TMP"
    echo "Missing extracted clang or ld64.lld under $CLANG_TMP/clang/bin" >&2
    exit 1
  }
  mv -- "$CLANG_TMP/clang" "$CLANG_DIR"
  rmdir -- "$CLANG_TMP" 2>/dev/null || rm -rf -- "$CLANG_TMP"
  printf '%s\n' "$CLANG_SHA256" > "$CLANG_DIR/.ready"
fi
[[ -x "$CLANG_DIR/bin/clang" && -x "$CLANG_DIR/bin/ld64.lld" ]] || {
  echo "Missing extracted clang or ld64.lld under $CLANG_DIR/bin" >&2
  exit 1
}

# 1g. Pinned sccache 0.21.0 (when persistent cache is active)
if (( USE_CACHE == 1 )); then
  SCCACHE_DIR_BIN="$TOOL_CACHE/sccache-0.21.0"
  SCCACHE_URL="https://github.com/mozilla/sccache/releases/download/v0.21.0/sccache-v0.21.0-aarch64-apple-darwin.tar.gz"
  SCCACHE_SHA256="64d017986906adbec6cadbae46d3c43ede9ce9a330c5a79fc4f00aaa80abecb1"
  if [[ ! -f "$SCCACHE_DIR_BIN/.ready" || ! -x "$SCCACHE_DIR_BIN/sccache" ]]; then
    rm -rf -- "$SCCACHE_DIR_BIN"
    SCCACHE_TAR="$JOB_TOOLS/sccache.tar.gz"
    SCCACHE_STAGE="$JOB_TOOLS/sccache-stage"
    SCCACHE_TMP="$TOOL_CACHE/sccache-0.21.0.tmp.$$"
    rm -rf -- "$SCCACHE_STAGE" "$SCCACHE_TMP"
    mkdir -p "$SCCACHE_STAGE" "$SCCACHE_TMP"
    curl --http1.1 -4 -fsSL --retry 5 --retry-all-errors --connect-timeout 15 --speed-time 30 --speed-limit 10240 \
      -o "$SCCACHE_TAR" "$SCCACHE_URL"
    actual_sccache_sha=$(shasum -a 256 "$SCCACHE_TAR" | awk '{print $1}')
    [[ "$actual_sccache_sha" == "$SCCACHE_SHA256" ]] || {
      rm -rf -- "$SCCACHE_STAGE" "$SCCACHE_TMP" "$SCCACHE_TAR"
      echo "SHA-256 mismatch for sccache tarball: got $actual_sccache_sha expected $SCCACHE_SHA256" >&2
      exit 1
    }
    tar -xzf "$SCCACHE_TAR" -C "$SCCACHE_STAGE"
    extracted_sccache=$(find "$SCCACHE_STAGE" -maxdepth 3 -name sccache -type f | head -n 1)
    [[ -n "$extracted_sccache" ]] || {
      rm -rf -- "$SCCACHE_STAGE" "$SCCACHE_TMP" "$SCCACHE_TAR"
      echo "Missing sccache binary in $SCCACHE_TAR" >&2
      exit 1
    }
    install -m755 "$extracted_sccache" "$SCCACHE_TMP/sccache"
    mv -- "$SCCACHE_TMP" "$SCCACHE_DIR_BIN"
    rm -rf -- "$SCCACHE_STAGE" "$SCCACHE_TAR"
    printf '0.21.0\n' > "$SCCACHE_DIR_BIN/.ready"
  fi
  SCCACHE_BIN="$SCCACHE_DIR_BIN/sccache"
  export PATH="$SCCACHE_DIR_BIN:$PATH"
fi

# 1h. cbindgen >= 0.29.4
export CBINDGEN="$CARGO_HOME/bin/cbindgen"
cbindgen_ok=0
if [[ -x "$CBINDGEN" ]]; then
  if "$STRATACAT_PYTHON" - "$CBINDGEN" <<'PY'
import re, subprocess, sys
out = subprocess.check_output([sys.argv[1], "--version"], text=True).strip()
m = re.search(r"(\d+)\.(\d+)\.(\d+)", out)
if not m:
    sys.exit(1)
ver = tuple(int(x) for x in m.groups())
sys.exit(0 if ver >= (0, 29, 4) else 1)
PY
  then
    cbindgen_ok=1
  fi
fi
if (( cbindgen_ok == 0 )); then
  cargo install --locked cbindgen
fi

# 1i. Start persistent sccache daemon (handles both clang C/C++ and Rust via rust.mk)
if (( USE_CACHE == 1 )) && [[ -x "$SCCACHE_BIN" ]]; then
  export STRATACAT_SCCACHE=1
  export SCCACHE_DIR="$SCCACHE_DATA_DIR"
  export SCCACHE_CACHE_SIZE="${STRATACAT_SCCACHE_SIZE:-20G}"
  export SCCACHE_IDLE_TIMEOUT=0
  export SCCACHE_MAX_FRAME_LENGTH=50000000
  export SCCACHE_VERBOSE_STATS=1
  stop_sccache_server
  "$SCCACHE_BIN" --start-server
  "$SCCACHE_BIN" --zero-stats >/dev/null 2>&1 || true
fi

echo "Host:     $(uname -a)"
echo "Cache:    $(if (( USE_CACHE == 1 )); then printf '%s' "$CACHE_ROOT"; else printf 'disabled'; fi)"
if [[ -n "$WORK_SRC" ]]; then
  echo "Src/Obj:  $WORK_SRC -> $WORK_OBJ"
fi
echo "SDK:      $(xcrun --show-sdk-path) ($(xcrun --show-sdk-version))"
echo "Clang:    $("$CLANG_DIR/bin/clang" --version | head -n 1)"
echo "LLD:      $("$CLANG_DIR/bin/ld64.lld" --version | head -n 1)"
echo "Python:   $("$STRATACAT_PYTHON" --version)"
echo "Go:       $(go version)"
echo "Rust:     $(rustc --version)"
echo "Cargo:    $(cargo --version)"
echo "Node:     $("$NODEJS" --version)"
echo "cbindgen: $("$CBINDGEN" --version)"
if [[ -n "$SCCACHE_BIN" && -x "$SCCACHE_BIN" ]]; then
  echo "sccache:  $("$SCCACHE_BIN" --version) (dir=$SCCACHE_DIR, size=$SCCACHE_CACHE_SIZE)"
fi

echo "=== [2/6] Running native macOS ARM64 Go test suites (-race) ==="
go test -C "$REPO_DIR/tools/vpn-bridge" -count=1 -race ./...
go test -C "$REPO_DIR/tools/agent-mcp" -count=1 -race ./...

echo "=== [3/6] Fetching Firefox ESR 153 + XPIs and applying Stratacat patches ==="
cd "$REPO_DIR"
REPO_DOWNLOADS="$REPO_DIR/build/downloads"
if (( USE_CACHE == 1 )) && [[ -d "$CACHE_DOWNLOADS" ]]; then
  mkdir -p "$REPO_DOWNLOADS"
  for cached_file in "$CACHE_DOWNLOADS"/*; do
    [[ -f "$cached_file" ]] || continue
    base=$(basename -- "$cached_file")
    case "$base" in
      *.part.*|*.tmp-*) continue ;;
    esac
    rm -f -- "$REPO_DOWNLOADS/$base"
    ln -- "$cached_file" "$REPO_DOWNLOADS/$base" 2>/dev/null || cp -f -- "$cached_file" "$REPO_DOWNLOADS/$base"
  done
fi

./scripts/fetch-upstream.sh

if (( USE_CACHE == 1 )) && [[ -d "$REPO_DOWNLOADS" ]]; then
  mkdir -p "$CACHE_DOWNLOADS"
  for fetched_file in "$REPO_DOWNLOADS"/*; do
    [[ -f "$fetched_file" ]] || continue
    base=$(basename -- "$fetched_file")
    case "$base" in
      *.part.*|*.tmp-*) continue ;;
    esac
    dest="$CACHE_DOWNLOADS/$base"
    if [[ ! -f "$dest" || ! "$fetched_file" -ef "$dest" ]]; then
      tmp_dest="$CACHE_DOWNLOADS/$base.tmp-$$"
      rm -f -- "$tmp_dest"
      ln -- "$fetched_file" "$tmp_dest" 2>/dev/null || cp -f -- "$fetched_file" "$tmp_dest"
      mv -f -- "$tmp_dest" "$dest"
    fi
  done
fi

./scripts/apply-patches.sh

echo "=== [4/6] Building and packaging Stratacat for macOS ARM64 ==="
PATH="$CLANG_DIR/bin:$PATH" \
  CC="$CLANG_DIR/bin/clang" \
  CXX="$CLANG_DIR/bin/clang++" \
  LIBCLANG_PATH="$CLANG_DIR/lib" \
  STRATACAT_DISABLE_TESTS=1 ./scripts/build.sh
(
  export PATH="$CLANG_DIR/bin:$PATH"
  export CC="$CLANG_DIR/bin/clang"
  export CXX="$CLANG_DIR/bin/clang++"
  export LIBCLANG_PATH="$CLANG_DIR/lib"
  # shellcheck source=common.sh
  source "$REPO_DIR/scripts/common.sh"
  enter_source
  STRATACAT_DISABLE_TESTS=1 run_mach package
)

if (( USE_CACHE == 1 )) && [[ -n "$SCCACHE_BIN" && -x "$SCCACHE_BIN" ]]; then
  echo "=== sccache statistics ==="
  "$SCCACHE_BIN" --show-stats || true
  stop_sccache_server
fi

./scripts/package-macos.sh --arch arm64

source "$REPO_DIR/scripts/common.sh"
DMG="$REPO_DIR/dist/stratacat-$stratacat_version-macos-arm64.dmg"
TARBALL="$REPO_DIR/dist/stratacat-$stratacat_version-macos-arm64.tar.gz"
[[ -f "$DMG" && -f "$TARBALL" ]] || { echo "Expected packaged DMG and tarball in $REPO_DIR/dist" >&2; exit 1; }

echo "=== [5/6] Mounting packaged DMG and running native macOS ARM64 runtime verification ==="
VERIFY_ROOT="$JOB_TOOLS/verify-app"
mkdir -p "$MNT" "$VERIFY_ROOT"

hdiutil attach -nobrowse -readonly -mountpoint "$MNT" "$DMG"
ditto "$MNT/Stratacat.app" "$VERIFY_ROOT/Stratacat.app"
hdiutil detach "$MNT"

VERIFY_APP="$VERIFY_ROOT/Stratacat.app"
for bin in \
  "$VERIFY_APP/Contents/MacOS/stratacat" \
  "$VERIFY_APP/Contents/MacOS/XUL" \
  "$VERIFY_APP/Contents/MacOS/stratacat-vpn-bridge" \
  "$VERIFY_APP/Contents/MacOS/stratacat-agent"; do
  [[ -f "$bin" ]] || { echo "Missing bundle binary: $bin" >&2; exit 1; }
  lipo -verify_arch arm64 "$bin"
done
codesign --verify --deep --strict --verbose=2 "$VERIFY_APP"

"$STRATACAT_PYTHON" "$REPO_DIR/scripts/verify-native-runtime.py" \
  "$VERIFY_APP/Contents/MacOS" \
  "$ARTIFACTS_DIR/macos-arm64-runtime-report.json"

echo "=== [6/6] Exporting verified macOS ARM64 artifacts to $ARTIFACTS_DIR ==="
if [[ ! "$REPO_DIR/dist" -ef "$ARTIFACTS_DIR" ]]; then
  cp -f "$DMG" "$TARBALL" "$REPO_DIR/dist/SHA256SUMS" "$ARTIFACTS_DIR/"
fi
ls -lh "$ARTIFACTS_DIR"
