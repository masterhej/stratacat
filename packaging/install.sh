#!/usr/bin/env bash
set -euo pipefail

# Single-command signed APT repository installer for Debian/Ubuntu (#39).
# Usage: curl -fsSL https://cyberfracture.com/stratacat/install.sh | sudo bash

REPO_URL="${STRATACAT_APT_URL:-https://apt.cyberfracture.com/stratacat}"
KEYRING_URL="${STRATACAT_APT_KEY_URL:-${REPO_URL}/stratacat-archive-keyring.gpg}"
SUITE="${STRATACAT_APT_SUITE:-stable}"
EXPECTED_FPR="${STRATACAT_APT_KEY_FPR:-}"
KEYRING_PATH="/usr/share/keyrings/stratacat-archive-keyring.gpg"
LIST_PATH="/etc/apt/sources.list.d/stratacat.list"

if [[ ${EUID:-$(id -u)} -ne 0 ]]; then
    echo "Stratacat installer must be run as root (use sudo)." >&2
    exit 1
fi

if [[ ! $REPO_URL =~ ^https://[^[:space:]]+$ ]]; then
    echo "Invalid or non-HTTPS repository URL: $REPO_URL" >&2
    exit 1
fi

if [[ ! $KEYRING_URL =~ ^https://[^[:space:]]+$ ]]; then
    echo "Invalid or non-HTTPS keyring URL: $KEYRING_URL" >&2
    exit 1
fi

if [[ ! $SUITE =~ ^[a-z0-9._-]+$ ]]; then
    echo "Invalid APT suite name: $SUITE" >&2
    exit 1
fi

if [[ -L $KEYRING_PATH || -L $LIST_PATH ]]; then
    echo "Refusing to write APT configuration through a symlink." >&2
    exit 1
fi

arch=$(dpkg --print-architecture)
case "$arch" in
    amd64|arm64) ;;
    *) echo "Unsupported Debian architecture: $arch" >&2; exit 1 ;;
esac

command -v curl >/dev/null || { echo "Install curl first: apt-get update && apt-get install -y curl ca-certificates" >&2; exit 1; }

tmp_dir=$(mktemp -d)
trap 'rm -rf -- "$tmp_dir"' EXIT
tmp_key="$tmp_dir/keyring.gpg"
tmp_list="$tmp_dir/stratacat.list"

curl -fsSL --proto '=https' --tlsv1.2 -o "$tmp_key" "$KEYRING_URL"
[[ -s $tmp_key ]] || { echo "Downloaded empty keyring from $KEYRING_URL" >&2; exit 1; }

if command -v gpg >/dev/null 2>&1; then
    fpr_list=$(gpg --batch --with-colons --show-keys "$tmp_key" 2>/dev/null | awk -F: '$1=="fpr"{print $10}') || true
    [[ -n $fpr_list ]] || { echo "Downloaded file is not a valid OpenPGP keyring." >&2; exit 1; }
    if [[ -n $EXPECTED_FPR ]] && ! grep -Fxq -- "$EXPECTED_FPR" <<<"$fpr_list"; then
        echo "Keyring fingerprint mismatch (expected $EXPECTED_FPR)." >&2
        exit 1
    fi
fi

install -d -m755 /usr/share/keyrings /etc/apt/sources.list.d
install -m644 "$tmp_key" "$KEYRING_PATH"

printf 'deb [arch=%s signed-by=%s] %s %s main\n' \
    "$arch" "$KEYRING_PATH" "$REPO_URL" "$SUITE" > "$tmp_list"
chmod 644 "$tmp_list"
mv -f -- "$tmp_list" "$LIST_PATH"

apt-get update
apt-get install -y stratacat
echo "Stratacat and stratacat-agent installed successfully."
