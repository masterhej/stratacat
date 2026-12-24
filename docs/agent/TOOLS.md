# Stratacat Agent RPC & MCP Tool Reference

> Generated from `schemas/v1/methods/*.json` (protocol `1.5`, Stratacat `1.6.2`). Do not edit manually.

## Domain: `activity`

### `bookmarks.list` (MCP: `bookmarks_list`)

- **Auth tier:** `session` | **Lane:** `observer` | **Session required:** `true`
- **Hints:** readOnly=`true`, destructive=`false`, idempotent=`true`
- **Description:** List bookmarks belonging strictly to the session's brand profile.

| Parameter | Type | Required | Default | Description |
| --- | --- | :---: | --- | --- |
| `query` | string | no |  | Optional case-insensitive substring filter across title and URL. |
| `limit` | integer | no | `50` | Maximum number of bookmarks to return (1 to 200). |
| `cursor` | integer | no | `0` | Offset cursor for paging bookmarks. |

### `bookmarks.add` (MCP: `bookmarks_add`)

- **Auth tier:** `session` | **Lane:** `mutation` | **Session required:** `true`
- **Hints:** readOnly=`false`, destructive=`false`, idempotent=`false`
- **Description:** Add a bookmark inside the session's brand bookmark folder.

| Parameter | Type | Required | Default | Description |
| --- | --- | :---: | --- | --- |
| `url` | string | yes |  | HTTP(S) URL to bookmark. |
| `title` | string | no |  | Optional bookmark title. |

### `bookmarks.remove` (MCP: `bookmarks_remove`)

- **Auth tier:** `session` | **Lane:** `mutation` | **Session required:** `true`
- **Hints:** readOnly=`false`, destructive=`true`, idempotent=`true`
- **Description:** Remove a bookmark by GUID after verifying it belongs strictly to the session's brand folder.

| Parameter | Type | Required | Default | Description |
| --- | --- | :---: | --- | --- |
| `id` | string | yes |  | Bookmark GUID from bookmarks_list. |

### `history.search` (MCP: `history_search`)

- **Auth tier:** `session` | **Lane:** `observer` | **Session required:** `true`
- **Hints:** readOnly=`true`, destructive=`false`, idempotent=`true`
- **Description:** Search sanitized browsing history scoped strictly to the session's brand profile.

| Parameter | Type | Required | Default | Description |
| --- | --- | :---: | --- | --- |
| `query` | string | no |  | Optional case-insensitive substring filter across title and URL. |
| `limit` | integer | no | `50` | Maximum number of history entries to return (1 to 200). |
| `cursor` | integer | no | `0` | Offset cursor for paging history results. |

## Domain: `audit`

### `audit.query` (RPC only)

- **Auth tier:** `management` | **Lane:** `observer` | **Session required:** `false`
- **Hints:** readOnly=`true`, destructive=`false`, idempotent=`true`
- **Description:** Query redacted per-action JSONL audit log records filtered by brand, client, method, session, or timestamp (management scope only).

| Parameter | Type | Required | Default | Description |
| --- | --- | :---: | --- | --- |
| `brand` | string | no |  | Optional brand UUID or display name filter. |
| `client` | string | no |  | Optional client_name or client_id filter. |
| `method` | string | no |  | Optional exact RPC method or internal event filter. |
| `session_id` | string | no |  | Optional session identifier filter. |
| `since` | string | no |  | Optional ISO-8601 timestamp or YYYY-MM-DD date lower bound. |
| `limit` | integer | no | `100` | Maximum number of audit records to return (1 to 1000). |
| `cursor` | integer | no | `0` | Optional pagination offset into matched audit records. |

## Domain: `brand`

### `brand.create` (RPC only)

- **Auth tier:** `management` | **Lane:** `control` | **Session required:** `false`
- **Hints:** readOnly=`false`, destructive=`false`, idempotent=`false`
- **Description:** Create a new brand profile headlessly with optional template, agent policy, network route, and locale settings (management scope only).

| Parameter | Type | Required | Default | Description |
| --- | --- | :---: | --- | --- |
| `name` | string | no |  | Unique brand profile display name (optional when supplied by template). |
| `template` | string | no |  | Optional template name loaded from ~/.config/stratacat/brand-templates/<name>.json. |
| `color` | string | no |  | Optional hex accent color or named studio tint. |
| `icon` | string | no |  | Optional profile monogram/symbol or icon key. |
| `agent` | object | no |  | Agent automation settings (enabled, navigate_allow, frame_allow, allow_known_embeds, allow_session_origins, allow_eval, allow_sensitive_reads, max_sessions_per_brand, default_ttl_s, permissions). |
| `network` | object | no |  | Network route configuration (type, route DSL 'vpn:<id>|direct', proxy, failClosed). |
| `locale` | object | no |  | Default locale, timezone, and geolocation override settings. |
| `privacy` | object | no |  | Per-brand privacy flags including persist_session_cookies and permissions. |

### `brand.update` (RPC only)

- **Auth tier:** `management` | **Lane:** `control` | **Session required:** `false`
- **Hints:** readOnly=`false`, destructive=`false`, idempotent=`true`
- **Description:** Update an existing brand profile's configuration, agent allowlists, or privacy settings (management scope only).

| Parameter | Type | Required | Default | Description |
| --- | --- | :---: | --- | --- |
| `brand` | string | yes |  | Brand UUID, slug, or display name. |
| `patch` | object | yes |  | Fields to merge into the brand configuration. |

### `brand.clone` (RPC only)

- **Auth tier:** `management` | **Lane:** `control` | **Session required:** `false`
- **Hints:** readOnly=`false`, destructive=`false`, idempotent=`false`
- **Description:** Clone an existing brand configuration (and optionally cookies) into a new brand (management scope only).

| Parameter | Type | Required | Default | Description |
| --- | --- | :---: | --- | --- |
| `from` | string | yes |  | Source brand UUID, slug, or name. |
| `name` | string | yes |  | New cloned brand display name. |
| `copy_cookies` | boolean | no | `false` | Copy container cookies into the new brand. |
| `provenance_ack` | object | no |  | Explicit cross-provenance consent acknowledgement when cloning cookies from a VPN-bound brand. |

### `brand.delete` (RPC only)

- **Auth tier:** `management` | **Lane:** `control` | **Session required:** `false`
- **Hints:** readOnly=`false`, destructive=`true`, idempotent=`false`
- **Description:** Delete a brand profile and terminate its active agent sessions (management scope only).

| Parameter | Type | Required | Default | Description |
| --- | --- | :---: | --- | --- |
| `brand` | string | yes |  | Brand UUID, slug, or display name. |
| `confirm` | string | yes |  | Exact brand name confirmation required to prevent accidental deletion. |

### `brand.export` (RPC only)

- **Auth tier:** `management` | **Lane:** `control` | **Session required:** `false`
- **Hints:** readOnly=`true`, destructive=`false`, idempotent=`true`
- **Description:** Export brand configuration (and optionally cookies/storage) to a 0600 JSON archive file (management scope only).

| Parameter | Type | Required | Default | Description |
| --- | --- | :---: | --- | --- |
| `brand` | string | yes |  | Brand UUID, slug, or display name. |
| `include` | array | no |  | Components to include in the export archive. |
| `origins` | array | no |  | Optional origin list for storage export. |
| `path` | string | yes |  | Destination file path (created mode 0600). |

### `brand.import` (RPC only)

- **Auth tier:** `management` | **Lane:** `control` | **Session required:** `false`
- **Hints:** readOnly=`false`, destructive=`false`, idempotent=`false`
- **Description:** Import a brand archive created by brand.export, enforcing VPN provenance consent checks (management scope only).

| Parameter | Type | Required | Default | Description |
| --- | --- | :---: | --- | --- |
| `path` | string | yes |  | Source archive file path. |
| `rename` | string | no |  | Optional replacement name for the imported brand. |
| `provenance_ack` | object | no |  | Explicit cross-provenance consent acknowledgement if importing cookies across VPN/direct boundaries. |

### `brand.policy.add_origin` (RPC only)

- **Auth tier:** `management` | **Lane:** `control` | **Session required:** `false`
- **Hints:** readOnly=`false`, destructive=`false`, idempotent=`true`
- **Description:** Add a navigate_allow or frame_allow origin pattern to a brand and propagate immediately to live sessions (management scope only).

| Parameter | Type | Required | Default | Description |
| --- | --- | :---: | --- | --- |
| `brand` | string | yes |  | Brand UUID, slug, or display name. |
| `pattern` | string | yes |  | Origin or wildcard pattern (e.g. 'https://*.example.com'). |
| `list` | string (`navigate_allow`, `frame_allow`) | no | `"navigate_allow"` | Allowlist to extend. |

### `brand.policy.remove_origin` (RPC only)

- **Auth tier:** `management` | **Lane:** `control` | **Session required:** `false`
- **Hints:** readOnly=`false`, destructive=`false`, idempotent=`true`
- **Description:** Remove an origin pattern from a brand allowlist and immediately re-evaluate live sessions (management scope only).

| Parameter | Type | Required | Default | Description |
| --- | --- | :---: | --- | --- |
| `brand` | string | yes |  | Brand UUID, slug, or display name. |
| `pattern` | string | yes |  | Origin or wildcard pattern to remove. |
| `list` | string (`navigate_allow`, `frame_allow`) | no | `"navigate_allow"` | Allowlist to modify. |

### `brand.cookies.export` (RPC only)

- **Auth tier:** `management` | **Lane:** `control` | **Session required:** `false`
- **Hints:** readOnly=`true`, destructive=`false`, idempotent=`true`
- **Description:** Export container cookies for a brand to a 0600 file in json or Netscape format; never echoes cookie values in RPC responses (management scope only).

| Parameter | Type | Required | Default | Description |
| --- | --- | :---: | --- | --- |
| `brand` | string | yes |  | Brand UUID, slug, or display name. |
| `format` | string (`json`, `netscape`) | no | `"json"` | Export file format. |
| `domains` | array | no |  | Optional domain filter globs (e.g. '*.example.com'). |
| `path` | string | yes |  | Destination file path (created mode 0600). |

### `brand.cookies.import` (RPC only)

- **Auth tier:** `management` | **Lane:** `control` | **Session required:** `false`
- **Hints:** readOnly=`false`, destructive=`false`, idempotent=`false`
- **Description:** Import cookies into a brand's userContextId from json, netscape, or chrome-json file while enforcing VPN provenance guards (management scope only).

| Parameter | Type | Required | Default | Description |
| --- | --- | :---: | --- | --- |
| `brand` | string | yes |  | Brand UUID, slug, or display name. |
| `format` | string (`json`, `netscape`, `chrome-json`) | no | `"json"` | Input file format. |
| `path` | string | yes |  | Source cookie file path. |
| `overwrite` | boolean | no | `false` | Overwrite existing matching cookies. |
| `persist_session_cookies` | boolean | no | `false` | Convert imported session-only cookies to persistent cookies. |
| `provenance_ack` | object | no |  | Explicit cross-provenance consent acknowledgement if target brand has VPN provenance. |

### `brand.storage.export` (RPC only)

- **Auth tier:** `management` | **Lane:** `control` | **Session required:** `false`
- **Hints:** readOnly=`true`, destructive=`false`, idempotent=`true`
- **Description:** Export per-origin localStorage and/or indexedDB data for a brand to a 0600 file (management scope only).

| Parameter | Type | Required | Default | Description |
| --- | --- | :---: | --- | --- |
| `brand` | string | yes |  | Brand UUID, slug, or display name. |
| `origins` | array | yes |  | List of HTTP(S) origins to export. |
| `kinds` | array | no | `["localStorage"]` | Storage backends to export. |
| `path` | string | yes |  | Destination file path (created mode 0600). |

### `brand.storage.import` (RPC only)

- **Auth tier:** `management` | **Lane:** `control` | **Session required:** `false`
- **Hints:** readOnly=`false`, destructive=`false`, idempotent=`false`
- **Description:** Import per-origin localStorage and/or indexedDB data into a brand from a file (management scope only).

| Parameter | Type | Required | Default | Description |
| --- | --- | :---: | --- | --- |
| `brand` | string | yes |  | Brand UUID, slug, or display name. |
| `path` | string | yes |  | Source storage JSON file path. |
| `kinds` | array | no |  | Optional subset of storage backends to import. |
| `overwrite` | boolean | no | `false` | Overwrite existing storage keys or databases. |
| `provenance_ack` | object | no |  | Explicit cross-provenance consent acknowledgement when required. |

### `catalog.backup` (RPC only)

- **Auth tier:** `management` | **Lane:** `control` | **Session required:** `false`
- **Hints:** readOnly=`false`, destructive=`false`, idempotent=`true`
- **Description:** Write an atomic backup copy of the brands.sqlite catalog (management scope only).

| Parameter | Type | Required | Default | Description |
| --- | --- | :---: | --- | --- |
| `path` | string | no |  | Optional target backup path (defaults to daily rotated backup in profile). |

### `catalog.restore` (RPC only)

- **Auth tier:** `management` | **Lane:** `control` | **Session required:** `false`
- **Hints:** readOnly=`false`, destructive=`true`, idempotent=`false`
- **Description:** Restore the brands.sqlite catalog from a verified backup file after creating a safety pre-restore backup (management scope only).

| Parameter | Type | Required | Default | Description |
| --- | --- | :---: | --- | --- |
| `path` | string | yes |  | Source catalog backup file path. |

### `brand.import_chrome` (RPC only)

- **Auth tier:** `management` | **Lane:** `control` | **Session required:** `false`
- **Hints:** readOnly=`false`, destructive=`false`, idempotent=`false`
- **Description:** Non-destructively import cookies, storage, bookmarks, history, and logins from a local Chrome or Chromium profile into a Stratacat brand (management scope only).

| Parameter | Type | Required | Default | Description |
| --- | --- | :---: | --- | --- |
| `source_path` | string | yes |  | Absolute path to a Chrome/Chromium user data directory or specific profile directory. |
| `brand_name` | string | yes |  | Target Stratacat brand name (reuses an existing brand or creates a new one). |
| `profile_subdir` | string | no | `"Default"` | Profile subdirectory name when source_path points to a Chrome user data root. |
| `include_domains` | array | no |  | Optional domain globs to include during import. |
| `exclude_domains` | array | no |  | Optional domain globs to exclude during import. |
| `skip_trackers` | boolean | no | `false` | Skip known advertising and tracking domains during import. |
| `overwrite` | boolean | no | `false` | Overwrite existing matching cookies and storage entries. |
| `enable_agent` | boolean | no | `true` | Enable AI agent automation on the target brand. |
| `persist_session_cookies` | boolean | no | `true` | Persist session-only cookies across restarts on the target brand. |
| `navigate_allow` | array | no | `["*"]` | Initial navigate_allow origin patterns when creating a new brand. |
| `import_bookmarks` | boolean | no | `true` | Import Chrome bookmarks into the target brand bookmark folder. |
| `import_history` | boolean | no | `true` | Import recent Chrome browsing history (up to 2000 visits). |
| `import_logins` | boolean | no | `true` | Import decrypted Chrome logins into the brand password scope when the vault is unlocked. |
| `import_storage` | boolean | no | `true` | Import Chrome localStorage and IndexedDB data. |
| `dry_run` | boolean | no | `false` | Inspect and summarize importable items without creating brands or writing profile state. |
| `provenance_ack` | object | no |  | Explicit cross-provenance consent acknowledgement when importing cookies or storage into a VPN-routed brand. |

### `client.token.create` (RPC only)

- **Auth tier:** `management` | **Lane:** `control` | **Session required:** `false`
- **Hints:** readOnly=`false`, destructive=`false`, idempotent=`false`
- **Description:** Create or rotate a per-bot client ACL token file under profile agent.tokens/ and reload server ACLs (management scope only).

| Parameter | Type | Required | Default | Description |
| --- | --- | :---: | --- | --- |
| `client` | string | yes |  | Client identifier matching /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/. |
| `brands` | array | yes |  | Non-empty list of permitted brand UUIDs, slugs, names, or '*'. |
| `scopes` | array | no | `["session"]` | Authorized scopes for this client token. |

### `client.token.list` (RPC only)

- **Auth tier:** `management` | **Lane:** `control` | **Session required:** `false`
- **Hints:** readOnly=`true`, destructive=`false`, idempotent=`true`
- **Description:** List configured per-bot client ACL token metadata without returning raw token secrets (management scope only).

### `client.token.revoke` (RPC only)

- **Auth tier:** `management` | **Lane:** `control` | **Session required:** `false`
- **Hints:** readOnly=`false`, destructive=`true`, idempotent=`false`
- **Description:** Revoke a per-bot client ACL token file and immediately reload server ACLs (management scope only).

| Parameter | Type | Required | Default | Description |
| --- | --- | :---: | --- | --- |
| `client` | string | yes |  | Client identifier to revoke. |

## Domain: `credentials`

### `credential.status` (MCP: `credential_status`)

- **Auth tier:** `session` | **Lane:** `observer` | **Session required:** `true`
- **Hints:** readOnly=`true`, destructive=`false`, idempotent=`true`
- **Description:** Report whether profile password access is enabled on the session brand and whether Firefox Primary Password is unset, unlocked, or locked.

### `credential.list` (MCP: `credential_list`)

- **Auth tier:** `session` | **Lane:** `observer` | **Session required:** `true`
- **Hints:** readOnly=`true`, destructive=`false`, idempotent=`true`
- **Description:** List opaque per-session handles and usernames for brand-scoped Firefox Password Manager logins matching the active tab origin (never returns passwords or raw GUIDs).

| Parameter | Type | Required | Default | Description |
| --- | --- | :---: | --- | --- |
| `tab_id` | string | yes |  | Target tab identifier whose verified parent origin scopes the lookup. |

### `credential.fill` (MCP: `credential_fill`)

- **Auth tier:** `session` | **Lane:** `mutation` | **Session required:** `true`
- **Hints:** readOnly=`false`, destructive=`false`, idempotent=`false`
- **Description:** Blindly fill a brand-scoped Firefox Password Manager credential into a verified password input inside a protected auth phase (plaintext never leaves Gecko).

| Parameter | Type | Required | Default | Description |
| --- | --- | :---: | --- | --- |
| `tab_id` | string | yes |  | Target tab identifier. |
| `cred` | string | no |  | Opaque credential handle from credential_list (optional when exactly one login matches the tab origin). |
| `username_ref` | string | no |  | Optional username input element ref to fill alongside the password. |
| `password_ref` | string | yes |  | Target password input element ref. |
| `submit` | boolean | no | `false` | Press Enter after filling to submit the login form. |
| `after` | string (`none`, `changes`, `observe`) | no | `"none"` | Optionally attach a compact post-fill change summary or page observation. |
| `after_max_bytes` | integer | no | `2048` | Maximum UTF-8 byte budget for attached post-fill observation data (256 to 16384). |

### `credential.generate_password` (MCP: `credential_generate_password`)

- **Auth tier:** `session` | **Lane:** `mutation` | **Session required:** `true`
- **Hints:** readOnly=`false`, destructive=`false`, idempotent=`false`
- **Description:** Generate a strong password inside Firefox, save it durably in the brand's partitioned Firefox Password Manager before filling, and fill password and optional confirm inputs blindly.

| Parameter | Type | Required | Default | Description |
| --- | --- | :---: | --- | --- |
| `tab_id` | string | yes |  | Target tab identifier. |
| `password_ref` | string | yes |  | Target password input element ref. |
| `confirm_ref` | string | no |  | Optional confirm-password input ref. |
| `username_ref` | string | no |  | Optional username input ref whose current value is saved alongside the generated password. |
| `username` | string | no |  | Optional explicit username/email to associate with the saved brand login. |
| `request_id` | string | yes |  | Idempotency key so retries reuse the same newly generated password for this signup flow. |
| `length` | integer | no | `20` | Generated password length (12 to 64). |
| `submit` | boolean | no | `false` | Press Enter after filling to submit the signup form. |
| `after` | string (`none`, `changes`, `observe`) | no | `"none"` | Optionally attach a compact post-fill change summary or page observation. |
| `after_max_bytes` | integer | no | `2048` | Maximum UTF-8 byte budget for attached post-fill observation data (256 to 16384). |

## Domain: `dialog`

### `dialog.handle` (MCP: `handle_dialog`)

- **Auth tier:** `session` | **Lane:** `control` | **Session required:** `true`
- **Hints:** readOnly=`false`, destructive=`false`, idempotent=`false`
- **Description:** Accept or dismiss a pending alert, confirm, prompt, or beforeunload modal dialog on the lock-free control lane.

| Parameter | Type | Required | Default | Description |
| --- | --- | :---: | --- | --- |
| `tab_id` | string | yes |  | Target tab identifier. |
| `dialog_id` | string | no |  | Optional dialog identifier from dialog_opened or session_status (defaults to the active dialog on tab_id). |
| `accept` | boolean | yes | `true` | Accept (true) or dismiss/cancel (false) the dialog. |
| `prompt_text` | string | no | `""` | Response string when accepting a window.prompt dialog. |

## Domain: `file`

### `file.stage` (MCP: `stage_file`)

- **Auth tier:** `session` | **Lane:** `mutation` | **Session required:** `true`
- **Hints:** readOnly=`false`, destructive=`false`, idempotent=`false`
- **Description:** Stage a regular file from the brand's upload_root using confined openat2/O_NOFOLLOW_ANY validation.

| Parameter | Type | Required | Default | Description |
| --- | --- | :---: | --- | --- |
| `path` | string | yes |  | Path relative to the brand upload_root, or an absolute path inside it. |

### `file.upload` (MCP: `upload_file`)

- **Auth tier:** `session` | **Lane:** `mutation` | **Session required:** `true`
- **Hints:** readOnly=`false`, destructive=`false`, idempotent=`false`
- **Description:** Attach staged or upload_root-confined files to a <input type=file> ref, resolve a linked visible trigger or dropzone to its hidden file input when possible, or dispatch a synthetic DataTransfer drop event onto a dropzone ref.

| Parameter | Type | Required | Default | Description |
| --- | --- | :---: | --- | --- |
| `tab_id` | string | yes |  | Target tab identifier. |
| `ref` | string | yes |  | Target file input or dropzone ref. |
| `path` | string | no |  | Single file path inside upload_root. |
| `paths` | array | no |  | Multiple file paths inside upload_root. |
| `asset_ids` | array | no |  | Pre-staged asset IDs from file.stage. |
| `drop` | boolean | no | `false` | Synthesize a DataTransfer drag-and-drop sequence on non-input dropzones. |
| `settle` | string (`auto`, `none`) | no | `"auto"` | Post-upload settling mode: observe brief page effects automatically or return immediately. |
| `settle_ms` | integer | no |  | Maximum post-upload settling time in milliseconds (0 to 5000). |
| `after` | string (`none`, `changes`, `observe`) | no | `"none"` | Optionally attach a compact post-upload change summary or page observation. |
| `after_max_bytes` | integer | no | `2048` | Maximum UTF-8 byte budget for attached post-upload observation data (256 to 16384). |

### `downloads.list` (MCP: `downloads_list`)

- **Auth tier:** `session` | **Lane:** `observer` | **Session required:** `true`
- **Hints:** readOnly=`true`, destructive=`false`, idempotent=`true`
- **Description:** List agent downloads saved to the brand download_root/<session_id>/ with byte size, MIME type, state, and SHA-256 hash.

| Parameter | Type | Required | Default | Description |
| --- | --- | :---: | --- | --- |
| `since_gen` | integer | no | `0` | Return downloads updated after this generation counter. |

### `downloads.read` (MCP: `downloads_read`)

- **Auth tier:** `session` | **Lane:** `observer` | **Session required:** `true`
- **Hints:** readOnly=`true`, destructive=`false`, idempotent=`true`
- **Description:** Read a downloaded text, CSV, or JSON file from the session's brand download directory up to max_bytes, with cursor paging.

| Parameter | Type | Required | Default | Description |
| --- | --- | :---: | --- | --- |
| `id` | string | yes |  | Download identifier from downloads_list. |
| `max_bytes` | integer | no | `65536` | Maximum bytes to read (capped at 524288). |
| `cursor` | integer | no | `0` | Byte offset cursor for paging truncated downloads. |

### `downloads.history` (MCP: `downloads_history`)

- **Auth tier:** `session` | **Lane:** `observer` | **Session required:** `true`
- **Hints:** readOnly=`true`, destructive=`false`, idempotent=`true`
- **Description:** List recent brand-scoped download metadata from the brand activity store (read-only metadata; use downloads_read for confined session download bytes).

| Parameter | Type | Required | Default | Description |
| --- | --- | :---: | --- | --- |
| `limit` | integer | no | `50` | Maximum number of download records to return (1 to 200). |
| `cursor` | integer | no | `0` | Offset cursor for paging download history. |

## Domain: `handoff`

### `handoff.request` (MCP: `request_human_handoff`)

- **Auth tier:** `session` | **Lane:** `mutation` | **Session required:** `true`
- **Hints:** readOnly=`false`, destructive=`false`, idempotent=`false`
- **Description:** Request human operator intervention on a tab (captcha, 2FA, passkey, login, payment, review), surfacing the tab and emitting desktop/webhook notifications.

| Parameter | Type | Required | Default | Description |
| --- | --- | :---: | --- | --- |
| `tab_id` | string | yes |  | Target tab identifier. |
| `reason` | string (`captcha`, `2fa_sms`, `2fa_app`, `passkey`, `login`, `payment`, `primary_password`, `review`, `other`) | yes | `"other"` | Intervention reason category. |
| `message` | string | no |  | Optional concise instructions displayed to the human operator. |
| `notify` | array | no |  | Notification channels to fire when requesting handoff. |
| `wait` | boolean | no | `false` | Legacy blocking wait flag; prefer non-blocking request_handoff followed by handoff_wait. |
| `timeout_s` | integer | no | `300` | Handoff timeout in seconds. |
| `timeout_ms` | integer | no |  | Legacy timeout in milliseconds. |

### `handoff.status` (MCP: `handoff_status`)

- **Auth tier:** `session` | **Lane:** `control` | **Session required:** `true`
- **Hints:** readOnly=`true`, destructive=`false`, idempotent=`true`
- **Description:** Inspect the current state of a human handoff request.

| Parameter | Type | Required | Default | Description |
| --- | --- | :---: | --- | --- |
| `handoff_id` | string | yes |  | Handoff identifier returned by request_handoff. |

### `handoff.wait` (MCP: `handoff_wait`)

- **Auth tier:** `session` | **Lane:** `observer` | **Session required:** `true`
- **Hints:** readOnly=`true`, destructive=`false`, idempotent=`true`
- **Description:** Long-poll until the human clicks Return to bot, cancels, or the handoff times out.

| Parameter | Type | Required | Default | Description |
| --- | --- | :---: | --- | --- |
| `handoff_id` | string | yes |  | Handoff identifier returned by request_handoff. |
| `timeout_s` | integer | no | `300` | Maximum seconds to wait for human hand-back. |
| `include_observation` | boolean | no | `true` | Attach a fresh page.observe style observation when the human returns control. |

### `handoff.complete` (MCP: `handoff_complete`)

- **Auth tier:** `management` | **Lane:** `control` | **Session required:** `false`
- **Hints:** readOnly=`false`, destructive=`false`, idempotent=`true`
- **Description:** Return or cancel a pending human handoff programmatically (management scope only).

| Parameter | Type | Required | Default | Description |
| --- | --- | :---: | --- | --- |
| `handoff_id` | string | yes |  | Handoff identifier to resolve. |
| `outcome` | string (`returned`, `cancelled`) | no | `"returned"` | Final resolution state for the handoff. |

## Domain: `input`

### `input.click` (MCP: `click`)

- **Auth tier:** `session` | **Lane:** `mutation` | **Session required:** `true`
- **Hints:** readOnly=`false`, destructive=`false`, idempotent=`false`
- **Description:** Click an element by ref or viewport coordinates without stealing OS focus; returns dialog_opened immediately if the click opens a modal dialog.

| Parameter | Type | Required | Default | Description |
| --- | --- | :---: | --- | --- |
| `tab_id` | string | yes |  | Target tab identifier. |
| `ref` | string | no |  | Target element ref from snapshot or find. |
| `x` | number | no |  | Viewport X coordinate in CSS pixels (alternative to ref). |
| `y` | number | no |  | Viewport Y coordinate in CSS pixels (alternative to ref). |
| `button` | string (`left`, `middle`, `right`, `back`, `forward`) | no | `"left"` | Mouse button to click. |
| `click_count` | integer | no | `1` | Number of consecutive clicks (e.g. 2 for double-click). |
| `modifiers` | array | no |  | Keyboard modifier keys held during click. |
| `settle` | string (`auto`, `none`) | no | `"auto"` | Post-action settling mode: observe brief page effects automatically or return immediately. |
| `settle_ms` | integer | no |  | Maximum post-action settling time in milliseconds (0 to 5000). |
| `after` | string (`none`, `changes`, `observe`) | no | `"none"` | Optionally attach a compact post-action change summary or page observation. |
| `after_max_bytes` | integer | no | `2048` | Maximum UTF-8 byte budget for attached post-action observation data (256 to 16384). |

### `input.hover` (MCP: `hover`)

- **Auth tier:** `session` | **Lane:** `mutation` | **Session required:** `true`
- **Hints:** readOnly=`false`, destructive=`false`, idempotent=`true`
- **Description:** Move the tab's virtual pointer over a ref or viewport coordinates.

| Parameter | Type | Required | Default | Description |
| --- | --- | :---: | --- | --- |
| `tab_id` | string | yes |  | Target tab identifier. |
| `ref` | string | no |  | Target element ref. |
| `x` | number | no |  | Viewport X coordinate in CSS pixels. |
| `y` | number | no |  | Viewport Y coordinate in CSS pixels. |
| `steps` | integer | no | `1` | Optional intermediate pointer move steps. |
| `modifiers` | array | no |  | Keyboard modifier keys held during hover. |
| `after` | string (`none`, `changes`, `observe`) | no | `"none"` | Optionally attach a compact post-action change summary or page observation. |
| `after_max_bytes` | integer | no | `2048` | Maximum UTF-8 byte budget for attached post-action observation data (256 to 16384). |

### `input.drag` (MCP: `drag`)

- **Auth tier:** `session` | **Lane:** `mutation` | **Session required:** `true`
- **Hints:** readOnly=`false`, destructive=`false`, idempotent=`false`
- **Description:** Drag from a source ref or coordinates to a destination ref or coordinates.

| Parameter | Type | Required | Default | Description |
| --- | --- | :---: | --- | --- |
| `tab_id` | string | yes |  | Target tab identifier. |
| `from_ref` | string | no |  | Source element ref. |
| `to_ref` | string | no |  | Destination element ref. |
| `from_x` | number | no |  | Source viewport X coordinate. |
| `from_y` | number | no |  | Source viewport Y coordinate. |
| `to_x` | number | no |  | Destination viewport X coordinate. |
| `to_y` | number | no |  | Destination viewport Y coordinate. |
| `steps` | integer | no | `8` | Intermediate pointer move steps. |
| `button` | string (`left`, `middle`, `right`, `back`, `forward`) | no | `"left"` | Mouse button held during drag. |
| `modifiers` | array | no |  | Keyboard modifier keys held during drag. |
| `after` | string (`none`, `changes`, `observe`) | no | `"none"` | Optionally attach a compact post-action change summary or page observation. |
| `after_max_bytes` | integer | no | `2048` | Maximum UTF-8 byte budget for attached post-action observation data (256 to 16384). |

### `input.scroll` (MCP: `scroll`)

- **Auth tier:** `session` | **Lane:** `mutation` | **Session required:** `true`
- **Hints:** readOnly=`false`, destructive=`false`, idempotent=`false`
- **Description:** Scroll the viewport or an element ref by pixel deltas.

| Parameter | Type | Required | Default | Description |
| --- | --- | :---: | --- | --- |
| `tab_id` | string | yes |  | Target tab identifier. |
| `ref` | string | no |  | Optional scrollable container ref. |
| `x` | number | no |  | Optional viewport X coordinate for wheel scroll. |
| `y` | number | no |  | Optional viewport Y coordinate for wheel scroll. |
| `delta_x` | number | no | `0` | Horizontal scroll delta in pixels. |
| `delta_y` | number | no | `400` | Vertical scroll delta in pixels. |
| `modifiers` | array | no |  | Keyboard modifier keys held during scroll. |
| `after` | string (`none`, `changes`, `observe`) | no | `"none"` | Optionally attach a compact post-action change summary or page observation. |
| `after_max_bytes` | integer | no | `2048` | Maximum UTF-8 byte budget for attached post-action observation data (256 to 16384). |

### `input.fill` (MCP: `fill`)

- **Auth tier:** `session` | **Lane:** `mutation` | **Session required:** `true`
- **Hints:** readOnly=`false`, destructive=`false`, idempotent=`false`
- **Description:** Fill a text, textarea, contenteditable, date, time, color, or range input; supports per-keystroke typing mode.

| Parameter | Type | Required | Default | Description |
| --- | --- | :---: | --- | --- |
| `tab_id` | string | yes |  | Target tab identifier. |
| `ref` | string | yes |  | Target input element ref. |
| `text` | string | yes |  | Value to set or type into the input. |
| `clear` | boolean | no | `true` | Clear existing content before entering text. |
| `mode` | string (`auto`, `composition`, `type`, `setter`) | no | `"auto"` | Input dispatch strategy: 'type' emits per-key keydown/keyup events; 'setter' handles date/time/color/range. |
| `delay_ms` | integer | no | `0` | Delay between keystrokes in milliseconds when mode='type'. |
| `press_sequentially` | boolean | no | `false` | Alias enabling per-keystroke typing events. |
| `after` | string (`none`, `changes`, `observe`) | no | `"none"` | Optionally attach a compact post-action change summary or page observation. |
| `after_max_bytes` | integer | no | `2048` | Maximum UTF-8 byte budget for attached post-action observation data (256 to 16384). |

### `input.insert_text` (MCP: `insert_text`)

- **Auth tier:** `session` | **Lane:** `mutation` | **Session required:** `true`
- **Hints:** readOnly=`false`, destructive=`false`, idempotent=`false`
- **Description:** Insert text into the focused element or a specified ref without clearing existing content.

| Parameter | Type | Required | Default | Description |
| --- | --- | :---: | --- | --- |
| `tab_id` | string | yes |  | Target tab identifier. |
| `ref` | string | no |  | Optional target element ref. |
| `text` | string | yes |  | Text to insert. |
| `after` | string (`none`, `changes`, `observe`) | no | `"none"` | Optionally attach a compact post-action change summary or page observation. |
| `after_max_bytes` | integer | no | `2048` | Maximum UTF-8 byte budget for attached post-action observation data (256 to 16384). |

### `input.press_key` (MCP: `press_key`)

- **Auth tier:** `session` | **Lane:** `mutation` | **Session required:** `true`
- **Hints:** readOnly=`false`, destructive=`false`, idempotent=`false`
- **Description:** Press a keyboard key or shortcut combo (e.g. Enter, Tab, Escape, Control+A, Shift+Tab).

| Parameter | Type | Required | Default | Description |
| --- | --- | :---: | --- | --- |
| `tab_id` | string | yes |  | Target tab identifier. |
| `ref` | string | no |  | Optional element ref to focus before pressing. |
| `key` | string | yes |  | Key name or combo string (e.g. 'Enter', 'ArrowDown', 'Control+A'). |
| `modifiers` | array | no |  | Optional modifier keys held during press. |
| `settle` | string (`auto`, `none`) | no | `"auto"` | Post-action settling mode: observe brief page effects automatically or return immediately. |
| `settle_ms` | integer | no |  | Maximum post-action settling time in milliseconds (0 to 5000). |
| `after` | string (`none`, `changes`, `observe`) | no | `"none"` | Optionally attach a compact post-action change summary or page observation. |
| `after_max_bytes` | integer | no | `2048` | Maximum UTF-8 byte budget for attached post-action observation data (256 to 16384). |

### `input.select_option` (MCP: `select_option`)

- **Auth tier:** `session` | **Lane:** `mutation` | **Session required:** `true`
- **Hints:** readOnly=`false`, destructive=`false`, idempotent=`false`
- **Description:** Select one or more options in a <select> element by value, label, or index.

| Parameter | Type | Required | Default | Description |
| --- | --- | :---: | --- | --- |
| `tab_id` | string | yes |  | Target tab identifier. |
| `ref` | string | yes |  | Target <select> element ref. |
| `value` | string | no |  | Option value attribute to select. |
| `label` | string | no |  | Option visible label text to select. |
| `index` | integer | no |  | Zero-based option index to select. |
| `values` | array | no |  | Multiple option values for multi-select elements. |
| `settle` | string (`auto`, `none`) | no | `"auto"` | Post-action settling mode: observe brief page effects automatically or return immediately. |
| `settle_ms` | integer | no |  | Maximum post-action settling time in milliseconds (0 to 5000). |
| `after` | string (`none`, `changes`, `observe`) | no | `"none"` | Optionally attach a compact post-action change summary or page observation. |
| `after_max_bytes` | integer | no | `2048` | Maximum UTF-8 byte budget for attached post-action observation data (256 to 16384). |

### `input.batch` (MCP: `batch_actions`)

- **Auth tier:** `session` | **Lane:** `mutation` | **Session required:** `true`
- **Hints:** readOnly=`false`, destructive=`false`, idempotent=`false`
- **Description:** Prefer batch_actions for multi-step input and wait_for sequences on a tab in a single RPC round-trip.

| Parameter | Type | Required | Default | Description |
| --- | --- | :---: | --- | --- |
| `tab_id` | string | yes |  | Target tab identifier. |
| `steps` | array | yes |  | Ordered list of 1 to 64 { action, ...params } steps. |
| `continue_on_error` | boolean | no | `false` | Continue remaining steps if one step fails. |
| `snapshot_after` | boolean | no | `false` | Capture a snapshot after completing the batch. |
| `interactive_only` | boolean | no | `true` | Filter post-batch snapshot to interactive controls. |
| `settle` | string (`auto`, `none`) | no | `"auto"` | Post-batch settling mode: observe brief page effects automatically or return immediately. |
| `settle_ms` | integer | no |  | Maximum post-batch settling time in milliseconds (0 to 5000). |
| `after` | string (`none`, `changes`, `observe`) | no | `"none"` | Optionally attach a compact post-batch change summary or page observation. |
| `after_max_bytes` | integer | no | `2048` | Maximum UTF-8 byte budget for attached post-batch observation data (256 to 16384). |
| `until` | object | no |  | Optional bounded postcondition evaluated after the final step completes. |
| `verbose` | boolean | no | `false` | Include full per-step result payloads even when every step succeeds. |
| `timeout_ms` | integer | no | `60000` | Overall batch deadline in milliseconds (max 120000). |

### `input.batch_continue` (RPC only)

- **Auth tier:** `session` | **Lane:** `mutation` | **Session required:** `true`
- **Hints:** readOnly=`false`, destructive=`false`, idempotent=`false`
- **Description:** Internal continuation for resumable external fill_secret steps inside input.batch.

| Parameter | Type | Required | Default | Description |
| --- | --- | :---: | --- | --- |
| `tab_id` | string | yes |  | Target tab identifier. |
| `batch_id` | string | yes |  | Pending batch identifier. |
| `step_index` | integer | no |  | Zero-based step index being continued. |
| `slot` | string | no |  | Batch-local secret slot identifier. |
| `target_nonce` | string | no |  | Single-use target binding nonce from the batch continuation. |
| `expected_origin` | string | no |  | Verified origin asserted by the Go broker before secret resolution. |
| `cancel` | boolean | no | `false` | Abort and clear the pending batch continuation. |

### `input.inspect_secret_target` (RPC only)

- **Auth tier:** `session` | **Lane:** `mutation` | **Session required:** `true`
- **Hints:** readOnly=`true`, destructive=`false`, idempotent=`false`
- **Description:** Internal phase-1 check for fill_secret: returns target origin, input sensitivity, and a one-shot 128-bit target_nonce bound to (tab_id, ref, innerWindowId, origin).

| Parameter | Type | Required | Default | Description |
| --- | --- | :---: | --- | --- |
| `tab_id` | string | yes |  | Target tab identifier. |
| `ref` | string | yes |  | Target input ref. |

### `input.fill_secret` (MCP: `fill_secret`)

- **Auth tier:** `session` | **Lane:** `mutation` | **Session required:** `true`
- **Hints:** readOnly=`false`, destructive=`false`, idempotent=`false`
- **Description:** Fill password/credential inputs from a secret alias, local source, or generated password vault (source='generate') without exposing secrets to the model or logs.

| Parameter | Type | Required | Default | Description |
| --- | --- | :---: | --- | --- |
| `tab_id` | string | yes |  | Target tab identifier. |
| `ref` | string | no |  | Target input ref (or use refs for multiple matching fields). |
| `refs` | array | no |  | Multiple target input refs to fill with the same credential in one call (e.g. Password and Confirm password). |
| `secret_ref` | string | no |  | Operator-configured secret alias from ~/.config/stratacat/secrets.json (e.g. 'acme/yelp'). |
| `secret` | object | no |  | Inline local secret source descriptor. Use source='generate' with a name to generate and store a new password in the local mode-0600 vault with zero env setup. |
| `field` | string (`password`, `username`, `totp`) | no | `"password"` | Secret field to resolve and fill. |
| `submit` | boolean | no | `false` | Press Enter after filling the secret. |

### `input.fill_http_auth` (MCP: `fill_http_auth`)

- **Auth tier:** `session` | **Lane:** `control` | **Session required:** `true`
- **Hints:** readOnly=`false`, destructive=`false`, idempotent=`false`
- **Description:** Resolve a pending HTTP Basic/Digest auth challenge on an agent tab using a configured secret alias or local secret source without exposing credentials in logs.

| Parameter | Type | Required | Default | Description |
| --- | --- | :---: | --- | --- |
| `tab_id` | string | yes |  | Target tab identifier. |
| `secret_ref` | string | no |  | Operator-configured secret alias providing username and password. |
| `secret` | object | no |  | Optional inline secret source descriptor providing username and password. |
| `cancel` | boolean | no | `false` | Cancel the HTTP auth prompt instead of submitting credentials. |

## Domain: `network`

### `network.log` (MCP: `network_log`)

- **Auth tier:** `session` | **Lane:** `observer` | **Session required:** `true`
- **Hints:** readOnly=`true`, destructive=`false`, idempotent=`true`
- **Description:** Inspect recent HTTP/XHR/fetch/document requests from the tab's 500-entry ring buffer with Authorization and Cookie headers redacted.

| Parameter | Type | Required | Default | Description |
| --- | --- | :---: | --- | --- |
| `tab_id` | string | yes |  | Target tab identifier. |
| `since_gen` | integer | no | `0` | Return entries recorded after this generation counter. |
| `filter` | object | no |  | Optional filter predicates. |
| `include_bodies` | boolean | no | `false` | Include captured response bodies if network_capture matched the entry. |
| `max_entries` | integer | no | `50` | Maximum entries to return. |

### `network.capture` (MCP: `network_capture`)

- **Auth tier:** `session` | **Lane:** `control` | **Session required:** `true`
- **Hints:** readOnly=`false`, destructive=`false`, idempotent=`true`
- **Description:** Enable or clear opt-in response body capture for requests matching url_glob on a tab (capped at 2 MiB per tab).

| Parameter | Type | Required | Default | Description |
| --- | --- | :---: | --- | --- |
| `tab_id` | string | yes |  | Target tab identifier. |
| `url_glob` | string | no |  | Glob pattern of URLs whose response bodies should be buffered. |
| `max_body_bytes` | integer | no | `65536` | Maximum bytes buffered per matching response. |
| `enabled` | boolean | no | `true` | Convenience toggle (when false, behaves like clear=true). |
| `clear` | boolean | no | `false` | Clear active body capture rules and buffered bodies on this tab. |

### `network.body` (MCP: `network_body`)

- **Auth tier:** `session` | **Lane:** `observer` | **Session required:** `true`
- **Hints:** readOnly=`true`, destructive=`false`, idempotent=`true`
- **Description:** Read a captured response body by network entry ID with cursor paging.

| Parameter | Type | Required | Default | Description |
| --- | --- | :---: | --- | --- |
| `tab_id` | string | yes |  | Target tab identifier. |
| `id` | string | yes |  | Network entry ID from network_log. |
| `max_bytes` | integer | no | `20000` | Maximum bytes to return. |
| `cursor` | integer | no | `0` | Byte offset cursor for paging truncated response bodies. |

### `console.log` (MCP: `console_log`)

- **Auth tier:** `session` | **Lane:** `observer` | **Session required:** `true`
- **Hints:** readOnly=`true`, destructive=`false`, idempotent=`true`
- **Description:** Read console messages and uncaught page errors from the tab's 200-entry ring buffer.

| Parameter | Type | Required | Default | Description |
| --- | --- | :---: | --- | --- |
| `tab_id` | string | yes |  | Target tab identifier. |
| `since_gen` | integer | no | `0` | Return messages after this generation counter. |
| `levels` | array | no |  | Optional log level filter. |
| `max_entries` | integer | no | `50` | Maximum entries to return. |

## Domain: `page`

### `page.snapshot` (MCP: `snapshot`)

- **Auth tier:** `session` | **Lane:** `mutation` | **Session required:** `true`
- **Hints:** readOnly=`true`, destructive=`false`, idempotent=`true`
- **Description:** Capture DOM/accessibility snapshot with stable refs (compact, max_nodes); prefer extract for reading prose.

| Parameter | Type | Required | Default | Description |
| --- | --- | :---: | --- | --- |
| `tab_id` | string | yes |  | Target tab identifier. |
| `scope_ref` | string | no |  | Optional element ref to restrict snapshot traversal to a subtree. |
| `interactive_only` | boolean | no | `false` | Emit only interactive elements and prune empty ancestor groups. |
| `viewport_only` | boolean | no | `false` | Include only elements intersecting the current viewport. |
| `roles` | array | no |  | Optional list of ARIA roles to keep (e.g. textbox, button, link). |
| `fields` | array | no |  | Optional subset of fields to include per node. |
| `include_boxes` | boolean | no | `false` | Include compact [x,y,w,h] bounding boxes on emitted nodes. |
| `diff_from_gen` | integer | no |  | Return a keyed structural diff against a prior snapshot_gen (omits tree if unchanged). |
| `max_nodes` | integer | no | `400` | Maximum number of emitted nodes after compaction (1 to 3000). |
| `max_bytes` | integer | no | `24576` | Maximum UTF-8 byte budget for the full serialized snapshot envelope. |
| `cursor` | integer | no | `0` | Optional node offset cursor for paging truncated snapshots. |
| `format` | string (`json`, `compact`) | no | `"json"` | Output format: structured JSON tree or compact indented text. |

### `page.observe` (MCP: `observe`)

- **Auth tier:** `session` | **Lane:** `observer` | **Session required:** `true`
- **Hints:** readOnly=`true`, destructive=`false`, idempotent=`true`
- **Description:** Capture a compact structured page overview with page kind, blockers, forms, frames, top actions, messages, images, dialogs, and human-intervention state without taking a screenshot.

| Parameter | Type | Required | Default | Description |
| --- | --- | :---: | --- | --- |
| `tab_id` | string | yes |  | Target tab identifier. |
| `scope_ref` | string | no |  | Optional element ref to restrict observation to a subtree. |
| `max_actions` | integer | no | `25` | Maximum number of top actionable controls to return (1 to 100). |
| `max_bytes` | integer | no | `8192` | Maximum UTF-8 byte budget for the serialized observation. |
| `include_images` | boolean | no | `true` | Include metadata for non-decorative preview images without exposing raw signed URLs or query strings. |
| `since_rev` | string | no |  | Return a compact delta or unchanged marker relative to a previous observation rev token. |
| `format` | string (`full`, `compact`) | no | `"full"` | Observation formatting verbosity: 'full' (default) or 'compact'. |

### `page.find` (MCP: `find`)

- **Auth tier:** `session` | **Lane:** `observer` | **Session required:** `true`
- **Hints:** readOnly=`true`, destructive=`false`, idempotent=`true`
- **Description:** Locate elements by text, role, accessible name, or CSS selector and return compact matching refs without building a full snapshot tree.

| Parameter | Type | Required | Default | Description |
| --- | --- | :---: | --- | --- |
| `tab_id` | string | yes |  | Target tab identifier. |
| `text` | string | no |  | Case-insensitive visible text substring to match. |
| `role` | string | no |  | ARIA role to match (e.g. button, textbox, link). |
| `name` | string | no |  | Accessible name substring to match. |
| `selector` | string | no |  | CSS selector to evaluate across allowed same-origin frames and open shadow DOM. |
| `limit` | integer | no | `10` | Maximum number of matched refs to return (1 to 100). |

### `page.extract` (MCP: `extract`)

- **Auth tier:** `session` | **Lane:** `mutation` | **Session required:** `true`
- **Hints:** readOnly=`true`, destructive=`false`, idempotent=`true`
- **Description:** Prefer extract over snapshot when reading page content: extract readable markdown, text, links, forms, tables, or structured data with exact max_chars truncation metadata and cursor paging.

| Parameter | Type | Required | Default | Description |
| --- | --- | :---: | --- | --- |
| `tab_id` | string | yes |  | Target tab identifier. |
| `mode` | string (`markdown`, `text`, `links`, `forms`, `tables`, `structured`, `all`) | no | `"markdown"` | Extraction mode. |
| `format` | string (`json`, `compact`) | no | `"json"` | Output format: structured JSON or compact token-efficient text. |
| `frames` | string (`top`, `allowed`) | no |  | Frame extraction boundary: top document only or all frames permitted by the session allowlist. |
| `scope_ref` | string | no |  | Optional element ref limiting extraction to a subtree. |
| `max_chars` | integer | no | `20000` | Exact character cap on extracted text output. |
| `offset` | integer | no | `0` | Character offset for paging truncated output. |
| `cursor` | integer | no | `0` | Paging cursor alias for offset. |
| `mode_budgets` | object | no |  | Optional per-mode character budgets when mode='all'. |

### `page.fetch` (MCP: `brand_fetch`)

- **Auth tier:** `session` | **Lane:** `mutation` | **Session required:** `true`
- **Hints:** readOnly=`true`, destructive=`false`, idempotent=`true`
- **Description:** Fetch an allowlisted URL inside the brand's cookies, cache, and network route, returning raw text/JSON or extracted HTML without creating a visible tab.

| Parameter | Type | Required | Default | Description |
| --- | --- | :---: | --- | --- |
| `tab_id` | string | yes |  | Target tab identifier providing the brand execution context. |
| `url` | string | yes |  | Allowlisted HTTP(S) URL to fetch. |
| `method` | string (`GET`, `HEAD`, `POST`, `PUT`, `PATCH`, `DELETE`) | no | `"GET"` | HTTP request method. |
| `headers` | object | no |  | Optional non-forbidden HTTP request headers. |
| `body` | string | no |  | Optional request body for POST/PUT/PATCH/DELETE requests. |
| `cache` | string (`default`, `force-cache`, `no-cache`, `reload`) | no | `"default"` | HTTP cache policy for the fetch. |
| `response_type` | string (`text`, `json`, `headers_only`) | no | `"text"` | Response representation format. |
| `max_bytes` | integer | no | `262144` | Maximum response byte length. |
| `mode` | string (`markdown`, `text`, `links`, `forms`, `tables`, `structured`, `all`, `raw`) | no | `"markdown"` | Extraction mode or 'raw' for unmodified body + content_type. |
| `format` | string (`extracted`, `raw`) | no | `"extracted"` | Set 'raw' to return response body and content_type directly (ideal for JSON APIs). |
| `max_chars` | integer | no | `20000` | Maximum response characters to return when extracting. |
| `cursor` | integer | no | `0` | Optional character/byte offset cursor for paging truncated fetch output. |
| `timeout_ms` | integer | no | `20000` | Request timeout in milliseconds. |

### `page.screenshot` (MCP: `screenshot`)

- **Auth tier:** `session` | **Lane:** `mutation` | **Session required:** `true`
- **Hints:** readOnly=`true`, destructive=`false`, idempotent=`true`
- **Description:** Capture a viewport, full-page, or element screenshot as PNG/WebP/JPEG, optionally annotated with refs or saved directly to download_root.

| Parameter | Type | Required | Default | Description |
| --- | --- | :---: | --- | --- |
| `tab_id` | string | yes |  | Target tab identifier. |
| `ref` | string | no |  | Optional element ref to crop around. |
| `padding` | integer | no | `0` | Padding in CSS pixels around element ref crops (0 to 128). |
| `full_page` | boolean | no | `false` | Capture the full scrollable document height (clamped at 16384px with truncated=true). |
| `annotate` | boolean | no | `false` | Overlay interactive ref labels onto the image. |
| `format` | string (`png`, `webp`, `jpeg`) | no | `"png"` | Encoded image format. |
| `quality` | number | no | `0.85` | Compression quality (0.1 to 1.0) for jpeg/webp. |
| `max_width` | integer | no |  | Optional maximum pixel width for downscaling to reduce token usage. |
| `save_to` | string (`inline`, `download_root`) | no | `"inline"` | Return base64 inline or save into the brand download_root. |
| `filename` | string | no |  | Optional leaf filename when save_to='download_root'. |

### `page.save_pdf` (MCP: `save_pdf`)

- **Auth tier:** `session` | **Lane:** `mutation` | **Session required:** `true`
- **Hints:** readOnly=`false`, destructive=`false`, idempotent=`false`
- **Description:** Render the leased tab to a verified PDF file saved inside the brand download_root.

| Parameter | Type | Required | Default | Description |
| --- | --- | :---: | --- | --- |
| `tab_id` | string | yes |  | Target tab identifier. |
| `path_in_download_root` | string | yes |  | Relative leaf path under the brand download_root (e.g. 'receipt.pdf'). |
| `print_backgrounds` | boolean | no | `true` | Include CSS background colors and images. |

### `page.wait_for` (MCP: `wait_for`)

- **Auth tier:** `session` | **Lane:** `observer` | **Session required:** `true`
- **Hints:** readOnly=`true`, destructive=`false`, idempotent=`true`
- **Description:** Wait without holding the tab mutation lock until any specified condition matches (document state, ref state, selector, text, URL, value, network idle, dialog, new tab, or download).

| Parameter | Type | Required | Default | Description |
| --- | --- | :---: | --- | --- |
| `tab_id` | string | yes |  | Target tab identifier. |
| `state` | string (`loading`, `interactive`, `complete`, `load`, `attached`, `detached`, `visible`, `hidden`, `enabled`, `disabled`, `checked`, `editable`) | no |  | Document or element wait state ('load' is an alias of 'complete'). |
| `ref` | string | no |  | Optional existing element ref for ref-targeted waits. |
| `selector` | string | no |  | CSS selector, text=..., or role=... matcher for elements not yet present. |
| `text` | string | no |  | Text substring to wait for in the page or scoped ref. |
| `in` | string | no |  | Scope for text wait: 'body' or a frame-qualified element ref. |
| `value` | string | no |  | Expected form element value when paired with ref or selector. |
| `url` | string | no |  | URL glob or regex pattern to wait for. |
| `url_pattern` | string | no |  | Legacy alias for url wait pattern. |
| `match` | string (`glob`, `regex`) | no | `"glob"` | URL matching mode. |
| `load` | string (`load`, `domcontentloaded`, `complete`, `interactive`) | no |  | Document load lifecycle state to await. |
| `network_idle_ms` | integer | no |  | Milliseconds of zero in-flight HTTP/XHR/fetch requests. |
| `dialog` | boolean | no |  | Resolve when a modal dialog opens on this tab. |
| `new_tab` | boolean | no |  | Resolve when this tab opens a popup or new tab. |
| `download` | boolean | no |  | Resolve when an agent download starts or completes on this tab. |
| `any_of` | array | no |  | List of condition objects; resolves as soon as any condition matches. |
| `timeout_ms` | integer | no | `15000` | Maximum milliseconds to wait. |

### `page.evaluate` (MCP: `evaluate`)

- **Auth tier:** `session` | **Lane:** `mutation` | **Session required:** `true`
- **Hints:** readOnly=`false`, destructive=`false`, idempotent=`false`
- **Description:** Evaluate a scoped JavaScript expression inside an Xray Sandbox (or read-only page world) when agent.allow_eval is enabled on the brand.

| Parameter | Type | Required | Default | Description |
| --- | --- | :---: | --- | --- |
| `tab_id` | string | yes |  | Target tab identifier. |
| `expression` | string | yes |  | JavaScript expression returning JSON-serializable data. |
| `frame_ref` | string | no |  | Optional subframe ref inside allowlisted origins. |
| `args` | object | no |  | Optional arguments passed to the expression (may include ref). |
| `world` | string (`isolated`, `page`) | no | `"isolated"` | Execution world: 'isolated' uses Xray sandbox; 'page' reads page globals. |
| `timeout_ms` | integer | no | `5000` | Maximum execution time in milliseconds (50 to 30000). |
| `max_result_bytes` | integer | no | `20000` | Maximum serialized result size in bytes (64 to 262144). |

## Domain: `session`

### `auth` (RPC only)

- **Auth tier:** `pre_auth` | **Lane:** `control` | **Session required:** `false`
- **Description:** Authenticate a local IPC connection with a bootstrap, client ACL, session, or management token.

| Parameter | Type | Required | Default | Description |
| --- | --- | :---: | --- | --- |
| `token` | string | yes |  | Bearer token for bootstrap, client ACL, session, or management scope. |
| `client_name` | string | no |  | Optional human-readable client or bot name. |
| `client_id` | string | no |  | Optional stable client identifier for holder tracking and ACLs. |
| `protocol_version` | string | no |  | Optional requested agent protocol version. |

### `agent.info` (MCP: `agent_info`)

- **Auth tier:** `bootstrap` | **Lane:** `control` | **Session required:** `false`
- **Hints:** readOnly=`true`, destructive=`false`, idempotent=`true`
- **Description:** Return browser version, protocol version, capabilities, and socket instance metadata.

### `agent.health` (MCP: `agent_health`)

- **Auth tier:** `pre_auth` | **Lane:** `control` | **Session required:** `false`
- **Hints:** readOnly=`true`, destructive=`false`, idempotent=`true`
- **Description:** Check agent daemon health. Unauthenticated callers receive ok=true only; authenticated callers receive version, uptime, memory, process/session/tab counts, and last error.

### `brands.list` (MCP: `list_brands`)

- **Auth tier:** `bootstrap` | **Lane:** `observer` | **Session required:** `false`
- **Hints:** readOnly=`true`, destructive=`false`, idempotent=`true`
- **Description:** List browser brand profiles, their agent policies, upload/download roots, and active holder summaries (never exposes session tokens or session IDs to bootstrap callers).

### `session.start` (MCP: `session_start`)

- **Auth tier:** `bootstrap` | **Lane:** `control` | **Session required:** `false`
- **Hints:** readOnly=`false`, destructive=`false`, idempotent=`false`
- **Description:** Start an agent session inside an allowed brand profile, with optional concurrency policy, per-session extra origins, dialog policy, overrides, and tracing.

| Parameter | Type | Required | Default | Description |
| --- | --- | :---: | --- | --- |
| `brand` | string | yes |  | Brand profile name, slug, or UUID. |
| `allowed_origins` | array | no |  | Optional narrower subset of origin patterns to permit for this session. |
| `extra_origins` | array | no |  | Session-only origin patterns added if the brand enables allow_session_origins. |
| `extra_ttl` | integer | no |  | Optional TTL in seconds for session-only extra_origins. |
| `ttl_ms` | integer | no |  | Session lifetime in milliseconds (legacy alias for idle_ttl_s). |
| `ttl_s` | integer | no |  | Session idle lifetime in seconds (alias for idle_ttl_s). |
| `idle_ttl_s` | integer | no | `600` | Sliding idle TTL in seconds (default 600). |
| `hard_ttl_s` | integer | no | `28800` | Absolute maximum session TTL in seconds (default 28800, max 28800). |
| `orphan_grace_s` | integer | no | `60` | Seconds to keep session alive after owning socket disconnects (default 60, max 300). |
| `if_busy` | string (`error`, `wait`, `takeover`) | no | `"error"` | Behavior when the brand has reached max_sessions_per_brand. |
| `wait_timeout_s` | integer | no | `30` | Maximum seconds to wait when if_busy='wait' (default 30). |
| `force` | boolean | no | `false` | Force takeover when if_busy='takeover' even if current holder is recently active. |
| `client_name` | string | no |  | Human-readable name of the calling bot or client. |
| `client_id` | string | no |  | Stable client identifier shown in holder metadata and audit logs. |
| `purpose` | string | no |  | Short task description displayed in UI tooltips and about:stratacat-agents. |
| `claim_shared_tabs` | boolean | no | `false` | Auto-claim unclaimed user-shared tabs in the brand on session start. |
| `dialog_policy` | object | no |  | Optional automatic modal dialog policy for this session. |
| `geo` | object | no |  | Per-session geolocation override coordinates. |
| `timezone` | string | no |  | Optional IANA timezone override for this session. |
| `accept_language` | string | no |  | Optional Accept-Language header override for this session. |
| `viewport` | object | no |  | Default viewport dimensions for new tabs in this session. |
| `device` | string (`desktop`, `mobile`) | no |  | Optional viewport and user-agent preset. |
| `user_agent` | string | no |  | Optional User-Agent string override for this session. |
| `trace` | boolean | no | `false` | Record action trace, compact snapshots, and error screenshots to download_root/traces/<session>.zip. |
| `on_error_screenshot` | boolean | no | `false` | Attach a compact JPEG screenshot path whenever an action fails. |
| `durable` | boolean | no | `false` | Keep session alive across socket disconnects until idle or hard TTL expiry. |
| `input_profile` | string (`instant`, `natural`) | no | `"instant"` | Input dispatch cadence profile: 'instant' (default) or opt-in 'natural' cadence. |
| `soft_yield` | string (`hold`, `auto`, `off`) | no | `"hold"` | Behavior when live human input occurs in an agent tab: 'hold' until explicit return (default), 'auto' brief yield, or 'off'. |

### `session.attach` (MCP: `session_attach`)

- **Auth tier:** `bootstrap` | **Lane:** `control` | **Session required:** `false`
- **Hints:** readOnly=`false`, destructive=`false`, idempotent=`true`
- **Description:** Reattach an existing socket connection to a live or crash-recovered session using its session_id and session_token.

| Parameter | Type | Required | Default | Description |
| --- | --- | :---: | --- | --- |
| `session_id` | string | yes |  | Existing session identifier to reattach. |
| `session_token` | string | yes |  | Per-session bearer token originally issued by session.start. |

### `session.detach` (MCP: `session_detach`)

- **Auth tier:** `session` | **Lane:** `control` | **Session required:** `true`
- **Hints:** readOnly=`false`, destructive=`false`, idempotent=`true`
- **Description:** Mark the current session durable and detach the socket cleanly without closing tabs so a later client can reattach.

| Parameter | Type | Required | Default | Description |
| --- | --- | :---: | --- | --- |
| `ttl_s` | integer | no |  | Optional idle TTL in seconds to apply while detached (capped by hard_expires_at). |

### `session.status` (MCP: `session_status`)

- **Auth tier:** `session` | **Lane:** `control` | **Session required:** `true`
- **Hints:** readOnly=`true`, destructive=`false`, idempotent=`true`
- **Description:** Return session status, holder metadata, owned tabs, pending dialogs, blocked prompts, active handoffs, and staged assets.

### `session.heartbeat` (MCP: `session_heartbeat`)

- **Auth tier:** `session` | **Lane:** `control` | **Session required:** `true`
- **Hints:** readOnly=`false`, destructive=`false`, idempotent=`true`
- **Description:** Refresh session activity timestamp and extend sliding idle expiry without changing hard max TTL.

### `session.renew` (MCP: `session_renew`)

- **Auth tier:** `session` | **Lane:** `control` | **Session required:** `true`
- **Hints:** readOnly=`false`, destructive=`false`, idempotent=`true`
- **Description:** Extend the session idle TTL by ttl_s seconds (capped by hard_expires_at).

| Parameter | Type | Required | Default | Description |
| --- | --- | :---: | --- | --- |
| `ttl_s` | integer | no |  | Additional idle lifetime in seconds (1 to 28800). |

### `session.stop` (MCP: `session_stop`)

- **Auth tier:** `session` | **Lane:** `control` | **Session required:** `true`
- **Hints:** readOnly=`false`, destructive=`true`, idempotent=`true`
- **Description:** Stop the agent session and close agent-opened tabs according to keep_tabs policy.

| Parameter | Type | Required | Default | Description |
| --- | --- | :---: | --- | --- |
| `keep_tabs` | string (`none`, `handed_off`, `all`) | no | `"handed_off"` | Controls whether handed-off or all opened tabs convert to user tabs instead of closing. |

### `session.force_stop` (MCP: `session_force_stop`)

- **Auth tier:** `management` | **Lane:** `control` | **Session required:** `false`
- **Hints:** readOnly=`false`, destructive=`true`, idempotent=`true`
- **Description:** Forcibly terminate any live agent session by session_id (management scope only).

| Parameter | Type | Required | Default | Description |
| --- | --- | :---: | --- | --- |
| `target_session_id` | string | yes |  | ID of the session to forcibly stop. |
| `keep_tabs` | string (`none`, `handed_off`, `all`) | no | `"handed_off"` | Tab retention mode during forced termination. |

### `events.poll` (MCP: `events_poll`)

- **Auth tier:** `session` | **Lane:** `control` | **Session required:** `true`
- **Hints:** readOnly=`true`, destructive=`false`, idempotent=`true`
- **Description:** Poll buffered browser events (dialogs, downloads, handoff transitions, tab open/close, session expiry) since a sequence number.

| Parameter | Type | Required | Default | Description |
| --- | --- | :---: | --- | --- |
| `since` | integer | no | `0` | Return events strictly newer than this event sequence number. |
| `since_seq` | integer | no |  | Deprecated alias for since. |
| `max_events` | integer | no | `50` | Maximum number of events to return. |
| `limit` | integer | no |  | Deprecated alias for max_events. |

## Domain: `tab`

### `tab.open` (MCP: `open_tab`)

- **Auth tier:** `session` | **Lane:** `mutation` | **Session required:** `true`
- **Hints:** readOnly=`false`, destructive=`false`, idempotent=`false`
- **Description:** Open a new background tab inside the session's brand profile (optionally blocking media), awaiting load completion and returning HTTP status and redirect/block attribution.

| Parameter | Type | Required | Default | Description |
| --- | --- | :---: | --- | --- |
| `url` | string | yes |  | Initial URL to load (must be allowed by navigate_allow). |
| `viewport` | object | no |  | Optional per-tab viewport size in CSS pixels. |
| `block_media` | boolean | no | `false` | Block images and media loads on this tab to save bandwidth. |
| `wait_until` | string (`none`, `commit`, `domcontentloaded`, `load`, `networkidle`) | no | `"load"` | Load lifecycle state to await before returning. |
| `timeout_ms` | integer | no | `30000` | Maximum milliseconds to wait for wait_until. |
| `after` | string (`none`, `changes`, `observe`) | no | `"none"` | Optionally attach a compact post-navigation change summary or page observation in the same round-trip. |
| `after_max_bytes` | integer | no | `2048` | Maximum UTF-8 byte budget for attached post-navigation observation data (256 to 16384). |

### `tab.list` (MCP: `list_tabs`)

- **Auth tier:** `session` | **Lane:** `observer` | **Session required:** `true`
- **Hints:** readOnly=`true`, destructive=`false`, idempotent=`true`
- **Description:** List all tabs owned by the session (and optionally unclaimed pool tabs in the brand), including opener_tab_id, lease state, and holder info.

| Parameter | Type | Required | Default | Description |
| --- | --- | :---: | --- | --- |
| `include_pool` | boolean | no | `false` | Also include unclaimed shared or released pool tabs in the same brand. |

### `tab.close` (MCP: `close_tab`)

- **Auth tier:** `session` | **Lane:** `mutation` | **Session required:** `true`
- **Hints:** readOnly=`false`, destructive=`true`, idempotent=`true`
- **Description:** Close an agent-owned tab (or release a user-shared tab without closing it).

| Parameter | Type | Required | Default | Description |
| --- | --- | :---: | --- | --- |
| `tab_id` | string | yes |  | Target tab identifier. |

### `tab.claim` (MCP: `claim_tab`)

- **Auth tier:** `session` | **Lane:** `control` | **Session required:** `true`
- **Hints:** readOnly=`false`, destructive=`false`, idempotent=`false`
- **Description:** Acquire exclusive lease ownership over a pool or shared tab in the same brand.

| Parameter | Type | Required | Default | Description |
| --- | --- | :---: | --- | --- |
| `tab_id` | string | yes |  | Tab identifier to claim. |
| `if_busy` | string (`error`, `wait`, `takeover`) | no | `"error"` | Behavior if another session currently owns this tab. |
| `wait_timeout_s` | integer | no | `30` | Maximum seconds to wait when if_busy='wait'. |

### `tab.release` (MCP: `release_tab`)

- **Auth tier:** `session` | **Lane:** `mutation` | **Session required:** `true`
- **Hints:** readOnly=`false`, destructive=`false`, idempotent=`true`
- **Description:** Release a tab back to the brand pool or hand it to the human without closing it.

| Parameter | Type | Required | Default | Description |
| --- | --- | :---: | --- | --- |
| `tab_id` | string | yes |  | Tab identifier to release. |
| `to` | string (`brand`, `human`) | no | `"human"` | Destination after release: 'brand' returns to the hidden pool; 'human' surfaces as a user tab. |

### `tab.navigate` (MCP: `navigate`)

- **Auth tier:** `session` | **Lane:** `mutation` | **Session required:** `true`
- **Hints:** readOnly=`false`, destructive=`false`, idempotent=`false`
- **Description:** Navigate a leased tab to a URL or move history, awaiting wait_until and reporting final URL, HTTP status, redirects, blocks, or beforeunload dialogs.

| Parameter | Type | Required | Default | Description |
| --- | --- | :---: | --- | --- |
| `tab_id` | string | yes |  | Target tab identifier. |
| `url` | string | no |  | Destination URL when action='goto'. |
| `action` | string (`goto`, `back`, `forward`, `reload`) | no | `"goto"` | Navigation operation to execute. |
| `wait_until` | string (`none`, `commit`, `domcontentloaded`, `load`, `networkidle`) | no | `"load"` | Load lifecycle state to wait for before returning. |
| `timeout_ms` | integer | no | `30000` | Maximum milliseconds to wait for navigation completion. |
| `beforeunload` | string (`accept`, `report`) | no |  | Override beforeunload dialog handling for this navigation. |
| `after` | string (`none`, `changes`, `observe`) | no | `"none"` | Optionally attach a compact post-navigation change summary or page observation in the same round-trip. |
| `after_max_bytes` | integer | no | `2048` | Maximum UTF-8 byte budget for attached post-navigation observation data (256 to 16384). |

### `brand.lock` (MCP: `brand_lock`)

- **Auth tier:** `session` | **Lane:** `control` | **Session required:** `true`
- **Hints:** readOnly=`false`, destructive=`false`, idempotent=`false`
- **Description:** Acquire, renew, or release a named in-memory advisory lock scoped to the session's brand profile.

| Parameter | Type | Required | Default | Description |
| --- | --- | :---: | --- | --- |
| `name` | string | yes |  | Logical lock name (e.g. 'gbp-edit'). |
| `action` | string (`acquire`, `release`, `renew`) | no | `"acquire"` | Lock operation. |
| `ttl_s` | integer | no | `60` | Lock TTL in seconds (1 to 300). |
| `wait_timeout_s` | integer | no | `0` | Optional seconds to wait if another session holds the lock. |
