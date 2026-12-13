#!/usr/bin/env bash
set -euo pipefail

repo_dir=$(CDPATH= cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
# shellcheck source=scripts/common.sh
stratacat_launcher_only=1 source "$repo_dir/scripts/common.sh"
dist_dir="$repo_dir/dist"
app_root="$dist_dir/app"
overlay_branding="$repo_dir/overlay/browser/branding/stratacat"
desktop_template="$repo_dir/packaging/stratacat.desktop"

desktop_exec_quote() {
    local value=$1
    value=${value//\\/\\\\}
    value=${value//\"/\\\"}
    value=${value//\$/\\$}
    value=${value//\`/\\\`}
    value=${value//\%/%%}
    # The desktop entry string parser unescapes backslashes before Exec parsing.
    value=${value//\\/\\\\}
    printf '"%s"' "$value"
}

refresh_desktop_caches() {
    local data_home=$1 group
    if [[ -d "$data_home/icons/hicolor" ]]; then
        touch -- "$data_home/icons/hicolor" >/dev/null 2>&1 || true
    fi
    if command -v gtk-update-icon-cache >/dev/null 2>&1; then
        gtk-update-icon-cache -f -t -q "$data_home/icons/hicolor" >/dev/null 2>&1 || true
    fi
    if command -v update-desktop-database >/dev/null 2>&1; then
        update-desktop-database "$data_home/applications" >/dev/null 2>&1 || true
    fi
    if [[ -n "${XDG_CACHE_HOME:-${HOME:-}}" ]]; then
        rm -f -- "${XDG_CACHE_HOME:-$HOME/.cache}/icon-cache.kcache" >/dev/null 2>&1 || true
    fi
    if command -v kbuildsycoca6 >/dev/null 2>&1; then
        kbuildsycoca6 --noincremental >/dev/null 2>&1 || true
    elif command -v kbuildsycoca5 >/dev/null 2>&1; then
        kbuildsycoca5 --noincremental >/dev/null 2>&1 || true
    fi
    if command -v dbus-send >/dev/null 2>&1; then
        for group in 0 1 2 3 4 5; do
            dbus-send --session --type=signal /KIconLoader org.kde.KIconLoader.iconChanged "int32:$group" >/dev/null 2>&1 || break
        done
    fi
}

desktop_icons_need_refresh() {
    command -v cmp >/dev/null 2>&1 || return 1
    local icons_root="${XDG_DATA_HOME:-$HOME/.local/share}/icons/hicolor"
    local bundled_icons="${app_root:+$app_root/stratacat/icons/hicolor}"
    local size source target
    for size in "${desktop_icon_sizes[@]}"; do
        source="${bundled_icons:+$bundled_icons/${size}x${size}/apps/stratacat.png}"
        [[ -n "$source" && -f "$source" ]] || source="$overlay_branding/default${size}.png"
        target="$icons_root/${size}x${size}/apps/stratacat.png"
        if [[ -f "$source" ]] && ! cmp -s -- "$source" "$target"; then
            return 0
        fi
    done
    source="${bundled_icons:+$bundled_icons/scalable/apps/stratacat.svg}"
    [[ -n "$source" && -f "$source" ]] || source="$overlay_branding/content/about-logo.svg"
    target="$icons_root/scalable/apps/stratacat.svg"
    if [[ -f "$source" ]] && ! cmp -s -- "$source" "$target"; then
        return 0
    fi
    return 1
}

render_desktop_entry() {
    local quoted_exec line
    quoted_exec=$(desktop_exec_quote "$repo_dir/stratacat.sh")
    while IFS= read -r line || [[ -n "$line" ]]; do
        case "$line" in
            Exec=stratacat*) printf 'Exec=%s%s\n' "$quoted_exec" "${line#Exec=stratacat}" || return 1 ;;
            *) printf '%s\n' "$line" || return 1 ;;
        esac
    done < "$desktop_template"
}

install_desktop_integration() {
    [[ -n "${XDG_DATA_HOME:-${HOME:-}}" ]] || die "Set HOME or XDG_DATA_HOME to install desktop integration."

    local data_home="${XDG_DATA_HOME:-$HOME/.local/share}"
    local icons_root="$data_home/icons/hicolor"
    local applications_dir="$data_home/applications"
    local bundled_icons="${app_root:+$app_root/stratacat/icons/hicolor}"
    local desktop_file="$applications_dir/stratacat.desktop"
    local size source target tmp

    mkdir -p -- "$applications_dir" || return 1
    tmp=$(mktemp "$applications_dir/.stratacat.desktop.XXXXXXXX") || return 1
    if ! render_desktop_entry > "$tmp" || ! chmod 0644 -- "$tmp" || ! mv -fT -- "$tmp" "$desktop_file"; then
        rm -f -- "$tmp"
        printf 'Could not publish the desktop entry at %s.\n' "$desktop_file" >&2
        return 1
    fi
    rm -f -- "$applications_dir/brand-browser.desktop" >/dev/null 2>&1 || true

    for size in "${desktop_icon_sizes[@]}"; do
        source="${bundled_icons:+$bundled_icons/${size}x${size}/apps/stratacat.png}"
        [[ -n "$source" && -f "$source" ]] || source="$overlay_branding/default${size}.png"
        [[ -f "$source" ]] || continue
        target="$icons_root/${size}x${size}/apps/stratacat.png"
        install -Dm644 -- "$source" "$target" >/dev/null 2>&1 || true
    done

    source="${bundled_icons:+$bundled_icons/scalable/apps/stratacat.svg}"
    [[ -n "$source" && -f "$source" ]] || source="$overlay_branding/content/about-logo.svg"
    if [[ -f "$source" ]]; then
        install -Dm644 -- "$source" "$icons_root/scalable/apps/stratacat.svg" >/dev/null 2>&1 || true
    fi

    refresh_desktop_caches "$data_home"
    return 0
}

# Fill the profile arrays from the registry before consulting install defaults.
read_profile_paths() {
    local root=$1 ini="$1/profiles.ini"
    local section= path= relative=1 is_default=0 line dir
    local -a lines=()
    profile_paths=()
    profile_dirs=()
    preferred_profile=
    if [[ -L "$ini" || ( -e "$ini" && ! -f "$ini" ) ]]; then
        printf 'Cannot migrate an indirect profile registry at %s.\n' "$ini" >&2
        return 1
    fi
    if [[ ! -f "$ini" ]]; then
        # Older layouts can hold a profile at the root or in a child directory.
        if [[ -f "$root/prefs.js" || -f "$root/times.json" || -f "$root/compatibility.ini" ]]; then
            profile_dirs+=("$root")
        fi
        for dir in "$root"/* "$root"/Profiles/*; do
            [[ -d "$dir" && ! -L "$dir" ]] || continue
            if [[ -f "$dir/prefs.js" || -f "$dir/times.json" || -e "$dir/.parentlock" ||
                  -L "$dir/.parentlock" || -e "$dir/lock" || -L "$dir/lock" ]]; then
                dir=$(realpath -e -- "$dir") || return 1
                [[ "$dir" == "$root/"* ]] || continue
                profile_dirs+=("$dir")
            fi
        done
        return 0
    fi

    mapfile -t lines < "$ini" || return 1
    for line in "${lines[@]}" '[]'; do
        line=${line%$'\r'}
        case "$line" in
            \[*\])
                if [[ "$section" == Profile* && -n "$path" ]]; then
                    dir=$(realpath -m -- "$root/$path") || return 1
                    if [[ "$relative" != 1 || "$path" == /* || ( "$dir" != "$root" && "$dir" != "$root/"* ) ]]; then
                        printf 'Cannot migrate external profile path %s in %s.\n' "$path" "$ini" >&2
                        return 1
                    fi
                    if [[ -d "$root/$path" ]]; then
                        profile_paths+=("$path")
                        profile_dirs+=("$dir")
                        if [[ "$is_default" == 1 && -z "$preferred_profile" ]]; then
                            preferred_profile=$path
                        fi
                    fi
                fi
                section=${line:1:-1}
                path=
                relative=1
                is_default=0
                ;;
            Path=*) path=${line#Path=} ;;
            IsRelative=*) relative=${line#IsRelative=} ;;
            Default=*) is_default=${line#Default=} ;;
        esac
    done
}

find_install_default() {
    local ini=$1 prefix=$2 section= line profile
    while IFS= read -r line || [[ -n "$line" ]]; do
        line=${line%$'\r'}
        case "$line" in
            \[*\]) section=${line:1:-1} ;;
            Default=*)
                [[ -n "$section" && "$section" == "$prefix"* ]] || continue
                for profile in "${profile_paths[@]}"; do
                    if [[ "${line#Default=}" == "$profile" ]]; then
                        printf '%s\n' "$profile"
                        return 0
                    fi
                done
                ;;
        esac
    done < "$ini"
    return 1
}

rebind_migrated_profiles_ini() {
    local root=$1 ini="$1/profiles.ini" installs_ini="$1/installs.ini"
    local default_path= default_dir= tmp_ini section= line i dir
    local -a profile_paths=() profile_dirs=()
    local preferred_profile
    read_profile_paths "$root" || return 1
    if [[ -L "$installs_ini" || ( -e "$installs_ini" && ! -f "$installs_ini" ) ]]; then
        printf 'Cannot migrate an indirect install registry at %s.\n' "$installs_ini" >&2
        return 1
    fi
    if [[ -f "$installs_ini" ]]; then
        # installs.ini uses bare install hashes as its section names.
        default_path=$(find_install_default "$installs_ini" '') || default_path=
    fi
    if [[ -f "$ini" && -z "$default_path" ]]; then
        default_path=$(find_install_default "$ini" Install) || default_path=
    fi
    default_path=${default_path:-${preferred_profile:-${profile_paths[0]:-}}}
    for i in "${!profile_paths[@]}"; do
        if [[ "${profile_paths[i]}" == "$default_path" ]]; then
            default_dir=${profile_dirs[i]}
            break
        fi
    done
    rm -f -- "$installs_ini" "$root/lock" "$root/.parentlock" || return 1
    for dir in "${profile_dirs[@]}"; do
        rm -f -- "$dir/lock" "$dir/.parentlock" "$dir/compatibility.ini" || return 1
        rm -rf -- "$dir/startupCache" || return 1
    done
    [[ -f "$ini" ]] || return 0

    tmp_ini=$(mktemp "$root/.profiles.ini.migrating.XXXXXXXX") || return 1
    {
        while IFS= read -r line || [[ -n "$line" ]]; do
            line=${line%$'\r'}
            if [[ "$line" == \[*\] ]]; then
                section=${line:1:-1}
            fi
            [[ "$section" == Install* ]] && continue
            if [[ "$section" == Profile* ]]; then
                [[ "$line" == Default=* ]] && continue
                if [[ -n "$default_path" && "$line" == "Path=$default_path" ]]; then
                    printf '%s\nDefault=1\n' "$line" || return 1
                    default_path=
                    continue
                fi
            fi
            printf '%s\n' "$line" || return 1
        done < "$ini"
    } > "$tmp_ini" || return 1
    mv -fT -- "$tmp_ini" "$ini" || return 1
    if [[ -n "$default_dir" ]]; then
        printf '[Compatibility]\nLastVersion=0\n' > "$default_dir/compatibility.ini" || return 1
    fi
}

# Older util-linux versions lack flock --fcntl. Check the Linux lock table
# for record locks in addition to holding a regular flock on the same inode.
profile_record_lock_is_free() {
    local file=$1 major minor inode identity id kind mode access pid device rest
    read -r major minor inode < <(stat -Lc '%Hd %Ld %i' -- "$file") || return 1
    printf -v identity '%02x:%02x:%s' "$major" "$minor" "$inode"
    while read -r id kind mode access pid device rest; do
        if [[ ( "$kind" == POSIX || "$kind" == OFDLCK ) && "$device" == "$identity" ]]; then
            return 1
        fi
    done < /proc/locks
}

hold_profile_locks() {
    local dir=$1 lock owner fd held
    for lock in "$dir/.parentlock" "$dir/lock"; do
        if [[ -L "$lock" ]]; then
            owner=$(readlink -- "$lock") || return 1
            [[ "$owner" =~ ^.+:\+?([1-9][0-9]*)$ ]] || return 1
            if kill -0 "${BASH_REMATCH[1]}" 2>/dev/null || [[ -d "/proc/${BASH_REMATCH[1]}" ]]; then
                return 1
            fi
        elif [[ -e "$lock" ]]; then
            [[ -f "$lock" ]] || return 1
            if (( ! use_ofd_locks )); then
                profile_record_lock_is_free "$lock" || return 1
            fi
            for held in "${profile_lock_fds[@]}"; do
                [[ "$lock" -ef "/proc/self/fd/$held" ]] && continue 2
            done
            exec {fd}< "$lock" || return 1
            profile_lock_fds+=("$fd")
            flock -xn "$fd" || return 1
            if (( use_ofd_locks )); then
                flock --fcntl -sn "$fd" || return 1
            fi
        fi
    done
}

check_profile_root_locks() {
    local root=$1 dir state
    local -a profile_paths=() profile_dirs=()
    local preferred_profile
    read_profile_paths "$root" || return 1
    profile_state=()
    for dir in "$root" "${profile_dirs[@]}"; do
        state=$(stat -Lc '%d:%i:%y:%z' -- "$dir") || return 1
        profile_state+=("$dir:$state")
        if ! hold_profile_locks "$dir"; then
            printf 'Profile is locked at %s. Close the browser before migrating.\n' "$dir" >&2
            return 1
        fi
    done
}

destination_is_stub() {
    local dest=$1
    [[ ! -e "$dest" && ! -L "$dest" ]] && return 0
    [[ -d "$dest" && ! -L "$dest" && -r "$dest" && -x "$dest" ]] || return 1
    local -a entries=("$dest"/*)
    (( ${#entries[@]} == 0 )) && return 0
    local stub="$dest/firefox-mpris"
    [[ ${#entries[@]} == 1 && "${entries[0]}" == "$stub" &&
        -d "$stub" && ! -L "$stub" && -r "$stub" && -x "$stub" ]] || return 1
    entries=("$stub"/*)
    (( ${#entries[@]} == 0 ))
}

warn_nonempty_destination() {
    printf 'Warning: skipping automatic migration because %s contains existing data or is not a directory stub. Run --migrate-legacy to preserve a timestamped backup.\n' "$1" >&2
}

# Stage a clean copy before publishing it. The profile root lock serializes
# launchers, and auto-migration only ever removes directories with rmdir.
migrate_profile_root() (
    local root=$1 force=$2 stage tmp previous= timestamp use_ofd_locks=0
    local -a profile_lock_fds=() profile_state=() legacy_state=()
    shopt -s dotglob nullglob
    root=$(realpath -e -- "$root") || return 1
    local legacy="$root/brandbrowser" dest="$root/stratacat"
    exec 9< "$root" || return 1
    flock -x 9 || return 1

    if (( ! force )) && [[ -d "$dest" && ! -L "$dest" && -f "$dest/profiles.ini" && ! -L "$dest/profiles.ini" ]]; then
        return 0
    fi
    if (( ! force )) && ! destination_is_stub "$dest"; then
        warn_nonempty_destination "$dest"
        return 0
    fi
    if [[ -L "$legacy" || ( -d "$dest" && -L "$dest" ) ]]; then
        printf 'Cannot migrate linked profile roots at %s or %s.\n' "$legacy" "$dest" >&2
        return 1
    fi
    if [[ "$(flock --help)" == *--fcntl* ]]; then
        use_ofd_locks=1
    fi
    if (( force )) && [[ -d "$dest" ]]; then
        check_profile_root_locks "$dest" || return 1
    fi
    check_profile_root_locks "$legacy" || return 1
    legacy_state=("${profile_state[@]}")

    stage=$(mktemp -d "$root/stratacat.migrating.XXXXXXXX") || return 1
    trap 'rm -rf -- "$stage"' EXIT
    tmp="$stage/stratacat"
    cp -a -- "$legacy/." "$tmp" || return 1
    rebind_migrated_profiles_ini "$tmp" || return 1
    check_profile_root_locks "$legacy" || return 1
    if [[ "$(printf '%q ' "${legacy_state[@]}")" != "$(printf '%q ' "${profile_state[@]}")" ]]; then
        printf 'Profile directory changed while copying %s. Close the browser and retry migration.\n' "$legacy" >&2
        return 1
    fi

    if [[ -e "$dest" || -L "$dest" ]]; then
        if (( force )); then
            if [[ -d "$dest" ]]; then
                check_profile_root_locks "$dest" || return 1
            fi
            timestamp=$(date +%Y%m%d-%H%M%S) || return 1
            previous="$root/stratacat.backup.$timestamp.$$"
            if [[ -e "$previous" || -L "$previous" ]]; then
                printf 'Cannot move %s aside because %s already exists.\n' "$dest" "$previous" >&2
                return 1
            fi
            mv -T -- "$dest" "$previous" || return 1
        else
            if ! destination_is_stub "$dest" ||
                { [[ -d "$dest/firefox-mpris" ]] && ! rmdir -- "$dest/firefox-mpris"; } ||
                ! rmdir -- "$dest"; then
                warn_nonempty_destination "$dest"
                return 0
            fi
        fi
    fi

    if ! mv -nT -- "$tmp" "$dest" || [[ -d "$tmp" ]]; then
        if [[ -n "$previous" ]]; then
            if ! mv -nT -- "$previous" "$dest" || [[ -e "$previous" || -L "$previous" ]]; then
                printf 'Previous Stratacat profile remains at %s.\n' "$previous" >&2
            fi
        fi
        printf 'Could not install the migrated profile at %s.\n' "$dest" >&2
        return 1
    fi
    if (( force )); then
        printf 'Migrated legacy Brand Browser profiles from %s to %s.\n' "$legacy" "$dest"
        if [[ -n "$previous" ]]; then
            printf 'Previous Stratacat profile backed up to %s.\n' "$previous"
        fi
    fi
)

migrate_legacy_profiles() {
    local force=$1 arg root config_root= found=0 tool
    shift
    for arg in "$@"; do
        case "$arg" in
            --profile|--profile=*|-profile|-profile=*)
                return 0
                ;;
        esac
    done
    if [[ -n "${XDG_CONFIG_HOME:-}" ]]; then
        config_root="$XDG_CONFIG_HOME/mozilla"
    elif [[ -n "${HOME:-}" && -d "$HOME" ]]; then
        config_root="$HOME/.config/mozilla"
    fi
    local -a roots=("$config_root")
    if [[ -n "${HOME:-}" && -d "$HOME" && ! "$HOME/.mozilla" -ef "$config_root" ]]; then
        roots+=("$HOME/.mozilla")
    fi
    for root in "${roots[@]}"; do
        if [[ -n "$root" && -d "$root/brandbrowser" ]]; then
            found=1
            for tool in flock realpath; do
                if ! command -v "$tool" >/dev/null 2>&1; then
                    if (( force )); then
                        die "Install $tool before running --migrate-legacy."
                    fi
                    printf 'Warning: automatic profile migration skipped. Install %s to enable migration.\n' "$tool" >&2
                    return 0
                fi
            done
            if ! migrate_profile_root "$root" "$force"; then
                (( ! force )) || return 1
                printf 'Warning: automatic profile migration failed for %s.\n' "$root/brandbrowser" >&2
            fi
        fi
    done
    if (( force && ! found )); then
        printf 'No legacy Brand Browser profile directory found.\n'
    fi
}

verify_packaged_digest() {
    local file=$1 artifact=$2 digest=$3 line expected=
    local record='^([[:xdigit:]]{64})[[:blank:]][[:blank:]*](.+)$'
    [[ -e "$file" || -L "$file" ]] || return 0
    [[ -f "$file" && -r "$file" ]] || die "Could not read $file."
    while IFS= read -r line || [[ -n "$line" ]]; do
        line=${line%$'\r'}
        if [[ "$line" =~ $record && "${BASH_REMATCH[2]#./}" == "$artifact" ]]; then
            [[ -z "$expected" ]] || die "Multiple SHA-256 entries for $artifact in $file."
            expected=${BASH_REMATCH[1],,}
        fi
    done < "$file"
    [[ -n "$expected" ]] || die "Missing SHA-256 entry for $artifact in $file."
    [[ "$digest" == "$expected" ]] || die "SHA-256 mismatch for $artifact in $file."
}

extract_packaged_browser() (
    local tarball=$1 stage digest extracted
    stage=$(mktemp -d "$dist_dir/.app.XXXXXXXX")
    trap 'rm -rf -- "$stage"' EXIT
    cp --reflink=auto -- "$tarball" "$stage/browser.tar.xz"
    digest=$(sha256sum < "$stage/browser.tar.xz")
    digest=${digest%% *}
    verify_packaged_digest "$dist_dir/SHA256SUMS" "${tarball##*/}" "$digest"

    extracted="$dist_dir/app-$digest"
    if [[ ! -e "$extracted" && ! -L "$extracted" ]]; then
        mkdir -- "$stage/unpacked"
        tar --no-same-owner -xf "$stage/browser.tar.xz" -C "$stage/unpacked"
        [[ -x "$stage/unpacked/stratacat/stratacat" ]] || die "No executable Stratacat browser found in $tarball."
        if [[ -d "$stage/unpacked/stratacat/browser" ]]; then
            touch -- "$stage/unpacked/stratacat/browser/.purgecaches"
        fi
        mv -T -- "$stage/unpacked" "$extracted"
    fi
    [[ -x "$extracted/stratacat/stratacat" ]] || die "Missing Stratacat browser in $extracted."

    # Keep the desktop install command pointed at bundled icons. Browser
    # processes use the digest directory directly, even after another launch.
    if [[ ! -e "$app_root" || -L "$app_root" ]]; then
        if [[ ! "$app_root" -ef "$extracted" ]]; then
            ln -s -- "${extracted##*/}" "$stage/app-link"
            mv -fT -- "$stage/app-link" "$app_root"
        fi
    fi
    printf '%s\n' "$extracted"
)

find_build_browser() {
    local obj=${STRATACAT_OBJ_DIR:-${BRANDBROWSER_OBJ_DIR:-}} pointer latest
    local -a candidates=()
    if [[ -n "$obj" ]]; then
        candidates=("$obj")
    else
        local src=${STRATACAT_SRC_DIR:-${BRANDBROWSER_SRC_DIR:-}}
        if [[ -n "$src" ]]; then
            candidates+=("$src/obj-brand-browser")
        fi
        pointer=$(latest_build_pointer)
        if [[ -f "$pointer" ]] && IFS= read -r latest < "$pointer" && [[ "$latest" == /* ]]; then
            candidates+=("$latest")
        fi
        candidates+=("$repo_dir"/build/obj-{stratacat,brandbrowser,brand-browser}
                     "$repo_dir"/obj-{brandbrowser,brand-browser})
    fi
    for obj in "${candidates[@]}"; do
        if [[ -x "$obj/dist/bin/stratacat" ]]; then
            printf '%s\n' "$obj/dist/bin/stratacat"
            return 0
        fi
    done
    return 1
}

build_is_newer_than_tarball() {
    local build_bin=$1 tarball=$2 bin_dir obj_dir pointer latest marker
    bin_dir=${build_bin%/*}
    obj_dir=${bin_dir%/dist/bin}
    for marker in "$build_bin" \
                  "$bin_dir/libxul.so" \
                  "$bin_dir/platform.ini" \
                  "$bin_dir/application.ini" \
                  "$bin_dir/greprefs.js" \
                  "$bin_dir/browser/.purgecaches" \
                  "$bin_dir/browser"; do
        if [[ -e "$marker" && "$marker" -nt "$tarball" ]]; then
            return 0
        fi
    done
    pointer=$(latest_build_pointer)
    if [[ -f "$pointer" ]] && IFS= read -r latest < "$pointer" &&
        [[ -n "$latest" && "$latest" -ef "$obj_dir" && "$pointer" -nt "$tarball" ]]; then
        return 0
    fi
    return 1
}

if [[ "${1:-}" == "--install-desktop" ]]; then
    install_desktop_integration
    exit 0
fi
if [[ "${1:-}" == "--migrate-legacy" ]]; then
    migrate_legacy_profiles 1
    exit 0
fi

if [[ "${STRATACAT_USE_PACKAGED:-}" == 1 && -n "${STRATACAT_OBJ_DIR:-${BRANDBROWSER_OBJ_DIR:-}}" ]]; then
    die "Cannot combine STRATACAT_USE_PACKAGED=1 with STRATACAT_OBJ_DIR or BRANDBROWSER_OBJ_DIR."
fi

platform=linux
if [[ $(linux_platform) == alpine ]]; then
    platform=linux-musl
fi
arch=$(uname -m)
tarball="$dist_dir/stratacat-${stratacat_version:-1.2.1}-$platform-$arch.tar.xz"
browser_bin=
local_build=
if [[ -n "${STRATACAT_OBJ_DIR:-${BRANDBROWSER_OBJ_DIR:-}}" ]]; then
    browser_bin=$(find_build_browser) || die "Browser executable not found. Run scripts/build.sh or scripts/package.sh."
    app_root=
else
    local_build=$(find_build_browser) || local_build=
    if [[ -d "$dist_dir" ]]; then
        if command -v flock >/dev/null 2>&1; then
            # scripts/package.sh holds the same directory lock during publication.
            exec 8< "$dist_dir"
            flock -x 8
            if [[ -f "$tarball" ]] && {
                [[ "${STRATACAT_USE_PACKAGED:-}" == 1 ]] ||
                [[ -z "$local_build" ]] ||
                ! build_is_newer_than_tarball "$local_build" "$tarball"
            }; then
                app_root=$(extract_packaged_browser "$tarball")
                browser_bin="$app_root/stratacat/stratacat"
            fi
            exec 8<&-
        elif [[ -f "$tarball" ]]; then
            if [[ "${STRATACAT_USE_PACKAGED:-}" == 1 ]]; then
                die "Install flock to launch the packaged browser."
            elif [[ -n "$local_build" ]] && build_is_newer_than_tarball "$local_build" "$tarball"; then
                browser_bin=$local_build
                app_root=
            elif [[ -n "$local_build" ]]; then
                browser_bin=$local_build
                app_root=
                printf 'Warning: launching the local build. Install flock to use the packaged browser.\n' >&2
            else
                die "Install flock to launch the packaged browser."
            fi
        fi
    fi
    if [[ -z "$browser_bin" ]]; then
        if [[ "${STRATACAT_USE_PACKAGED:-}" == 1 ]]; then
            die "Packaged browser not found at $tarball. Run scripts/package.sh."
        fi
        browser_bin=$local_build
        [[ -n "$browser_bin" ]] || die "Browser executable not found. Run scripts/build.sh or scripts/package.sh."
        app_root=
    fi
fi

if [[ -n "${XDG_DATA_HOME:-${HOME:-}}" && -f "$desktop_template" ]]; then
    desktop_file="${XDG_DATA_HOME:-$HOME/.local/share}/applications/stratacat.desktop"
    if [[ ! -f "$desktop_file" ]] ||
        { command -v cmp >/dev/null 2>&1 && ! cmp -s -- "$desktop_file" <(render_desktop_entry); } ||
        desktop_icons_need_refresh; then
        install_desktop_integration || true
    fi
fi

# Stratacat unpacks each verified release into a content-hashed app-<digest>
# directory. Without MOZ_LEGACY_PROFILES=1, Firefox hashes that path into
# installs.ini and creates a fresh empty profile on every update. Before
# enabling MOZ_LEGACY_PROFILES=1, promote a populated dedicated-install profile
# if Default=1 still points at Firefox's empty legacy *.default stub.
stabilize_default_profile() {
    local arg config_root= dest= candidate=
    for arg in "$@"; do
        case "$arg" in
            --profile|--profile=*|-profile|-profile=*|-p|-P|--profilemanager|--version|-v|--help|-h)
                return 0
                ;;
        esac
    done
    if [[ -n "${XDG_CONFIG_HOME:-}" ]]; then
        config_root="$XDG_CONFIG_HOME/mozilla"
    elif [[ -n "${HOME:-}" && -d "$HOME" ]]; then
        config_root="$HOME/.config/mozilla"
    fi
    if [[ -n "$config_root" && -d "$config_root/stratacat" && ! -L "$config_root/stratacat" && -f "$config_root/stratacat/profiles.ini" ]]; then
        dest="$config_root/stratacat"
    elif [[ -n "${HOME:-}" && -d "$HOME/.mozilla/stratacat" && ! -L "$HOME/.mozilla/stratacat" && -f "$HOME/.mozilla/stratacat/profiles.ini" ]]; then
        dest="$HOME/.mozilla/stratacat"
    else
        return 0
    fi
    for arg in flock realpath; do
        command -v "$arg" >/dev/null 2>&1 || return 0
    done
    (
        local ini="$dest/profiles.ini" installs_ini="$dest/installs.ini"
        local preferred_profile= section= line tmp_ini use_ofd_locks=0
        local -a profile_paths=() profile_dirs=() profile_lock_fds=() profile_state=()
        exec 9< "$dest" || exit 0
        flock -x 9 || exit 0
        read_profile_paths "$dest" || exit 0
        if [[ -n "$preferred_profile" && ( -f "$dest/$preferred_profile/brands.sqlite" || -f "$dest/$preferred_profile/prefs.js" ) ]]; then
            exit 0
        fi
        if [[ -f "$installs_ini" && ! -L "$installs_ini" ]]; then
            candidate=$(find_install_default "$installs_ini" '') || candidate=
        fi
        if [[ -z "$candidate" ]]; then
            candidate=$(find_install_default "$ini" Install) || candidate=
        fi
        if [[ -z "$candidate" || "$candidate" == "$preferred_profile" ]]; then
            exit 0
        fi
        if [[ ! -f "$dest/$candidate/brands.sqlite" && ! -f "$dest/$candidate/prefs.js" ]]; then
            exit 0
        fi
        if [[ "$(flock --help 2>&1)" == *--fcntl* ]]; then
            use_ofd_locks=1
        fi
        check_profile_root_locks "$dest" >/dev/null 2>&1 || exit 0
        tmp_ini=$(mktemp "$dest/.profiles.ini.stabilizing.XXXXXXXX") || exit 1
        trap 'rm -f -- "$tmp_ini"' EXIT
        {
            while IFS= read -r line || [[ -n "$line" ]]; do
                line=${line%$'\r'}
                if [[ "$line" == \[*\] ]]; then
                    section=${line:1:-1}
                fi
                if [[ "$section" == Profile* ]]; then
                    [[ "$line" == Default=* ]] && continue
                    if [[ -n "$candidate" && "$line" == "Path=$candidate" ]]; then
                        printf '%s\nDefault=1\n' "$line" || exit 1
                        candidate=
                        continue
                    fi
                fi
                printf '%s\n' "$line" || exit 1
            done < "$ini"
        } > "$tmp_ini" || exit 1
        mv -fT -- "$tmp_ini" "$ini" || exit 1
    )
}

migrate_legacy_profiles 0 "$@"
if [[ -z "${MOZ_LEGACY_PROFILES+x}" ]]; then
    stabilize_default_profile "$@" || true
    export MOZ_LEGACY_PROFILES=1
fi
exec "$browser_bin" "$@"
