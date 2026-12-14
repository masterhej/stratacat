# Security policy

## Supported versions

CYBER FRACTURE provides security fixes for the following Stratacat release line.

| Stratacat | Firefox baseline | Security updates |
| --- | --- | --- |
| 1.2.x | Firefox ESR 153 | Supported |
| 1.1.x | Firefox ESR 153 | Upgrade to 1.2.x |
| 1.0.x | Firefox ESR 153 | Upgrade to 1.2.x |

## Automated upstream security tracking

Stratacat tracks upstream browser vulnerabilities continuously through a tiered zero-trust automation pipeline:

- **Day-0 Firefox ESR releases (Tier 1: Cryptographically Verified):** Polled daily from Mozilla `product-details` and verified offline against Mozilla's pinned Release Engineering PGP key (`config/mozilla-release.asc`, primary fingerprint `14F2 6682 D091 6CDD 81E3 7B6D 61B7 B526 D98F 0353`) before opening an update pull request with MFSA CVE summaries, automatic pruning of upstreamed `patches/backports/`, and a zero-fuzz `apply-patches.sh --check` run.
- **Bundled extensions (Tier 1 — Signed AMO):** `uBlock Origin` and `LocalCDN` updates are verified via Mozilla AMO API v5 (`https://addons.mozilla.org` + SHA-256) and opened as reviewed PRs.
- **Out-of-band Rapid-Release CVEs & downstream forks (Tier 2 — Zero-Trust Triage):** Daily harvesters watch Mozilla Rapid-Release advisories (`mozilla/foundation-security-advisories`), Tor BaseBrowser, Konform Browser, LibreWolf, and Mullvad Browser. Third-party fork patches are **never** auto-merged; only official `critical`/`high` commits fetched directly from `mozilla-firefox/firefox` that apply cleanly at `--fuzz=0` may stage Draft PRs for human review.
- **Dependency & patch integrity scans:** Dependabot monitors Go module and GitHub Actions dependencies weekly, and a weekly workflow runs `OSV-Scanner`, `govulncheck` (on current stable Go), and zero-fuzz `apply-patches.sh --check` verification.

## Reporting a vulnerability

Report suspected vulnerabilities in Stratacat privately. Examples include VPN fail-closed leaks, isolation escapes between profiles or contexts, and permission enforcement bugs in the agent MCP server.

Submit your report through Stratacat’s private GitHub advisory form. [Report a vulnerability privately](https://github.com/masterhej/stratacat/security/advisories/new)

If the form is unavailable, use the project contact to request a private reporting channel and share details after that channel is established. [CYBER FRACTURE](https://cyberfracture.com)

Include the affected Stratacat version, operating system, component, conditions under which you observed the issue, and potential impact. Redact credentials, VPN private keys, and personal data from any logs or attachments.

Keep vulnerability details in the private report while maintainers investigate and coordinate a fix. Coordinate publication with the maintainers through the advisory.
