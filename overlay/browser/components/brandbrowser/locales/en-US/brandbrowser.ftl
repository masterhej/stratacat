# This Source Code Form is subject to the terms of the Mozilla Public
# License, v. 2.0. If a copy of the MPL was not distributed with this
# file, You can obtain one at https://mozilla.org/MPL/2.0/.

brandbrowser-rail =
    .aria-label = Profiles
brandbrowser-rail-pinned =
    .aria-label = Pinned profiles
brandbrowser-add-action =
    .aria-label = Add profile
    .title = Add profile
brandbrowser-switch-action =
    .aria-label = Search profiles
    .title = Search profiles (Ctrl+Alt+K)
brandbrowser-library-action =
    .aria-label = Profile library
    .title = Profile library
brandbrowser-profile-sidebar-menu =
    .label = Profile Sidebar
brandbrowser-hide-rail-menu =
    .label = Hide Profile Sidebar (Single-Profile Mode)

brandbrowser-badge-audio =
    .aria-label = Playing audio
    .title = Playing audio
    .tooltiptext = { brandbrowser-badge-audio.title }
brandbrowser-badge-capture =
    .aria-label = Camera, microphone, or screen sharing
    .title = Camera, microphone, or screen sharing
    .tooltiptext = { brandbrowser-badge-capture.title }
brandbrowser-badge-upload =
    .aria-label = Upload in progress
    .title = Upload in progress — a tab in this profile is actively uploading data
    .tooltiptext = { brandbrowser-badge-upload.title }
brandbrowser-vpn-connected =
    .aria-label = Network route connected
    .title = Network route connected
    .tooltiptext = { brandbrowser-vpn-connected.title }
brandbrowser-vpn-blocked =
    .aria-label = Network access blocked by kill switch
    .title = Network access blocked by kill switch
    .tooltiptext = { brandbrowser-vpn-blocked.title }
brandbrowser-rail-route-fallback =
    .aria-label = { brandbrowser-rail-route-fallback.title }
    .title = VPN unavailable — using normal network route
    .tooltiptext = { brandbrowser-rail-route-fallback.title }
brandbrowser-vpn-disconnected =
    .aria-label = Network route disconnected
    .title = Network route disconnected
    .tooltiptext = { brandbrowser-vpn-disconnected.title }
brandbrowser-vpn-pending =
    .aria-label = Waiting for network route status
    .title = Waiting for network route status
    .tooltiptext = { brandbrowser-vpn-pending.title }
brandbrowser-badge-agent-active =
    .aria-label = AI agent running
    .title = AI agent running
    .tooltiptext = { brandbrowser-badge-agent-active.title }
brandbrowser-badge-agent-paused =
    .aria-label = AI agent paused
    .title = AI agent paused
    .tooltiptext = { brandbrowser-badge-agent-paused.title }
# $reason (String) - Why the agent needs attention.
# $reasonState (String) - "none" when there is no handoff reason.
brandbrowser-badge-agent-handoff =
    .aria-label = AI agent needs attention
    .title = { $reasonState ->
        [none] AI agent needs attention
       *[other] AI agent needs you: { $reason }
    }
    .tooltiptext = { brandbrowser-badge-agent-handoff.title }

# $brand (String) - The profile name.
# $audio, $capture, $upload (String) - "on" or "off".
# $vpn (String) - The network route status or "none".
# $state (String) - The agent status.
# $reason (String) - Why the agent needs attention.
# $reasonState (String) - "none" when there is no handoff reason.
brandbrowser-rail-brand-status =
    .title = { $brand }{ $audio ->
        [on] { " — " }{ brandbrowser-badge-audio.title }
       *[off] { "" }
    }{ $capture ->
        [on] { " — " }{ brandbrowser-badge-capture.title }
       *[off] { "" }
    }{ $upload ->
        [on] { " — " }{ brandbrowser-badge-upload.aria-label }
       *[off] { "" }
    }{ $vpn ->
        [connected] { " — " }{ brandbrowser-vpn-connected.title }
        [blocked] { " — " }{ brandbrowser-vpn-blocked.title }
        [fallback] { " — " }{ brandbrowser-rail-route-fallback.title }
        [disconnected] { " — " }{ brandbrowser-vpn-disconnected.title }
        [pending] { " — " }{ brandbrowser-vpn-pending.title }
       *[none] { "" }
    }{ $warning ->
        [direct_kept_data] { " — " }{ brandbrowser-rail-route-unprotected-direct.title }
        [kill_switch_disabled] { " — " }{ brandbrowser-rail-route-killswitch-off.title }
       *[none] { "" }
    }{ $state ->
        [active] { " — " }{ brandbrowser-badge-agent-active.title }
        [paused] { " — " }{ brandbrowser-badge-agent-paused.title }
        [handoff] { " — " }{ brandbrowser-badge-agent-handoff.title }
       *[idle] { "" }
    }
    .tooltiptext = { brandbrowser-rail-brand-status.title }
    .aria-label = { brandbrowser-rail-brand-status.title }

# $state (String) - Whether the tab is idle, shared, or in use by an agent.
brandbrowser-agent-share-menu =
    .label = { $state ->
        [idle] Share Tab with AI
       *[other] Stop Sharing Tab with AI
    }
    .tooltiptext = { $state ->
        [active] AI agent is using this tab — click to stop sharing
        [paused] AI agent is paused on this tab — click to stop sharing
        [handoff] AI agent needs your attention on this tab — click to stop sharing
        [shared] This tab is shared with AI and waiting for an agent — click to stop sharing
       *[idle] Share Tab with AI — allow an AI agent to use this tab
    }

brandbrowser-edit-menu =
    .label = Edit Profile…
brandbrowser-new-tab-menu =
    .label = New Tab
brandbrowser-new-window-menu =
    .label = Open in New Window
brandbrowser-pin-menu =
    .label = Pin Profile
brandbrowser-unpin-menu =
    .label = Unpin Profile
brandbrowser-archive-menu =
    .label = Archive Profile
brandbrowser-delete-menu =
    .label = Delete Profile…
brandbrowser-agent-watch-menu =
    .label = Watch Agent Live
brandbrowser-agent-pause-menu =
    .label = Pause Agent
brandbrowser-agent-resume-menu =
    .label = Resume Agent
brandbrowser-agent-take-over-menu =
    .label = Take Over Agent Tab
brandbrowser-agent-stop-menu =
    .label = Stop Agent (Kill Switch)

# $name (String) - The visual search service name.
brandbrowser-context-image-search =
    .label = Search Image with { $name }
brandbrowser-context-image-search-menu =
    .label = Search Image with
brandbrowser-context-image-search-all =
    .label = Search with All Enabled Services

brandbrowser-create-title = Create Profile
brandbrowser-edit-title = Edit Profile
brandbrowser-identity-section = Profile identity
brandbrowser-name = Name
brandbrowser-name-required = Enter a profile name.
brandbrowser-group = Folder or group
brandbrowser-icon = Icon
brandbrowser-icon-monogram = Monogram
brandbrowser-photo = Logo or photo
brandbrowser-remove-photo = Remove photo
brandbrowser-photo-error = Choose a PNG, JPEG, WebP, GIF, or AVIF image up to 8 MB.
brandbrowser-custom-color = Accent color (hex)
brandbrowser-color-picker =
    .aria-label = Accent color picker
    .title = Choose accent color
brandbrowser-color-violet =
    .aria-label = Violet
    .title = Violet
brandbrowser-color-cyan =
    .aria-label = Cyan
    .title = Cyan
brandbrowser-color-pink =
    .aria-label = Pink
    .title = Pink
brandbrowser-color-emerald =
    .aria-label = Emerald
    .title = Emerald
brandbrowser-color-orange =
    .aria-label = Orange
    .title = Orange
brandbrowser-color-blue =
    .aria-label = Blue
    .title = Blue
brandbrowser-color-rose =
    .aria-label = Rose
    .title = Rose
brandbrowser-color-yellow =
    .aria-label = Yellow
    .title = Yellow

brandbrowser-social-section = Social apps to pin
brandbrowser-template-meta = Meta Business Suite
brandbrowser-template-instagram = Instagram
brandbrowser-template-x = X
brandbrowser-template-tiktok = TikTok
brandbrowser-template-linkedin = LinkedIn
brandbrowser-template-youtube = YouTube Studio
brandbrowser-template-gmail = Gmail
brandbrowser-expected-handle =
    .aria-label = Expected account handle
    .placeholder = Expected handle

brandbrowser-folder-section = File folders
brandbrowser-upload-dir = Upload folder
brandbrowser-download-dir = Download folder
brandbrowser-browse = Browse…
brandbrowser-reset-folder = Reset

brandbrowser-route-section = VPN or proxy
brandbrowser-route-type = Network route
brandbrowser-route-direct = Direct
brandbrowser-route-wireguard = WireGuard
brandbrowser-route-openvpn = OpenVPN
brandbrowser-route-socks5 = SOCKS5 proxy
brandbrowser-route-http = HTTP proxy
brandbrowser-import-config = Import configuration…
brandbrowser-route-config-present = Configuration imported
brandbrowser-route-config-empty = Choose a configuration file
brandbrowser-route-file-required = Import a configuration for the selected VPN.
brandbrowser-route-file-error = Choose a file with the extension for the selected VPN.
brandbrowser-proxy-host = Proxy hostname or IP address
brandbrowser-proxy-port = Proxy port
brandbrowser-fail-closed = Fail-closed kill switch

brandbrowser-agent-section = AI Agent
brandbrowser-agent-allowed = Allow local AI agent access
brandbrowser-agent-allow-profile-passwords = Allow AI agent to use saved passwords for this profile
brandbrowser-agent-input-profile = Agent input cadence
brandbrowser-agent-input-profile-instant = Instant (default)
brandbrowser-agent-input-profile-natural = Natural
brandbrowser-agent-allowed-origins = Allowed origins (one per line, optional; use * for any site)
brandbrowser-agent-global-hint = Local AI agents also require enabling the global runtime in Settings > Tabs and browsing (or launching with --agent).
brandbrowser-agent-open-global-settings = Open Global Agent Settings

brandbrowser-cancel = Cancel
brandbrowser-save = Save Profile
brandbrowser-ok = OK
brandbrowser-error-title = Stratacat
brandbrowser-error = Stratacat couldn’t complete this action.

brandbrowser-switch-title = Switch Profile
brandbrowser-switch-input =
    .aria-label = Search profiles
    .placeholder = Search by name, group, or handle
brandbrowser-switch-empty = No matching profiles.
brandbrowser-external-title = Open Link in a Profile
brandbrowser-external-empty = Create a profile to open links in it.
brandbrowser-delete-title = Delete Profile

# $count (Number) - Open tabs for the profile across all windows.
brandbrowser-delete-summary =
    { $count ->
        [0] This profile has no open tabs. Deleting it permanently removes its profile data.
        [one] Deleting this profile will close its { $count } open tab and permanently remove its profile data.
       *[other] Deleting this profile will close its { $count } open tabs and permanently remove its profile data.
    }
brandbrowser-delete-confirm-name = Type the profile name to confirm
brandbrowser-delete-submit = Delete Profile

# $brand (String) - The active profile's name.
brandbrowser-drawer-title = { $brand } Library
brandbrowser-close-drawer =
    .aria-label = Close profile library
    .title = Close profile library
brandbrowser-drawer-views =
    .aria-label = Profile library views
brandbrowser-drawer-bookmarks = Bookmarks
brandbrowser-drawer-history = History
brandbrowser-drawer-downloads = Downloads
brandbrowser-drawer-agent = Agent
brandbrowser-pinned-apps = Pinned Apps
brandbrowser-bookmarks-title = Bookmarks
brandbrowser-pinned-empty = No pinned apps for this profile.
brandbrowser-bookmarks-empty = No bookmarks for this profile.
brandbrowser-history-empty = No history for this profile.
brandbrowser-history-no-results = No matching history.
brandbrowser-downloads-empty = No downloads for this profile.
brandbrowser-history-search =
    .aria-label = Search profile history
    .placeholder = Search profile history
brandbrowser-history-clear = Clear Profile History
brandbrowser-open-download-folder = Open Containing Folder
brandbrowser-library-loading = Loading profile library…
brandbrowser-library-error = Couldn’t load the profile library.

# $brand (String) - The watched profile's name.
brandbrowser-agent-watch-title = { $brand } Agent
brandbrowser-agent-status-running = Running
brandbrowser-agent-status-paused = Paused
brandbrowser-agent-status-idle = Not running
# $reason (String) - Why the agent needs attention.
# $reasonState (String) - "none" when there is no handoff reason.
brandbrowser-agent-status-handoff =
    { $reasonState ->
        [none] Needs you
       *[other] Needs you: { $reason }
    }
brandbrowser-agent-watch-tab = Agent tab
brandbrowser-agent-watch-idle = There is no active agent session.
brandbrowser-agent-watch-no-tabs = The agent has no active tabs.
brandbrowser-agent-watch-loading = Waiting for the live agent preview…
brandbrowser-agent-watch-unavailable = Live agent preview is unavailable.
brandbrowser-agent-watch-error = Couldn’t load the live agent preview.
# $brand (String) - The watched profile's name.
brandbrowser-agent-watch-image =
    .alt = Live preview of the { $brand } AI agent tab
brandbrowser-agent-watch-take-over = Take Over
brandbrowser-agent-watch-return-bot = Return to Bot
brandbrowser-agent-watch-pause = Pause
brandbrowser-agent-watch-resume = Resume
brandbrowser-agent-watch-stop = Stop (Kill Switch)

brandbrowser-rail-route-unprotected-direct =
    .title = Direct connection — sites can link your real IP to retained VPN profile data
    .tooltiptext = { brandbrowser-rail-route-unprotected-direct.title }
    .aria-label = { brandbrowser-rail-route-unprotected-direct.title }
brandbrowser-rail-route-killswitch-off =
    .title = VPN kill switch disabled — sites can see your real IP if the route fails
    .tooltiptext = { brandbrowser-rail-route-killswitch-off.title }
    .aria-label = { brandbrowser-rail-route-killswitch-off.title }
brandbrowser-urlbar-unprotected = { $brand } — { $mode ->
        [direct_kept_data] { brandbrowser-rail-route-unprotected-direct.title }
       *[kill_switch_disabled] { brandbrowser-rail-route-killswitch-off.title }
    }

brandbrowser-neterror-title = Traffic Blocked by VPN Kill Switch — Real IP Protected
brandbrowser-neterror-profile = Profile: { $brand } · Network route: { $route }
brandbrowser-neterror-reason =
    { $code ->
        [handshaking] Waiting for the VPN handshake to finish.
        [wg_handshake_timeout] WireGuard did not receive a handshake in time.
        [wg_handshake_expired] The last WireGuard handshake has expired.
        [wg_peer_unreachable] The WireGuard peer has stopped responding.
        [ovpn_reconnecting] OpenVPN is reconnecting.
        [ovpn_privilege_missing] OpenVPN needs additional system permissions to connect.
        [split_tunnel_rejected] This configuration leaves some traffic outside the VPN. Import a full-tunnel configuration.
        [config_invalid] The VPN configuration is invalid. Check it in profile settings.
        [binary_missing] A program required to start the VPN is missing.
        [bridge_crashed] The local VPN bridge stopped unexpectedly.
        [catalog_unavailable] The browser could not verify this profile’s network policy.
       *[tunnel_unavailable] The protected network route is unavailable.
    }
brandbrowser-neterror-reconnect = Reconnect VPN
brandbrowser-neterror-settings = VPN & Profile Settings…
brandbrowser-neterror-retry = Retry
brandbrowser-neterror-auto-reload = Auto-reload when connected

brandbrowser-vpn-safeguards = VPN Leakage Safeguards
brandbrowser-vpn-enforced = Profile protections (locked)
brandbrowser-vpn-recommended = Recommended protections
brandbrowser-vpn-kill-switch = VPN Kill Switch (Fail-Closed)
brandbrowser-vpn-webrtc = WebRTC Hard Block
brandbrowser-vpn-private-network = Local/Private Network Block
brandbrowser-vpn-geolocation = Geolocation Disabled
brandbrowser-vpn-fpi = Strict First-Party Isolation
brandbrowser-vpn-beacon = Mock Beacon API
brandbrowser-vpn-fingerprinting = Resist Fingerprinting + UTC Timezone
brand-settings-vpn-safeguards = { brandbrowser-vpn-safeguards }
brand-settings-vpn-webrtc = { brandbrowser-vpn-webrtc }
brand-settings-vpn-private-network = { brandbrowser-vpn-private-network }
brand-settings-vpn-locked = These safeguards are locked by this profile’s network route.

brand-settings-geo-spoof = Spoof Geolocation
brand-settings-geo-spoof-description = Return custom coordinates to websites instead of your real location. Safe to use with VPN profiles.
brand-settings-geo-spoof-paste = Paste coordinates or map link
brand-settings-geo-spoof-paste-placeholder =
    .placeholder = e.g. 40.7128, -74.0060 or Google Maps / OSM URL
brand-settings-geo-spoof-latitude = Latitude
brand-settings-geo-spoof-longitude = Longitude
brand-settings-geo-spoof-accuracy = Accuracy (meters)
brand-settings-geo-spoof-apply = Apply Location
brand-settings-geo-spoof-clear = Clear
brand-settings-geo-spoof-missing = Enter or paste coordinates to enable spoofed location responses.
brand-settings-geo-spoof-invalid = Enter a valid latitude (-90 to 90), longitude (-180 to 180), and accuracy (1 to 100000 m).
# $latitude and $longitude (String) - Saved coordinates with their full precision.
brand-settings-geo-spoof-saved = Spoofing location at { $latitude }, { $longitude }.

brandbrowser-vpn-downgrade-title = Change VPN protection?
brandbrowser-vpn-downgrade-warning = Sites can link your real IP address to cookies, logins, and storage previously used with this VPN profile.
brandbrowser-vpn-downgrade-name = To accept this risk, type the profile name exactly: { $brand }
brandbrowser-vpn-keep-protection = Keep VPN Protection
brandbrowser-vpn-wipe-description = To switch to Direct with a clean profile, permanently erase its site data. This saves only the route change.
brandbrowser-vpn-wipe-switch = Wipe Profile Data & Switch to Direct
brandbrowser-vpn-expose-ip = Keep Data & Expose Real IP
brandbrowser-vpn-disable-switch = Disable Kill Switch
brandbrowser-vpn-wipe-error = Could not finish wiping profile data. The switch to Direct was canceled.

brand-settings-selected-brand = Selected Brand
brand-settings-profile-hardening = Profile Hardening
brandbrowser-preset-airgap = Airgap
brandbrowser-preset-airgap-description = Use the rules shipped with Stratacat. Remote lists, background service checks, and media plug-ins stay off.
brandbrowser-preset-vault = Vault
brandbrowser-preset-vault-description = Refresh signed certificate and blocking lists. Check sites against local Safe Browsing lists and keep optional services quiet.
brandbrowser-preset-daily = Daily
brandbrowser-preset-daily-description = Add site fixes, graphics acceleration, and extension updates for everyday browsing. Push and protected media stay off.
brandbrowser-preset-open = Open
brandbrowser-preset-open-description = Allow protected media, push notifications, network probes, and remote download checks. VPN safeguards still apply.
brand-settings-active-preset = Active
brand-settings-preset-error = Stratacat could not apply this privacy preset.
brandbrowser-onboarding-title = Choose your privacy preset
brandbrowser-onboarding-intro = Stratacat starts in Airgap. Choose which services this browser can use. You can change your choice in Privacy & Security.
brandbrowser-onboarding-preset = Privacy preset
brandbrowser-onboarding-dismiss = Keep Airgap
brandbrowser-onboarding-apply = Use selected preset
brand-settings-profile-referer = HTTP Referer policy for all Brands
brand-settings-brand-referer = HTTP Referer policy for this Brand
brand-settings-referer-inherit = Use the profile policy
brand-settings-referer-default = Use browser defaults
brand-settings-referer-strict-trim = Send only the origin across origins
brand-settings-referer-same-origin = Send only within the same origin
brand-settings-referer-strip = Omit the header
brand-settings-referer-spoof-target-origin = Use the destination origin
brand-settings-referer-custom-origin = Use a custom origin
brand-settings-referer-origin = Custom origin
brand-settings-save-origin = Apply origin
brand-settings-invalid-origin = Enter an HTTP or HTTPS origin with an optional port. Omit credentials, paths, queries, and fragments.
brand-settings-gecko-referer = Browser Referer settings
brand-settings-gecko-XOriginPolicy = Send cross-origin headers to
brand-settings-cross-any = Any host
brand-settings-cross-domain = Hosts on the same base domain
brand-settings-cross-host = The same host
brand-settings-gecko-XOriginTrimmingPolicy = Include in cross-origin headers
brand-settings-trim-full = Full address
brand-settings-trim-path = Origin and path
brand-settings-trim-origin = Origin only
brand-settings-gecko-spoofSource = Referer source address
brand-settings-source-original = Referring page
brand-settings-source-target = Destination page
brand-settings-endpoints = Remote service endpoints
brand-settings-airgap-muted = Airgap keeps these services muted. Saved addresses take effect when a preset enables their service.
brand-settings-endpoint-remoteSettingsServer = Remote Settings server
brand-settings-endpoint-remoteSettingsAttachments = Remote Settings attachment directory
brand-settings-endpoint-geoNetworkUrl = Network geolocation
brand-settings-endpoint-pushServerUrl = Push server (WSS)
brand-settings-endpoint-captivePortalUrl = Captive portal check
brand-settings-endpoint-connectivityIpv4Url = IPv4 connectivity check
brand-settings-endpoint-connectivityIpv6Url = IPv6 connectivity check
brand-settings-endpoint-dohUri = DNS over HTTPS
brand-settings-endpoint-addonUpdateUrl = Extension updates
brand-settings-endpoint-addonGetUrl = Extension metadata
brand-settings-save-endpoint = Save
brand-settings-reset-endpoint = Use default
brand-settings-endpoint-saved = Address saved
brand-settings-invalid-endpoint = Enter a valid service URL. Use HTTPS, WSS for push, or HTTP or HTTPS for network checks.

## Built-in Dark Mode

brandbrowser-darkmode-toggle-off =
    .aria-label = Dark Mode is off for this site — click to enable
    .title = Dark Mode: Off — click to darken this site (Alt+Shift+D)
brandbrowser-darkmode-toggle-on =
    .aria-label = Dark Mode is on for this site — click to turn off
    .title = Dark Mode: On — click to turn off for this site (Alt+Shift+D)
brandbrowser-darkmode-menu =
    .aria-label = Dark Mode controls for this site
    .title = Dark Mode controls
brandbrowser-darkmode-status-stealth = Stealth mode — this site sees Light.
brandbrowser-darkmode-status-native = Native mode tells this site you prefer Dark.
brandbrowser-darkmode-status-off = Fingerprinting protection tells this site you prefer Light.
brandbrowser-darkmode-enable-site = Enable Dark Mode for this site
brandbrowser-darkmode-mode = Mode
brandbrowser-darkmode-mode-dynamic = Dynamic
brandbrowser-darkmode-mode-filter = Filter
brandbrowser-darkmode-mode-native = Native
brandbrowser-darkmode-mode-off = Off
brandbrowser-darkmode-surface = Surface tone
brandbrowser-darkmode-surface-midnight = Midnight
brandbrowser-darkmode-surface-obsidian = Obsidian
brandbrowser-darkmode-surface-amoled = AMOLED
brandbrowser-darkmode-surface-slate = Slate
brandbrowser-darkmode-surface-warm = Warm
brandbrowser-darkmode-custom = Custom colors
brandbrowser-darkmode-background = Background
brandbrowser-darkmode-foreground = Text
brandbrowser-darkmode-brightness = Brightness
brandbrowser-darkmode-contrast = Contrast
brandbrowser-darkmode-sepia = Sepia
brandbrowser-darkmode-grayscale = Grayscale
brandbrowser-darkmode-image-brightness = Image Brightness
# $value is a ratio. For example, 1 represents 100%.
brandbrowser-darkmode-percent = { NUMBER($value, style: "percent") }
brandbrowser-darkmode-auto-skip = Auto-skip already-dark sites
brandbrowser-darkmode-reset-site = Reset site
brandbrowser-darkmode-settings = Settings…

brand-settings-darkmode-heading = Built-in Dark Mode
brand-settings-darkmode-description = Website appearance tells sites which color scheme you prefer. Built-in Dark Mode lets you choose how pages look and remember settings for individual sites.
brand-settings-darkmode-rfp-notice = Fingerprinting protection tells websites you prefer Light. Native mode tells a site you prefer Dark. Allow dynamic theme to share your Website appearance preference with sites in this Profile.
brand-settings-darkmode-stealth-under-rfp = Automatically darken websites privately when Website appearance is Dark
brand-settings-darkmode-allow-dynamic-theme = Allow dynamic theme
brand-settings-darkmode-profile-default = Global Default
# $brand is the user-assigned Brand name.
brand-settings-darkmode-brand-default = Default for { $brand }
brand-settings-darkmode-use-profile-default = Use Global Default
brand-settings-darkmode-remembered-sites = Remembered Sites
brand-settings-darkmode-search-sites =
    .aria-label = Search remembered sites
    .placeholder = Search sites
brand-settings-darkmode-clear-sites = Clear All
brand-settings-darkmode-no-sites = No matching remembered sites.
brand-settings-darkmode-column-site = Site
brand-settings-darkmode-column-mode = Mode
brand-settings-darkmode-column-actions = Actions
# $site is a hostname.
brand-settings-darkmode-site-mode =
    .aria-label = Dark Mode for { $site }
brand-settings-darkmode-delete-site = Reset site
brand-settings-darkmode-save-error = Dark Mode settings could not be updated. Try again.
