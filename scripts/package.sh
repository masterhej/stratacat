#!/usr/bin/env bash
# shellcheck source-path=SCRIPTDIR
set -euo pipefail
# shellcheck source=common.sh
source "$(dirname -- "${BASH_SOURCE[0]}")/common.sh"

buildids_match() {
    local bin_dir="$obj_dir/dist/bin" header_id ini_id
    header_id=$(sed -nE 's/^#define[[:blank:]]+MOZ_BUILDID[[:blank:]]+"?([0-9]+)"?[[:space:]]*$/\1/p' "$obj_dir/buildid.h" 2>/dev/null) || return 1
    ini_id=$(sed -nE 's/^BuildID=([0-9]+)[[:space:]]*$/\1/p' "$bin_dir/application.ini" 2>/dev/null) || return 1
    [[ "$header_id" =~ ^[0-9]{14}$ && "$header_id" == "$ini_id" ]] &&
        LC_ALL=C grep -aEq -- "(^|[^0-9])${header_id}([^0-9]|$)" "$bin_dir/stratacat" 2>/dev/null &&
        LC_ALL=C grep -aEq -- "(^|[^0-9])${header_id}([^0-9]|$)" "$bin_dir/libxul.so" 2>/dev/null
}

ensure_fresh_binary_buildid() {
    local purge_file="$obj_dir/dist/bin/browser/.purgecaches"
    # A faster build can update browser resources without relinking either binary.
    if [[ -e "$purge_file" ]] || ! buildids_match; then
        MOZ_BUILD_DATE="${MOZ_BUILD_DATE:-$(date +%Y%m%d%H%M%S)}" run_mach build
        buildids_match || die "BuildID mismatch after rebuilding. Check buildid.h, application.ini, stratacat, and libxul.so in $obj_dir."
    fi
    rm -f -- "$purge_file"
}

stage_xpi() {
    local xpi=$1 verify=$2 staged="$stage/${1##*/}"
    cp -- "$xpi" "$staged"
    "$verify" "$staged" || die "SHA-256 mismatch for staged ${xpi##*/}"
}

executable_elf_arch() {
    local binary=$1
    [[ -f "$binary" && -x "$binary" ]] || return 1
    LC_ALL=C readelf -h -- "$binary" | awk -F: '
        $1 ~ /^[[:space:]]*Class$/ { class = $2 }
        $1 ~ /^[[:space:]]*Data$/ { data = $2 }
        $1 ~ /^[[:space:]]*Machine$/ { machine = $2 }
        $1 ~ /^[[:space:]]*Type$/ { executable = ($2 ~ /^[[:space:]]*(EXEC|DYN)[[:space:]]/) }
        $1 ~ /^[[:space:]]*Entry point address$/ { entry = ($2 ~ /0x[0-9a-f]*[1-9a-f]/) }
        END {
            if (!class || !data || !machine || !executable || !entry) exit 1
            print class, data, machine
        }
    '
}

install_helper() {
    local name=$1 prebuilt=$2 module=$3 command_name=$4
    local binary="$stage/$name" cached="$build_dir/bin/$name" arch
    if [[ "$prebuilt" == 1 ]]; then
        [[ -f "$cached" ]] || die "Missing $cached"
        cp --preserve=mode -- "$cached" "$binary"
    else
        command -v go >/dev/null || die "Install Go to build $name, or set its prebuilt flag to 1."
        GOAMD64=v1 go build -C "$repo_dir/tools/$module" -trimpath -buildvcs=false -ldflags='-s -w' -o "$binary" "./cmd/$command_name"
    fi
    arch=$(executable_elf_arch "$binary") && [[ "$arch" == "$target_arch" ]] ||
        die "$name must be an executable ELF matching the browser and host architecture."
    install -m755 -- "$binary" "$app_dir/$name"
}

(( $# == 0 )) || die "Usage: scripts/package.sh"
platform=linux
if [[ $(linux_platform) == alpine ]]; then
    command -v patchelf >/dev/null || die "Install patchelf for Alpine musl packaging."
    platform=linux-musl
fi
enter_source
require_build

dist_dir="$repo_dir/dist"
mkdir -p -- "$dist_dir"
stage=$(mktemp -d "$dist_dir/.package.XXXXXXXX")
trap 'rm -rf -- "$stage"' EXIT
ensure_ublock_xpi
ensure_localcdn_xpi
stage_xpi "$ublock_xpi" verify_ublock_xpi
stage_xpi "$localcdn_xpi" verify_localcdn_xpi
ensure_fresh_binary_buildid
run_mach package

mach_dist="$obj_dir/dist"
package_name="$mach_dist/package_name.txt"
shopt -s nullglob
if [[ -f "$package_name" ]]; then
    package_path="$mach_dist/$(<"$package_name")"
else
    packages=("$mach_dist"/stratacat-*.tar.*)
    (( ${#packages[@]} == 1 )) || die "Expected one Stratacat tarball in $mach_dist. Found ${#packages[@]}."
    package_path="${packages[0]}"
fi
[[ -f "$package_path" ]] || die "Missing $package_path"

mkdir -- "$stage/unpacked"
tar -xf "$package_path" -C "$stage/unpacked"
entries=("$stage/unpacked"/*)
(( ${#entries[@]} == 1 )) && [[ -f "${entries[0]}/application.ini" ]] ||
    die "Expected a single browser application directory in $package_path"
app_dir="${entries[0]}"
command -v readelf >/dev/null || die "Install binutils to validate the helper executables."
host_arch=$(executable_elf_arch "$BASH") || die "Could not identify the host ELF architecture."
target_arch=$(executable_elf_arch "$app_dir/stratacat") && [[ "$target_arch" == "$host_arch" ]] ||
    die "The Stratacat browser must be an executable ELF matching the host architecture."
install_helper stratacat-vpn-bridge "${STRATACAT_PREBUILT_VPN_BRIDGE-${BRANDBROWSER_PREBUILT_VPN_BRIDGE:-}}" vpn-bridge brandbrowser-vpn-bridge
install_helper stratacat-agent "${STRATACAT_PREBUILT_AGENT-${BRANDBROWSER_PREBUILT_AGENT:-}}" agent-mcp brandbrowser-agent
install -Dm644 -- "$repo_dir/config/policies.json" "$app_dir/distribution/policies.json"
install -Dm644 -- "$stage/$UBLOCK_ORIGIN_XPI" "$app_dir/distribution/extensions/$UBLOCK_ORIGIN_XPI"
install -Dm644 -- "$stage/$LOCALCDN_XPI" "$app_dir/distribution/extensions/$LOCALCDN_XPI"
if [[ -f "$repo_dir/packaging/stratacat.desktop" ]]; then
    install -m644 -- "$repo_dir/packaging/stratacat.desktop" "$app_dir/stratacat.desktop"
fi
branding_dir="$repo_dir/overlay/browser/branding/stratacat"
for size in "${desktop_icon_sizes[@]}"; do
    icon="$branding_dir/default${size}.png"
    [[ -f "$icon" ]] || die "Missing $icon"
    install -Dm644 -- "$icon" "$app_dir/icons/hicolor/${size}x${size}/apps/stratacat.png"
done
svg_icon="$branding_dir/content/about-logo.svg"
[[ -f "$svg_icon" ]] || die "Missing $svg_icon"
install -Dm644 -- "$svg_icon" "$app_dir/icons/hicolor/scalable/apps/stratacat.svg"
install -m644 -- "$repo_dir/LICENSE" "$repo_dir/THIRD_PARTY_NOTICES.md" "$app_dir/"
systemd_unit="$repo_dir/packaging/systemd/stratacat-agentd.service"
[[ -f "$systemd_unit" ]] || die "Missing $systemd_unit"
install -Dm644 -- "$systemd_unit" "$app_dir/systemd/stratacat-agentd.service"
agent_docs=("$repo_dir/docs/agent"/*.md)
(( ${#agent_docs[@]} > 0 )) || die "Missing agent documentation in $repo_dir/docs/agent"
for doc in "${agent_docs[@]}"; do
    install -Dm644 -- "$doc" "$app_dir/docs/agent/${doc##*/}"
done

if [[ $platform == linux-musl ]]; then
    patchelf --add-needed libscudo.so "$app_dir/stratacat"
    if [[ -x "$app_dir/stratacat-bin" ]]; then
        patchelf --add-needed libscudo.so "$app_dir/stratacat-bin"
    fi
    # musl dlopen requires $ORIGIN RUNPATH on bundled libraries and launchers to locate sibling DSOs.
    shopt -s nullglob
    for elf in "$app_dir"/*.so "$app_dir/stratacat" "$app_dir/stratacat-bin" \
               "$app_dir/plugin-container" "$app_dir/glxtest" "$app_dir/vaapitest"; do
        [[ -f "$elf" ]] && patchelf --set-rpath '$ORIGIN' "$elf"
    done
    shopt -u nullglob
fi
artifact="stratacat-$stratacat_version-$platform-$(uname -m).tar.xz"
rm -f -- "$app_dir/browser/.purgecaches"
tar -cJf "$stage/$artifact" -C "$stage/unpacked" -- "${app_dir##*/}"
# Publish the checksum first so an interrupted update fails verification.
exec 8<"$dist_dir"
flock -x 8
for target in SHA256SUMS "$artifact"; do
    [[ ! -d "$dist_dir/$target" ]] || die "Expected a file at $dist_dir/$target"
done
if [[ -f "$dist_dir/SHA256SUMS" ]]; then
    awk -v name="$artifact" '$2 != name' "$dist_dir/SHA256SUMS" > "$stage/SHA256SUMS"
fi
(CDPATH= cd -- "$stage" && sha256sum -- "$artifact") >> "$stage/SHA256SUMS"
mv -f -- "$stage/SHA256SUMS" "$dist_dir/SHA256SUMS"
mv -f -- "$stage/$artifact" "$dist_dir/$artifact"
printf '%s\n' "$dist_dir/$artifact"
