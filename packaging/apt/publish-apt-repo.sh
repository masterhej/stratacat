#!/usr/bin/env bash
set -euo pipefail

# Build a signed APT repository directory from built Stratacat .deb packages (#39).
# Usage: packaging/apt/publish-apt-repo.sh --deb-dir dist --out-dir dist/apt --gpg-key <KEY_ID>

usage() {
    cat <<'EOF'
Usage: packaging/apt/publish-apt-repo.sh --deb-dir DIR --out-dir DIR [--gpg-key KEYID] [--suite stable] [--repo-url URL]

Builds a Debian/Ubuntu APT repository layout (pool/main, dists/<suite>/main/binary-<arch>),
generates a landing page and .nojekyll for static hosting, and signs Release / InRelease
with GPG when --gpg-key is provided.
EOF
}

deb_dir=""
out_dir=""
gpg_key=""
suite="stable"
repo_url="https://masterhej.github.io/stratacat"

while (( $# )); do
    case "$1" in
        -h|--help) usage; exit 0 ;;
        --deb-dir|--out-dir|--gpg-key|--suite|--repo-url)
            [[ -n ${2:-} && $2 != --* ]] || { echo "$1 requires a value" >&2; exit 2; }
            case "$1" in
                --deb-dir) deb_dir=$2 ;;
                --out-dir) out_dir=$2 ;;
                --gpg-key) gpg_key=$2 ;;
                --suite) suite=$2 ;;
                --repo-url) repo_url=${2%/} ;;
            esac
            shift 2
            ;;
        *) echo "Unknown option: $1" >&2; exit 2 ;;
    esac
done

[[ -n $deb_dir && -n $out_dir ]] || { usage >&2; exit 2; }
[[ $suite =~ ^[a-zA-Z0-9._-]+$ ]] || { echo "Invalid suite name: $suite" >&2; exit 2; }
command -v dpkg-scanpackages >/dev/null || { echo "Missing dpkg-scanpackages (install dpkg-dev)" >&2; exit 1; }
command -v apt-ftparchive >/dev/null || { echo "Missing apt-ftparchive (install apt-utils)" >&2; exit 1; }

shopt -s nullglob
debs=("$deb_dir"/stratacat_*.deb)
(( ${#debs[@]} > 0 )) || { echo "No stratacat_*.deb files found in $deb_dir" >&2; exit 1; }

mkdir -p -- "$out_dir/pool/main/s/stratacat"
for deb in "${debs[@]}"; do
    install -m644 -- "$deb" "$out_dir/pool/main/s/stratacat/$(basename -- "$deb")"
done

arches=()
for arch in amd64 arm64; do
    matches=("$out_dir/pool/main/s/stratacat/"*"_${arch}.deb")
    if (( ${#matches[@]} == 0 )); then
        continue
    fi
    arches+=("$arch")
    bin_dir="$out_dir/dists/$suite/main/binary-$arch"
    mkdir -p -- "$bin_dir"
    (
        cd -- "$out_dir"
        dpkg-scanpackages --arch "$arch" pool/main > "dists/$suite/main/binary-$arch/Packages"
        gzip -9kf "dists/$suite/main/binary-$arch/Packages"
    )
done

(( ${#arches[@]} > 0 )) || { echo "No amd64 or arm64 .deb packages found in $deb_dir" >&2; exit 1; }

release_dir="$out_dir/dists/$suite"
rm -f -- "$release_dir/Release" "$release_dir/Release.gpg" "$release_dir/InRelease"
tmp_release=$(mktemp)
trap 'rm -f -- "$tmp_release"' EXIT
(
    cd -- "$release_dir"
    apt-ftparchive \
        -o "APT::FTPArchive::Release::Origin=CYBER FRACTURE" \
        -o "APT::FTPArchive::Release::Label=Stratacat" \
        -o "APT::FTPArchive::Release::Suite=$suite" \
        -o "APT::FTPArchive::Release::Codename=$suite" \
        -o "APT::FTPArchive::Release::Architectures=${arches[*]}" \
        -o "APT::FTPArchive::Release::Components=main" \
        release . > "$tmp_release"
)
install -m644 -- "$tmp_release" "$release_dir/Release"

if [[ -n $gpg_key ]]; then
    command -v gpg >/dev/null || { echo "Missing gpg for repository signing" >&2; exit 1; }
    gpg --batch --yes --default-key "$gpg_key" --armor --output "$out_dir/stratacat-archive-keyring.asc" --export "$gpg_key"
    gpg --batch --yes --default-key "$gpg_key" --output "$out_dir/stratacat-archive-keyring.gpg" --export "$gpg_key"
    gpg --batch --yes --default-key "$gpg_key" -abs -o "$release_dir/Release.gpg" "$release_dir/Release"
    gpg --batch --yes --default-key "$gpg_key" --clearsign -o "$release_dir/InRelease" "$release_dir/Release"
    echo "Signed APT repository ready at $out_dir (architectures: ${arches[*]})"
else
    echo "Unsigned APT repository ready at $out_dir (pass --gpg-key for production release signing)"
fi

script_dir=$(CDPATH= cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
install_src="$script_dir/../install.sh"
if [[ -f "$install_src" ]]; then
    install -m644 -- "$install_src" "$out_dir/install.sh"
fi

touch "$out_dir/.nojekyll"
cat > "$out_dir/index.html" <<EOF
<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Stratacat APT Repository</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; max-width: 780px; margin: 40px auto; padding: 0 20px; line-height: 1.6; color: #e6edf3; background: #0d1117; }
    pre { background: #161b22; border: 1px solid #30363d; border-radius: 6px; padding: 14px; overflow-x: auto; }
    code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
    a { color: #58a6ff; }
  </style>
</head>
<body>
  <h1>Stratacat APT Repository</h1>
  <p>Official signed Debian and Ubuntu APT repository for <a href="https://github.com/masterhej/stratacat">Stratacat</a> (architectures: ${arches[*]}).</p>
  <h2>Quick Install</h2>
  <pre><code>curl -fsSL ${repo_url}/install.sh | sudo bash</code></pre>
  <h2>Manual Setup</h2>
  <pre><code>sudo install -d -m 755 /usr/share/keyrings /etc/apt/sources.list.d
curl -fsSL ${repo_url}/stratacat-archive-keyring.gpg | sudo tee /usr/share/keyrings/stratacat-archive-keyring.gpg >/dev/null
echo "deb [arch=\$(dpkg --print-architecture) signed-by=/usr/share/keyrings/stratacat-archive-keyring.gpg] ${repo_url} ${suite} main" | sudo tee /etc/apt/sources.list.d/stratacat.list >/dev/null
sudo apt-get update
sudo apt-get install -y stratacat</code></pre>
  <h2>Repository Metadata</h2>
  <ul>
    <li><a href="dists/${suite}/Release">dists/${suite}/Release</a></li>
    <li><a href="dists/${suite}/InRelease">dists/${suite}/InRelease</a></li>
    <li><a href="stratacat-archive-keyring.asc">stratacat-archive-keyring.asc</a></li>
    <li><a href="stratacat-archive-keyring.gpg">stratacat-archive-keyring.gpg</a></li>
    <li><a href="install.sh">install.sh</a></li>
  </ul>
</body>
</html>
EOF
