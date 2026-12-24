# Stratacat Dark Mode for Firefox

Stratacat Dark Mode is a zero-dependency Firefox WebExtension that packages Stratacat's OKLCH Dynamic and Filter dark mode engine for ordinary Firefox installations. It provides global defaults, per-site overrides, surface tone presets, color tuning, image dimming, automatic skipping for sites that are already dark, and JSON backup or restore.

## Features

- Dynamic mode rewrites page colors with Stratacat's OKLCH color pipeline.
- Filter mode provides a fast inversion-based fallback for complex or overflowing pages.
- Five surface tone presets plus custom background and text colors.
- Brightness, contrast, sepia, grayscale, and image brightness controls.
- Per-site rules that override the global default.
- Automatic detection and skipping of pages that already appear dark.
- Export and import of deterministic JSON settings backups.
- `Alt+Shift+D` toggles dark mode for the current site.

## Build

Run the deterministic build from the repository root:

```sh
node tools/darkmode-extension/build.mjs
```

The unpacked extension is written to `dist/darkmode-extension/unpacked/`, and the installable package is written to `dist/stratacat-darkmode-<version>.xpi`. The build uses only Node.js built-in modules.

## Load temporarily in Firefox

1. Open `about:debugging` in Firefox.
2. Choose **This Firefox**.
3. Choose **Load Temporary Add-on**.
4. Select `dist/darkmode-extension/unpacked/manifest.json`.

Temporary extensions are removed when Firefox restarts. This method is best for development because changes can be reloaded from the same debugging page.

## Install an unsigned package

Standard Firefox Release and Beta normally require signed extensions. Firefox ESR, Firefox Developer Edition, and LibreWolf can install unsigned packages when signature enforcement is explicitly disabled:

1. Open `about:config`.
2. Set `xpinstall.signatures.required` to `false`.
3. Open the `.xpi` file with Firefox or drag it into a Firefox window.

Only disable signature checks on a browser profile used for trusted local development or controlled deployment. LibreWolf and some enterprise builds may already use different signing policies.

## Sign for AMO distribution

Use Mozilla's `web-ext` tool with AMO API credentials supplied through your local signing environment:

```sh
web-ext sign \
  --source-dir dist/darkmode-extension/unpacked \
  --artifacts-dir dist
```

Do not store API keys in the repository. Mozilla's signing documentation explains the supported credential environment variables and self-distribution workflow.

## Firefox compatibility note

The complete OKLCH Dynamic engine and Filter engine run in this standalone Firefox extension. Stratacat's Gecko C++ RFP-stealth paint mode and per-site `Native` color-scheme spoofing require Stratacat's browser integration and remain Stratacat-only. If an imported or synced rule contains `Native`, the extension treats it as Dynamic mode.

## Development

Source files live in `tools/darkmode-extension/src/`. Shared DOM construction and formatting helpers are in `tools/darkmode-extension/src/ui_shared.mjs`; the build converts them to the classic script form required by the MV2 extension pages.

Run the unit tests from the repository root:

```sh
node --test tools/darkmode-extension/tests/*.test.mjs
```

The extension has no runtime npm dependencies and does not collect telemetry or user data.
