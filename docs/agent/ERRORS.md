# Stratacat Agent Error Code Reference

> Generated from `schemas/v1/errors.json` (protocol `1.5`). Do not edit manually.

## CLI Exit Code Families

| Exit Code | Meaning |
| :---: | --- |
| `2` | `usage_or_invalid_params` |
| `3` | `auth_or_session` |
| `4` | `policy_or_security` |
| `5` | `stale_or_retryable` |
| `6` | `timeout` |
| `7` | `human_intervention_needed` |

## Canonical Error Codes

| Code | RPC Code | Retryable | CLI Exit | Guidance |
| --- | :---: | :---: | :---: | --- |
| `invalid_params` | `-32602` | no | `2` | Check parameter types, required fields, and enum values against the tool schema. |
| `method_not_found` | `-32601` | no | `2` | Verify the RPC method name and Stratacat server protocol version. |
| `invalid_format` | `-32602` | no | `2` | Format the value to match the input type (e.g. YYYY-MM-DD for date, HH:MM for time, #rrggbb for color). |
| `not_authenticated` | `-32001` | no | `3` | Send an auth frame with a valid token before issuing RPC requests. |
| `invalid_token` | `-32001` | no | `3` | Re-discover the active Stratacat socket and verify the token matches the target instance. |
| `invalid_session_token` | `-32001` | no | `3` | Use the session_token issued by session.start or start a fresh session. |
| `session_mismatch` | `-32001` | no | `3` | Use a connection authenticated for the target session_id or attach to it first. |
| `unauthorized` | `-32001` | no | `3` | Authenticate with a token that holds the required scope for this method. |
| `unauthorized_scope` | `-32001` | no | `3` | Session methods require a session token; brand management methods require the opt-in management token. |
| `management_disabled` | `-32001` | no | `4` | Start Stratacat with --agent-management or enable stratacat.agent.management.enabled. |
| `agent_disabled` | `-32001` | no | `3` | Enable Settings -> Tabs and browsing -> AI Agent Runtime, set pref stratacat.agent.enabled=true, pass --agent, or set STRATACAT_ENABLE_AGENT=1. |
| `session_not_found` | `-32000` | no | `3` | Start a new session with session.start. |
| `session_expired` | `-32001` | no | `3` | Start a new session with session.start and use its session_id and session_token. |
| `session_lost` | `-32000` | yes | `3` | Reconnect with session.attach or start a fresh session after browser restart. |
| `session_exists` | `-32000` | yes | `3` | Pass if_busy='wait' or if_busy='takeover', or raise max_sessions_per_brand. |
| `session_taken_over` | `-32000` | no | `3` | Another client or the human operator took over this session; start a new session when permitted. |
| `session_paused` | `-32000` | yes | `7` | Wait for the human operator to resume or return the session. |
| `brand_not_found` | `-32000` | no | `3` | Run brands.list to inspect available profile names and UUIDs. |
| `brand_agent_denied` | `-32000` | no | `4` | Allow agent automation on this brand in profile settings or via management brand.update. |
| `brand_exists` | `-32000` | no | `2` | Use brand.update or pick a distinct brand name. |
| `tab_not_found` | `-32000` | no | `5` | Call tab.list to see live tab_ids or open a new tab. |
| `tab_not_owned` | `-32000` | yes | `4` | Call tab.claim to acquire this tab or operate only on tabs owned by your session. |
| `tab_busy` | `-32000` | yes | `5` | Retry with if_busy='wait' or wait for the current holder to release the tab. |
| `lock_busy` | `-32000` | yes | `5` | Retry after the advisory brand lock TTL expires or wait for release. |
| `origin_not_allowed` | `-32000` | no | `4` | Add the origin or wildcard pattern to the brand allowlist or pass extra_origins when permitted. |
| `lease_revoked` | `-32000` | yes | `5` | Re-snapshot the tab or verify the document stayed inside the session allowlist. |
| `stale_ref` | `-32000` | yes | `5` | Call page.snapshot or page.find to obtain a fresh ref for the current DOM. |
| `not_editable` | `-32000` | no | `2` | Target an editable input, textarea, select, or contenteditable element. |
| `not_visible` | `-32000` | yes | `5` | Scroll the element into view or wait for it to become visible. |
| `value_mismatch` | `-32000` | yes | `5` | Re-read the field or use fill mode='type' for masked or custom widgets. |
| `dialog_pending` | `-32000` | yes | `5` | Call dialog.handle for the pending dialog in session.status before mutating this tab. |
| `dialog_not_found` | `-32000` | no | `5` | Inspect session.status.pending_dialogs for active dialog IDs. |
| `handoff_pending` | `-32000` | yes | `7` | Wait on handoff.wait until the human clicks Return to bot. |
| `read_blocked_handoff` | `-32000` | yes | `7` | Wait for handoff.wait to resolve with status='returned' before reading screenshots, network, console, or scripts from this tab. |
| `human_owned` | `-32000` | yes | `7` | The tab is controlled by the human operator (for example after pause, takeover, or handoff timeout). Wait for explicit human return. |
| `tab_yielded` | `-32000` | yes | `7` | Human input caused the tab to yield. Wait for return or resume before issuing new actions. |
| `auth_phase_active` | `-32000` | yes | `4` | Complete authentication or navigate away before invoking screenshots, eval, console, or network inspection. |
| `batch_pending` | `-32000` | yes | `5` | Finish or cancel the pending resumable batch continuation before issuing unrelated mutations on this tab. |
| `vault_locked` | `-32000` | yes | `7` | Ask the human operator to unlock Firefox Primary Password via handoff.request(reason='primary_password'), then retry once unlocked. |
| `profile_passwords_disabled` | `-32000` | no | `4` | Enable allow_profile_passwords on this brand profile in the Brand Editor or via management brand.update. |
| `credential_ambiguous` | `-32000` | no | `2` | Call credential.list on the target tab and pass an explicit opaque cred handle. |
| `credential_not_found` | `-32000` | no | `2` | Call credential.list to inspect available saved logins for this brand and origin. |
| `geo_override_unavailable_shared_brand` | `-32000` | no | `4` | Remove the geo override or use an isolated brand without shared human tabs. |
| `handoff_not_found` | `-32000` | no | `5` | Check handoff.status or session.status for active handoff IDs. |
| `prompt_blocked` | `-32000` | yes | `7` | For WebAuthn/passkeys request a human handoff; for HTTP auth call input.fill_http_auth. |
| `human_required` | `-32000` | yes | `7` | Request a human handoff with the appropriate reason, then continue with handoff.wait after the human returns control. |
| `option_not_found` | `-32000` | no | `2` | Inspect current options with page.extract mode='forms' or page.observe, then choose an exact value, label, or index. |
| `ambiguous_option` | `-32000` | no | `2` | Use a unique option value or index instead of a label that matches multiple options. |
| `widget_unsupported` | `-32000` | no | `2` | Inspect the widget with page.observe and use input.batch set or individual exposed controls when a supported pattern is available. |
| `upload_root_missing` | `-32000` | no | `4` | Place the file inside the brand upload_root returned in error.data.upload_root. |
| `path_outside_root` | `-32000` | no | `4` | Move or copy the file inside error.data.upload_root; parent traversal is forbidden. |
| `symlink_rejected` | `-32000` | no | `4` | Use a regular file inside upload_root rather than a symlink. |
| `not_found` | `-32000` | no | `2` | Verify the file exists inside upload_root or that the requested resource ID is valid. |
| `too_large` | `-32000` | no | `2` | Reduce file size or request a smaller max_bytes budget. |
| `stage_failed` | `-32000` | yes | `4` | Inspect error.data.stderr and error.data.upload_root for details. |
| `secret_not_found` | `-32000` | no | `4` | Configure the secret alias in ~/.config/stratacat/secrets.json and verify brand access. |
| `secret_origin_mismatch` | `-32000` | no | `4` | Target element origin does not match the allowed origins configured for this secret alias. |
| `secret_target_invalid` | `-32000` | yes | `5` | Re-snapshot and retry; the target nonce expired or the target input changed. |
| `eval_disabled` | `-32000` | no | `4` | Enable agent.allow_eval on this brand via management brand.update if JS evaluation is intended. |
| `eval_timeout` | `-32000` | yes | `6` | Shorten the evaluated expression or increase timeout_ms. |
| `vpn_blocked` | `-32000` | yes | `4` | Reconnect the brand's mandatory VPN route before navigating or importing cookies. |
| `vpn_provenance_mismatch` | `-32000` | no | `4` | Supply explicit provenance_ack matching brand revision and name to acknowledge cross-provenance cookie import. |
| `queue_full` | `-32000` | yes | `5` | Wait for queued actions on this tab to drain before dispatching more mutations. |
| `timeout` | `-32000` | yes | `6` | Increase timeout_ms or verify page readiness/network state. |
| `actor_unavailable` | `-32000` | yes | `5` | Wait briefly for the tab document to initialize and retry. |
| `window_unavailable` | `-32000` | yes | `5` | Ensure at least one non-private Stratacat window is available. |
| `tab_unavailable` | `-32000` | yes | `5` | Re-open or re-claim a live tab. |
| `agent_lease_unavailable` | `-32000` | no | `3` | Verify this Stratacat binary was built with the BrowsingContext agent lease patch. |
| `screenshot_unavailable` | `-32000` | yes | `5` | Wait for the document to render and retry screenshot capture. |
| `pdf_unavailable` | `-32000` | yes | `5` | Ensure the tab has a live web document before invoking page.save_pdf. |
| `download_root_unavailable` | `-32000` | no | `4` | Configure or verify the brand download_root directory permissions. |
| `staging_quota` | `-32000` | no | `4` | Reduce total staged upload size or file count for this session. |
| `job_owner_exhausted` | `-32000` | no | `3` | Restart Stratacat to reset job owner identifiers. |
| `template_not_found` | `-32000` | no | `2` | Create the template JSON under ~/.config/stratacat/brand-templates/<name>.json. |
| `agent_not_allowed` | `-32000` | no | `4` | Enable agent automation on this brand in profile settings or via management brand.update. |
| `brand_unavailable` | `-32000` | yes | `3` | Ensure the target brand profile has an active container identity and retry. |
| `session_inactive` | `-32000` | no | `3` | Start a new session with session.start because the previous session is no longer active. |
| `tab_closed` | `-32000` | no | `5` | Open a new tab with tab.open or list live tabs with tab.list. |
| `connection_closed` | `-32000` | yes | `3` | Reconnect to the Stratacat socket and reattach with session.attach. |
| `lease_epoch_exhausted` | `-32000` | no | `3` | Restart Stratacat to reset monotonic lease epochs. |
| `asset_not_found` | `-32000` | no | `2` | Stage the file inside error.data.upload_root using file.stage before uploading. |
| `asset_changed` | `-32000` | yes | `5` | Re-stage the file inside error.data.upload_root because its contents or inode changed. |
| `auth_prompt_not_found` | `-32000` | no | `5` | Wait for an auth_required event or inspect session.status.blocked_prompts before calling input.fill_http_auth. |
| `auth_unavailable` | `-32000` | yes | `5` | Verify Gecko HTTP authentication manager availability and retry. |
| `auth_unsupported` | `-32000` | no | `4` | Only HTTP Basic and Digest challenges can be filled via input.fill_http_auth. |
| `handoff_failed` | `-32000` | yes | `7` | Check handoff.status and retry handoff.request on a live tab. |
| `input_failed` | `-32000` | yes | `5` | Re-snapshot the page and verify the target element is visible, enabled, and interactive. |
| `backup_failed` | `-32000` | yes | `1` | Verify profile disk space and permissions before retrying catalog backup or restore. |
| `secret_source_denied` | `-32000` | no | `4` | Allow the secret source via operator env configuration (STRATACAT_SECRET_ENV_ALLOW, STRATACAT_SECRET_DIRS, or STRATACAT_SECRETS_FILE). |
| `secret_command_disabled` | `-32000` | no | `4` | Configure STRATACAT_SECRET_COMMAND_ALLOW to allowlisted executable basenames if command secret resolution is explicitly desired. |
| `storage_unavailable` | `-32000` | yes | `5` | Ensure the brand profile and origin storage backend are accessible and retry. |
| `unsupported_override` | `-32000` | no | `2` | Check supported session override fields and value formats. |
| `invalid_url` | `-32602` | no | `2` | Supply an absolute http://, https://, or about:blank URL without embedded credentials. |
| `eval_error` | `-32000` | no | `5` | Fix the evaluated JavaScript expression or inspect the returned error message. |
| `download_failed` | `-32000` | yes | `5` | Inspect downloads.list for download failure details and verify download_root permissions. |
| `internal_error` | `-32603` | yes | `1` | Check browser stderr logs for the underlying error. |
