<p align="center"><img src="docs/stratacat-logo.png" width="140" alt="Stratacat logo"></p>

<h1 align="center">STRATACAT 1.2</h1>

<p align="center"><strong>One browser for multiple identities, brands, and personas:</strong> separate sign-ins, separate network routes, and a background AI agent you can hand a tab to without losing focus. Built on hardened Firefox ESR 153.9.0 with fail-closed per-profile VPNs, studio chrome tinting, and Gecko paint-time Stealth Dark Mode. By CYBER FRACTURE.</p>

<p align="center"><img src="docs/stratacat-preview.png" alt="Stratacat preview banner"></p>

<p align="center">
  <a href="docs/stratacat-promo.mp4"><img src="https://img.shields.io/badge/Promo_Video-Watch_47s_Demo-7c3aed?logo=vlcmediaplayer&amp;logoColor=white" alt="Watch 47s Stratacat 1.2 Promo Video"></a>
  <a href="https://deepwiki.com/masterhej/stratacat"><img src="https://img.shields.io/badge/DeepWiki-Ask%20DeepWiki-2563eb?logo=bookstack&amp;logoColor=white" alt="Ask DeepWiki"></a>
  <a href="https://github.com/masterhej/stratacat/actions/workflows/ci.yml?query=branch%3Amain"><img src="https://img.shields.io/github/actions/workflow/status/masterhej/stratacat/ci.yml?branch=main&amp;label=CI" alt="CI status on main"></a>
  <a href="https://github.com/masterhej/stratacat/releases/latest"><img src="https://img.shields.io/github/v/release/masterhej/stratacat?label=Latest%20Release" alt="Latest release"></a>
  <a href="https://github.com/masterhej/stratacat/releases"><img src="https://img.shields.io/github/downloads/masterhej/stratacat/total?label=Total%20Downloads" alt="Total downloads"></a>
  <a href="https://github.com/masterhej/stratacat/blob/main/LICENSE"><img src="https://img.shields.io/badge/license-MPL--2.0-8b5cf6" alt="License MPL-2.0"></a>
  <a href="https://github.com/masterhej/stratacat/blob/main/upstream.lock"><img src="https://img.shields.io/badge/base-Firefox%20ESR%20153.9.0-ff7139" alt="Base Firefox ESR 153.9.0"></a>
  <a href="#install"><img src="https://img.shields.io/static/v1?label=platforms&amp;message=Linux%20.deb%20%2F%20Arch%20%2F%20Alpine%20.apk%20%7C%20macOS%20.dmg%20%7C%20Windows%20.zip&amp;color=06b6d4" alt="Platforms: Linux deb, Arch, Alpine apk, macOS dmg, Windows zip"></a>
</p>

<p align="center">
  <a href="docs/stratacat-promo.mp4">Promo Video</a> ·
  <a href="https://cyberfracture.com">Website</a> ·
  <a href="https://deepwiki.com/masterhej/stratacat">DeepWiki</a> ·
  <a href="https://github.com/masterhej/stratacat/releases">Releases</a> ·
  <a href="#why-stratacat">Compare</a> ·
  <a href="#features">Features</a> ·
  <a href="#separate-network-routes--fail-closed-vpn">Per-Identity VPN</a> ·
  <a href="#hand-a-tab-to-a-background-ai-agent">Background AI Agent</a> ·
  <a href="#stealth-dark-mode">Stealth Dark Mode</a> ·
  <a href="#install">Install</a> ·
  <a href="#security--isolation-model">Isolation Model</a>
</p>

## One Browser. Every Identity, Brand & Persona.

Managing client accounts, separate brands, work vs. personal logins, dev/staging environments, or research personas usually forces you to juggle separate browser profiles, separate windows, and fragile extensions. Even then, they still share one IP address, one download folder, and fight over your mouse whenever you run automation.

**Stratacat gives every identity its own self-contained workspace inside one browser:**

- **Separate sign-ins & browser state:** Isolated cookies, site storage, bookmarks, bookmark toolbars, download directories, and file-picker roots, with per-brand studio chrome tinting so you always know which account you are using at a glance *(or flip **Single Profile Mode** to hide the 36 px rail for a full-width single-identity view)*.
- **Separate network routes:** Assign each brand its own WireGuard tunnel, Linux OpenVPN network namespace, SOCKS5/HTTP proxy, or Direct connection, backed by a Gecko C++ fail-closed kill switch so a routed identity never falls back to your host IP.
- **Background AI agent without losing focus:** Click **Share with Agent** on any existing tab (or let `stratacat-agent` open tabs in an allowed brand) so a local MCP or CLI agent can click, type, upload files, and extract data in the background while you keep using your computer normally.
- **Hardened privacy foundation included:** Zero Mozilla telemetry/AIWindow, 4-tier Airgap egress gating, per-identity geolocation/Referer/fingerprint controls, RFP-safe paint-time Stealth Dark Mode, and preconfigured uBlock Origin + LocalCDN.

<table>
  <tr>
    <th width="50%">Dark studio · Slim 36 px identity rail</th>
    <th width="50%">Light studio · Per-brand adaptive chrome tint</th>
  </tr>
  <tr>
    <td><img src="docs/stratacat-dark-workspace.png" alt="Stratacat dark workspace with native title bar, slim 36px identity rail, brand-tinted toolbar, and flush bottom tabs"></td>
    <td><img src="docs/stratacat-light-workspace.png" alt="Stratacat light workspace with native title bar, slim 36px identity rail, adaptive rose brand chrome tint, and flush bottom tabs"></td>
  </tr>
</table>

## Why Stratacat?

<p align="center"><img src="docs/stratacat-comparison-poster.jpg" alt="Stratacat 1.2 comparison poster vs LibreWolf, Floorp, Waterfox, and Firefox"></p>

Focused on multi-identity workspaces, per-identity network routing, background agent automation, and the privacy/isolation stack where Stratacat goes beyond stock Firefox and mainstream forks *(competitor feature status checked against official documentation in December 2026; **❌ No** indicates no equivalent built-in feature documented)*:

| Capability | Stratacat 1.2.0 | LibreWolf | Floorp | Waterfox | Firefox |
| --- | :---: | :---: | :---: | :---: | :---: |
| **Multiple identities &amp; brands in one window** *(isolated sign-ins, cookies/storage, per-brand bookmark folders &amp; toolbars, downloads, file-picker roots, studio chrome tinting, slim rail + Single Profile Mode)* | **✅ Built-in** | ⚠️ Separate OS profiles only | ⚠️ Workspaces + optional containers *(no per-workspace file roots/tinting)* | ⚠️ Separate OS profiles or basic containers | ⚠️ Separate OS profiles or basic containers |
| **Separate network route per identity (fail-closed VPN)** *(BYO WireGuard userspace or Linux OpenVPN netns, per-brand proxy, remote SOCKS5 DNS, Gecko C++ proxy/socket/DNS/WebRTC/LAN guards, kill switch &amp; provenance lock)* | **✅ Built-in** | ❌ No | ⚠️ Firefox VPN only *(no BYO per-workspace tunnel)* | ❌ No *(Oblivious DNS only)* | ⚠️ Built-in VPN *(no BYO per-container tunnel/provenance lock)* |
| **Background AI agent you can hand a tab to** *(authenticated local endpoint, 50-tool MCP stdio &amp; CLI, isolated virtual input without stealing focus, cross-platform upload broker, 1-click tab sharing)* | **✅ Built-in** | ❌ No | ❌ No | ❌ No | ⚠️ WebDriver/BiDi &amp; Smart Window *(no local MCP + tab share)* |
| **Per-identity RFP, Geolocation &amp; Referer controls** *(per-brand RFP, RFP-linked letterboxing, UTC, strict FPI, live Geolocation API spoofing on Direct &amp; VPN, 7-mode HTTP `Referer` spoofing)* | **✅ Per-identity** | ⚠️ Global RFP/letterboxing *(no per-profile Geo/Referer spoofing UI)* | ❌ No | ⚠️ Global ETP &amp; referrer policy *(no per-container spoofing)* | ⚠️ Global ETP &amp; advanced RFP *(no per-container suite)* |
| **RFP-safe paint-time Stealth Dark Mode** *(Gecko paint-time darkening under RFP, per-brand defaults, per-site tuning, palettes &amp; auto-skip without extensions)* | **✅ Built-in** | ❌ No *(RFP forces light scheme)* | ❌ No *(UI themes only)* | ❌ No *(UI palettes only)* | ❌ No *(website preference only)* |
| **4-tier Airgap hardening &amp; RemoteSettings gate** *(`Airgap` default / `Vault` / `Daily` / `Open` presets, HTTPS-validated custom endpoints, stripped telemetry/Nimbus/AIWindow)* | **✅ 4-tier gate** | ⚠️ Single hardened preset *(selected Mozilla updates active)* | ⚠️ Telemetry off *(no tiered RemoteSettings gate)* | ⚠️ Telemetry off *(no tiered RemoteSettings gate)* | ❌ No *(opt-out controls &amp; enterprise policies only)* |
| **Preconfigured uBlock Origin + LocalCDN** *(both pinned &amp; bundled with enterprise coexistence rules out of the box)* | **✅ Coexistence pair** | ⚠️ uBlock Origin only | ❌ No *(manual install)* | ⚠️ Built-in static blocker *(no LocalCDN)* | ❌ No *(manual install)* |
| **Automated security backport pipeline** *(in-tree Mozilla advisory/Bugzilla, Tor BaseBrowser &amp; Konform patch triage + signed ESR verifier)* | **✅ In-tree** | ⚠️ Distro/downstream tracking | ⚠️ Downstream rebase | ⚠️ Downstream rebase | ✅ Upstream source |

## Features

### Separate Sign-Ins, Chrome Tinting & Single Profile Mode

- **Every identity stays cleanly separated in one window.** Each brand/persona is a Gecko `UserContextId`-backed workspace with dedicated cookie and site storage jars, isolated bookmark folders and bookmark toolbar views, separate download paths, and identity-scoped file-picker roots. *(Places browsing history is locked off globally by policy.)*
- **Unmistakable visual separation, or zero chrome clutter.** Every brand tints the browser chrome into its own studio palette (hydrated synchronously on first paint with zero startup flash), paired with clean rectangular chrome and flush bottom tabs. Switch identities from the slim 36 px rail (with priority badge overflow `+N`) or `Ctrl+Alt+K` (`Ctrl+K` / `Ctrl+E` go straight to native search).
- **Single Profile Mode whenever you want it.** Hide the slim rail in one click (`Settings → Tabs and browsing`, View → Toolbars, or toolbar right-click) while keeping active identity isolation, new-window profile inheritance, and live address-bar VPN fallback warnings intact.

### Separate Network Routes & Fail-Closed VPN

Give each brand or persona its own egress (Direct, explicit SOCKS5/HTTP proxy, **WireGuard**, or Linux **OpenVPN**) simultaneously in the same browser window. `stratacat-vpn-bridge` runs **WireGuard** in-process via `wireguard-go` and its userspace TCP/IP stack (works on Linux, macOS, and Windows without kernel modules), and runs **OpenVPN** on Linux inside a dedicated **per-tunnel network namespace** with exclusive namespace reservation and default-DROP `iptables`/`ip6tables` rules. [VPN bridge documentation](tools/vpn-bridge/README.md)

| Ring | Fail-closed enforcement for VPN-routed identities |
| --- | --- |
| **1 · Proxy, Remote DNS &amp; Config Integrity** | VPN-required identities lock to their assigned tunnel proxy and resolve destination hostnames remotely over SOCKS5 through the tunnel *(the host resolver may still resolve the VPN endpoint hostname itself)*. Config imports enforce strict byte caps (`128 KiB` WireGuard, `1 MiB` OpenVPN) before persistence, and `BrandTunnelManager` re-verifies the stored SHA-256 digest before starting the bridge, failing closed on tampering even if `failClosed` was previously unchecked. |
| **2 · Gecko C++ Network Guards** | `BrandPrivacyPolicy` enforces hard blocks at the proxy (`nsProtocolProxyService`), socket (`nsSocketTransport2`), DNS (`nsDNSService2`), and WebRTC (`PeerConnectionImpl`) layers. It rejects conflicting container identities, direct fallbacks, native destination DNS lookups, WebRTC leaks, and private/LAN access for VPN-bound contexts. |
| **3 · Kill Switch &amp; Provenance Lock** | A process-wide gate blocks VPN-required loads at startup and on disconnect, showing `BrandNetError` and automatically reloading verified GET pages once the tunnel reconnects. Downgrading a brand with saved VPN provenance to Direct while retaining its cookies/storage requires an explicit, revision-bound confirmation (and surfaces a persistent address-bar warning, including in Single Profile Mode). |

### Hand a Tab to a Background AI Agent

- **Automate inside any logged-in brand without losing focus.** Stratacat's native agent endpoint drives tabs in the background using isolated virtual input: clicking, typing, navigating, and uploading files using that identity's existing session, cookies, and network route while your real mouse and active window stay completely untouched.
- **One-click tab sharing &amp; live AI indicator.** Toggle **Share with Agent** on any tab you opened yourself to hand it directly to your local agent. Agent-active tabs display a clear visual highlight and can be handed back with `release_tab` without closing them.
- **Cross-platform local transport &amp; safe upload broker.** `stratacat-agent` connects locally over authenticated UNIX sockets on Linux &amp; macOS and authenticated IPv4 loopback TCP on Windows (capped concurrent clients + 5 s auth deadline), exposes **50 MCP tools** over stdio plus a standalone CLI, and stages file uploads safely within each brand's upload root (`openat2` on Linux amd64/arm64, XNU `O_NOFOLLOW_ANY` on macOS, canonical root-confined staging on Windows). [Agent CLI &amp; MCP documentation](tools/agent-mcp/README.md)

### Per-Identity Geolocation, Referer & Anti-Fingerprinting Controls

- **Per-brand controls at the top of Settings → Privacy & Security.** Tune each identity independently: Resist Fingerprinting (RFP), RFP-linked Letterboxing (auto-enabled with RFP unless explicitly opted out), UTC timezone spoofing, Dynamic Theme, strict First-Party Isolation (`privacy.firstparty.isolate`), Beacon API mocking (`navigator.sendBeacon`), Geolocation &amp; GeoClue controls, and separate Screen / Video Wake Lock toggles. Unknown brand-range contexts fail closed on geolocation and network lookup until policy loads.
- **Per-identity Geolocation API spoofing (Direct &amp; VPN).** Match a brand's apparent location to its market or VPN exit by pasting decimal coordinates, DMS/DDM coordinates, a `geo:` URI, or a Google Maps, OpenStreetMap, Bing Maps, or Apple Maps link. Gecko synthesizes positions in-process and pushes live updates to active `watchPosition` watchers; clearing coordinates while spoofing is active fails closed with `PERMISSION_DENIED`.
- **7-mode HTTP `Referer` policy.** Configure per-brand or default behavior across *Inherit*, *Default*, *Strict trim*, *Same-origin only*, *Strip*, *Target-origin spoofing*, and *Custom-origin spoofing* (canonical HTTP/HTTPS origin, method-aware cross-origin guard).

### Stealth Dark Mode

- **Gecko paint-time darkening under RFP.** Unlike dark-mode extensions that inject DOM styles or flip `prefers-color-scheme: dark`, Stratacat applies perceptual tone mapping directly in Gecko's paint pipeline during rendering. That keeps RFP's uniform light `prefers-color-scheme` reporting intact in **Dynamic** and **Filter** modes (while explicit **Native** mode opts in to reporting dark preference to sites).
- **One-click Sun/Moon toggle &amp; per-site tuning.** Click the address-bar icon to toggle darkening for the current hostname and remember it automatically, or open the tuning popover to switch between **Off / Native / Dynamic / Filter**, pick built-in palettes, adjust brightness/contrast/sepia, and auto-skip sites that are already dark.

### Hardened Privacy Foundation, Extensions & Power-User Controls

Choose your exact Mozilla service egress posture during first-run onboarding or anytime in **Settings → Privacy & Security → Profile Hardening**:

| Tier | RemoteSettings &amp; external services | Tradeoff &amp; best use |
| --- | --- | --- |
| **Airgap** *(default)* | Disables RemoteSettings network access and background Mozilla service endpoints completely; loads packaged offline dumps only. | Zero background Mozilla egress. *Note: disables online Safe Browsing list updates and locks OCSP off; switch to **Vault** when you want signed security list updates.* |
| **Vault** | Allows only signed, security-focused RemoteSettings collections (CRLite/OneCRL, certificate intermediates, public suffix/blocklists) over HTTPS-validated endpoints. | Minimal external trust while keeping revocation and security metadata fresh. |
| **Daily** | Adds compatibility collections and optional web features (e.g., WebGPU) while keeping telemetry, Nimbus, and Mozilla AI disabled. | Balanced daily browsing with strong egress hygiene. |
| **Open** | Unlocks RemoteSettings collections (still excluding blocked telemetry/Nimbus/AI collections) and custom HTTPS service overrides. | Useful for troubleshooting site compatibility or custom self-hosted mirrors. |

Across **all four tiers**, enterprise policies and source patches strip or lock off Mozilla Telemetry, Studies/Nimbus, Pocket, Firefox Home, and Mozilla AIWindow/Smart Window integrations (while keeping Stratacat's opt-in local agent independent), and enforce HTTPS validation on RemoteSettings servers, attachment CDNs, fetches, and redirects.

- **uBlock Origin + LocalCDN coexistence.** Both extensions are pinned by SHA-256 in [`upstream.lock`](upstream.lock), bundled in `distribution/extensions`, and preconfigured via [`config/policies.json`](config/policies.json) so uBlock rules and LocalCDN resource redirection coexist cleanly in every identity.
- **Automated security backport triage.** [`scripts/security/harvest-security-feeds.py`](scripts/security/harvest-security-feeds.py) monitors Mozilla security advisories/Bugzilla, Tor BaseBrowser changes, and Konform patch queues (plus LibreWolf/Mullvad release signals), while [`scripts/security/check-upstream-esr.py`](scripts/security/check-upstream-esr.py) verifies Mozilla's PGP-signed ESR checksums and prunes landed backports automatically on ESR upgrades.
- **Power-user chrome.** Configurable right-click image search (Google Lens, Yandex, TinEye, Bing Visual Search, SauceNAO, IQDB, or custom `{url}` templates), address-bar suggestions, blank New Tab, Firefox Sidebar &amp; Picture-in-Picture removed, and KeePassXC Native Messaging support.

## Gallery

<table>
  <tr>
    <th width="50%">Gecko Paint-Time Stealth Dark Mode (under RFP)</th>
    <th width="50%">Single Profile Mode (Sidebar Hidden)</th>
  </tr>
  <tr>
    <td><img src="docs/stratacat-stealth-darkmode.png" alt="Bright webpage darkened live by Gecko paint-time Stealth Dark Mode under ResistFingerprinting with tuning popover and native title bar"></td>
    <td><img src="docs/stratacat-single-profile.png" alt="Stratacat Single Profile Mode with hidden profile rail and native title bar"></td>
  </tr>
</table>

<table>
  <tr>
    <th width="50%">Profile Hardening, Privacy &amp; Geolocation Spoofing</th>
    <th width="50%">Fail-Closed VPN Kill Switch</th>
  </tr>
  <tr>
    <td><img src="docs/stratacat-privacy-geospoof.png" alt="Privacy and Security settings showing 4-tier Profile Hardening and per-profile geolocation spoofing with native title bar"></td>
    <td><img src="docs/stratacat-vpn-killswitch.png" alt="Stratacat fail-closed VPN kill switch block page with native title bar"></td>
  </tr>
</table>

<table>
  <tr>
    <th width="50%">Configurable Right-Click Image Search</th>
    <th width="50%">Built-In uBlock Origin + LocalCDN</th>
  </tr>
  <tr>
    <td><img src="docs/stratacat-visual-search.png" alt="Stratacat Settings showing configurable Right-Click Image Search Services with native title bar"></td>
    <td><img src="docs/stratacat-addons.png" alt="Stratacat Add-ons Manager showing bundled uBlock Origin and LocalCDN with native title bar"></td>
  </tr>
</table>

## Architecture

```mermaid
flowchart LR
    Profiles["Brand profiles / Single Profile Mode"] -->|"Per-brand policy &amp; hardening tier"| Gecko["Gecko C++ BrandPrivacyPolicy + StealthDarkFilter"]
    Gecko -->|"Airgap / Vault / Daily / Open"| Egress["HTTPS RemoteSettings Egress Gate"]
    Gecko -->|"VPN traffic &amp; remote SOCKS5 DNS"| Bridge["stratacat-vpn-bridge"]
    Bridge --> WG["WireGuard userspace stack"]
    Bridge --> OVPN["OpenVPN per-tunnel Linux netns"]
    Profiles -->|"Agent permission &amp; shared tabs"| BrowserAgent["Browser agent endpoint"]
    BrowserAgent <-->|"Auth UNIX socket / Win loopback TCP"| Agent["stratacat-agent · 50-tool MCP &amp; CLI"]
```

## Install

Download verified **Stratacat v1.2.0** release packages and `SHA256SUMS` from the [Stratacat v1.2.0 release](https://github.com/masterhej/stratacat/releases/tag/v1.2.0).

### Debian / Ubuntu (`.deb`)

```bash
curl -fLO https://github.com/masterhej/stratacat/releases/download/v1.2.0/stratacat_1.2.0_amd64.deb
sudo apt install ./stratacat_1.2.0_amd64.deb
```

### Arch Linux (`.pkg.tar.zst`)

Install the prebuilt x86-64 package directly from the release, or build locally from [`packaging/arch/PKGBUILD`](packaging/arch/PKGBUILD):

```bash
curl -fLO https://github.com/masterhej/stratacat/releases/download/v1.2.0/stratacat-1.2.0-1-x86_64.pkg.tar.zst
sudo pacman -U ./stratacat-1.2.0-1-x86_64.pkg.tar.zst
```

### Alpine Linux x86-64 (`musl` `.apk`)

```bash
curl -fLO https://github.com/masterhej/stratacat/releases/download/v1.2.0/stratacat-1.2.0-r0.apk
sudo apk add --allow-untrusted ./stratacat-1.2.0-r0.apk
```

### macOS Apple Silicon (`.dmg`)

```bash
curl -fLO https://github.com/masterhej/stratacat/releases/download/v1.2.0/stratacat-1.2.0-macos-arm64.dmg
open stratacat-1.2.0-macos-arm64.dmg
```

### Windows x86-64 (`.zip`)

Download [`stratacat-1.2.0-windows-x86_64.zip`](https://github.com/masterhej/stratacat/releases/download/v1.2.0/stratacat-1.2.0-windows-x86_64.zip), verify its SHA-256 digest against `SHA256SUMS`, extract, and launch `stratacat.exe`.

### Portable Linux x86-64 (`.tar.xz`)

```bash
curl -fLO https://github.com/masterhej/stratacat/releases/download/v1.2.0/stratacat-1.2.0-linux-x86_64.tar.xz
curl -fLO https://github.com/masterhej/stratacat/releases/download/v1.2.0/SHA256SUMS
sha256sum -c SHA256SUMS --ignore-missing && tar -xJf stratacat-1.2.0-linux-x86_64.tar.xz
./stratacat/stratacat
```

From a source checkout, `./stratacat.sh` verifies `dist/SHA256SUMS`, unpacks into a content-hashed directory, registers desktop icons, and preserves your profile automatically.

### MCP & CLI Quickstart

Enable agent access in Stratacat, allow the target profile, and share any existing tab you want the agent to use. Add `stratacat-agent` to your `PATH` and configure your MCP client to launch the local stdio server:

```bash
stratacat-agent mcp
```

Call `session_start` once in your MCP client to open a session, or drive tabs directly from the CLI:

```bash
stratacat-agent discover
stratacat-agent --profile Work session start "README demo"
stratacat-agent open --block-media https://example.com
read -r -p 'Tab ID from open: ' TAB_ID
stratacat-agent extract --tab "$TAB_ID" --mode markdown --max-chars 12000
stratacat-agent snapshot --tab "$TAB_ID" --format compact --max-nodes 500
stratacat-agent session stop
```

See the [agent documentation](tools/agent-mcp/README.md) for `fetch`, `batch`, file uploads, and socket/loopback discovery.

## Build from Source

Install Firefox's platform build prerequisites plus Bash, curl, Git, GNU coreutils, tar with XZ support, `flock`, Go, and Python 3.12 (`uv python install 3.12` on distros with a newer default Python). [Firefox Linux build prerequisites](https://firefox-source-docs.mozilla.org/setup/linux_build.html)

```bash
./scripts/fetch-upstream.sh
./scripts/apply-patches.sh --check
./scripts/apply-patches.sh
STRATACAT_DISABLE_TESTS=1 STRATACAT_LTO=thin ./scripts/build.sh
```

Package for your target format:

```bash
./scripts/package.sh         # Portable Linux glibc or Alpine musl .tar.xz
./scripts/package-deb.sh     # Debian / Ubuntu .deb
./scripts/package-arch.sh    # Arch Linux .pkg.tar.zst
./scripts/package-alpine.sh  # Alpine Linux .apk
```

For multi-OS builds (`deb`, `arch`, `alpine`, `macos`, `windows`, and cross-compiled helpers), use [`scripts/build-buildlab.sh`](scripts/build-buildlab.sh).

## Security & Isolation Model

- **Browser boundary.** Brand profiles separate browser-managed state (`UserContextId` cookies/storage, bookmarks, downloads, file-picker roots) within one desktop account. Host files, desktop services, and native helpers still run with your OS account's permissions; file-picker roots and path checks are browser-level guardrails, not an OS filesystem sandbox.
- **Network boundary.** VPN-required profiles fail closed at startup, disconnect, and config-tamper detection until their assigned tunnel is verified ready. Explicit Direct profiles and acknowledged unprotected states follow the host routing table.
- **Agent boundary.** Browser control is restricted to local authenticated IPC (UNIX socket on Linux/macOS, IPv4 loopback TCP on Windows), explicitly permitted profiles, and agent-owned or user-shared tabs. Upload staging enforces the profile's upload root using `openat2` on Linux amd64/arm64 and native root-confined staging on macOS and Windows.
- **Reporting.** Follow the [security policy](.github/SECURITY.md) for vulnerabilities, or open [GitHub Issues](https://github.com/masterhej/stratacat/issues) for bugs and feature requests.

## License & Credits

Stratacat 1.2 is built by **CYBER FRACTURE** on Mozilla **Firefox ESR 153.9.0**, pinned in [`upstream.lock`](upstream.lock). Stratacat's Firefox-derived code is licensed under [MPL-2.0](LICENSE). See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) and Firefox's `about:license` for third-party terms. [CYBER FRACTURE](https://cyberfracture.com)
