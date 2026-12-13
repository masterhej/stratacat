#!/usr/bin/env bash
set -euo pipefail

# shellcheck source=common.sh
source "$(dirname -- "${BASH_SOURCE[0]}")/common.sh"

usage() {
    cat <<EOF
Usage: scripts/package-deb.sh [--tarball PATH] [--output-dir DIR] [--version VER]

Build a Debian package from an existing Stratacat Linux release tarball.
Defaults: dist/stratacat-$stratacat_version-linux-<host-arch>.tar.xz, dist/, version $stratacat_version.
EOF
}

tarball=
output_dir="$repo_dir/dist"
version=$stratacat_version
while (( $# )); do
    case "$1" in
        -h|--help) usage; exit 0 ;;
        --tarball|--output-dir|--version)
            [[ -n ${2:-} && $2 != --* ]] || die "$1 requires a value"
            case "$1" in
                --tarball) tarball=$2 ;;
                --output-dir) output_dir=$2 ;;
                --version) version=$2 ;;
            esac
            shift 2
            ;;
        *) die "Unknown option: $1 (see --help)" ;;
    esac
done

[[ $version =~ ^([0-9]+:)?[0-9][0-9A-Za-z.+~-]*$ && $version != *- ]] ||
    die "Invalid Debian version: $version"
host_arch=$(uname -m)
case "$host_arch" in
    x86_64) arch=amd64; elf_machine=' 3e 00' ;;
    aarch64) arch=arm64; elf_machine=' b7 00' ;;
    *) die "Unsupported Debian package architecture: $host_arch" ;;
esac
tarball=${tarball:-"$repo_dir/dist/stratacat-$stratacat_version-linux-$host_arch.tar.xz"}
[[ -f "$tarball" ]] || die "Missing tarball: $tarball"
case "${tarball##*/}" in
    stratacat-*-linux-*.tar.xz)
        [[ $tarball == *"-linux-$host_arch.tar.xz" ]] ||
            die "Tarball name does not match host architecture: $host_arch"
        ;;
esac

umask 022
mkdir -p -- "$output_dir"
output_dir=$(CDPATH= cd -- "$output_dir" && pwd -P)
stage=$(mktemp -d "$output_dir/.package-deb.XXXXXXXX")
trap 'rm -rf -- "$stage"' EXIT
payload="$stage/payload"
control_dir="$stage/DEBIAN"
mkdir -p -- "$stage/unpacked" "$payload/opt" "$payload/usr/bin" "$control_dir"
tar -xf "$tarball" -C "$stage/unpacked" --no-same-owner --no-same-permissions
shopt -s nullglob dotglob
entries=("$stage/unpacked"/*)
(( ${#entries[@]} == 1 )) && [[ -d "${entries[0]}" && ! -L "${entries[0]}" ]] ||
    die "Expected a single application directory in $tarball"
app="$payload/opt/stratacat"
mv -T -- "${entries[0]}" "$app"

for binary in stratacat stratacat-agent stratacat-vpn-bridge; do
    [[ -f "$app/$binary" && -x "$app/$binary" ]] || die "Missing executable: $binary"
    if [[ $(od -An -tx1 -N4 -- "$app/$binary") == ' 7f 45 4c 46' ]]; then
        [[ $(od -An -tx1 -j4 -N2 -- "$app/$binary") == ' 02 01' &&
           $(od -An -tx1 -j18 -N2 -- "$app/$binary") == "$elf_machine" ]] ||
            die "$binary does not match host architecture: $host_arch"
    fi
    ln -s -- "/opt/stratacat/$binary" "$payload/usr/bin/$binary"
done

share="$payload/usr/share"
install -Dm644 -- "$app/stratacat.desktop" "$share/applications/stratacat.desktop"
sed -i 's|^Exec=stratacat\([[:blank:]]\)|Exec=/usr/bin/stratacat\1|' "$share/applications/stratacat.desktop"
for size in 16 22 24 32 48 64 128 256; do
    icon="icons/hicolor/${size}x${size}/apps/stratacat.png"
    install -Dm644 -- "$app/$icon" "$share/$icon"
done
icon=icons/hicolor/scalable/apps/stratacat.svg
install -Dm644 -- "$app/$icon" "$share/$icon"
for doc in LICENSE THIRD_PARTY_NOTICES.md; do
    install -Dm644 -- "$app/$doc" "$share/doc/stratacat/$doc"
done
systemd_unit="$app/systemd/stratacat-agentd.service"
[[ -f "$systemd_unit" ]] || die "Missing systemd unit: $systemd_unit"
install -Dm644 -- "$systemd_unit" "$payload/usr/lib/systemd/user/stratacat-agentd.service"
agent_docs=("$app/docs/agent"/*.md)
(( ${#agent_docs[@]} > 0 )) || die "Missing agent documentation in $app/docs/agent"
for doc in "${agent_docs[@]}"; do
    install -Dm644 -- "$doc" "$share/doc/stratacat/agent/${doc##*/}"
done

# Debian rounds each installed file and link up to a KiB and counts directories as one KiB.
installed_size=$(find "$payload/opt" "$payload/usr" -printf '%y %s\n' | awk '
    $1 == "f" || $1 == "l" { size += int(($2 + 1023) / 1024); next }
    { size++ }
    END { printf "%.0f\n", size }
')
cat > "$control_dir/control" <<EOF
Package: stratacat
Version: $version
Architecture: $arch
Maintainer: CYBER FRACTURE <security@cyberfracture.com>
Homepage: https://cyberfracture.com
Section: web
Priority: optional
Installed-Size: $installed_size
Depends: libc6, libstdc++6, libglib2.0-0t64 | libglib2.0-0, libgtk-3-0t64 | libgtk-3-0, libxt6t64 | libxt6, libasound2t64 | libasound2, libx11-6, libx11-xcb1, libxcb1, libnss3, ca-certificates
Description: Multi-profile privacy browser
 Stratacat provides per-profile fail-closed VPN routing and a background AI
 agent.
EOF

cat > "$control_dir/postinst" <<'EOF'
#!/bin/sh
set -e
if command -v gtk-update-icon-cache >/dev/null 2>&1; then
    gtk-update-icon-cache -qt /usr/share/icons/hicolor || true
fi
if command -v update-desktop-database >/dev/null 2>&1; then
    update-desktop-database -q /usr/share/applications || true
fi
EOF
chmod 755 "$control_dir/postinst"
install -m755 -- "$control_dir/postinst" "$control_dir/postrm"

artifact="stratacat_${version}_${arch}.deb"
if command -v dpkg-deb >/dev/null 2>&1; then
    mv -T -- "$control_dir" "$payload/DEBIAN"
    dpkg-deb -Zxz --root-owner-group --build "$payload" "$stage/$artifact" >&2
else
    (
        CDPATH= cd -- "$stage"
        printf '2.0\n' > debian-binary
        tar --owner=0 --group=0 --numeric-owner -cJf control.tar.xz -C "$control_dir" .
        tar --owner=0 --group=0 --numeric-owner -cJf data.tar.xz -C "$payload" .
        ar rc "$artifact" debian-binary control.tar.xz data.tar.xz
    )
fi
mv -fT -- "$stage/$artifact" "$output_dir/$artifact"
printf '%s\n' "$output_dir/$artifact"
