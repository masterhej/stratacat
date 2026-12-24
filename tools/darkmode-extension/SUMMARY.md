# AMO Listing Copy (Ready to Paste)

## Summary (Plaintext, 198 / 250 characters)

```text
Perceptual OKLCH dark mode from Stratacat Browser. Darkens sites cleanly while preserving accents, with instant live sliders, dark-site auto-skip, per-site rules, and zero telemetry or dependencies.
```

## Description (AMO Markdown)

```markdown
**Perceptual OKLCH dark mode, extracted straight from Stratacat Browser.**

Most dark mode extensions either wash pages out with a heavy inversion filter or ship large bundles that break modern layouts. **Stratacat Dark Mode** brings Stratacat Browser's OKLCH Dynamic color engine to standard Firefox in a zero-dependency, lightweight add-on that preserves brand accents, elevates surfaces naturally, keeps text crisp and readable, and stays strictly local.

**Highlights**

- **Perceptual OKLCH Dynamic Engine:** Rewrites stylesheets, CSS variables (including Tailwind RGB triplets and cross-scope Shadow DOM / inline variable aliases), gradients, inline `style` rules, legacy HTML color attributes (`bgcolor`, `bordercolor`, `font` colors), and monochrome SVG icons while preserving saturated accents and media.
- **Instant Live Tuning:** Compiles stylesheets once into a Template IR so adjusting **Brightness**, **Contrast**, **Sepia**, **Grayscale**, or **Image brightness** updates pages in milliseconds without re-parsing CSS.
- **Five Curated Surfaces + Custom Colors:** Switch between **Midnight**, **Obsidian**, **AMOLED**, **Slate**, **Warm**, or choose exact custom background and text colors.
- **Smart Auto-Skip & Filter Fallback:** Automatically skips sites that are already dark and falls back to fast **Filter** mode on extreme (>25,000 color slot) pages.
- **Per-Site Rules, Hotkey & Backups:** Dynamic Midnight is enabled globally by default with one-click per-site overrides, `Alt+Shift+D` toggling, searchable rule management, and deterministic offline JSON export/import.

**Privacy & Security**

- **Zero Telemetry, Zero Tracking:** Declares no data collection (`none`). No analytics, no crash reports, no remote configs, and no third-party servers.
- **100% Local & Zero Dependencies:** Built with zero external packages; all preferences and site rules stay in local browser storage.
- **Clean Native Injection:** Applies dark layers via Firefox's native `tabs.insertCSS` (`user` and `author` origins) instead of littering the page DOM with injected elements.
- **Cookie-less Cross-Origin CSS Fetching:** Fetches CORS-restricted stylesheets with `credentials: "omit"` (never attaching cookies or auth headers), enforces strict `http:`/`https:` checks, rejects HTML responses, caps size at 2 MiB with a 5-second timeout, and strips external `url()` / `image-set()` resource references before re-injection.

> *Firefox note:* This add-on brings Stratacat's complete OKLCH Dynamic and Filter engines to regular Firefox. Deep Gecko C++ capabilities that require custom browser patches (such as C++ Resist Fingerprinting paint-time darkening that hides dark styles from `getComputedStyle()`, per-site `Native` color-scheme spoofing, and closed Shadow DOM inspection) remain exclusive to Stratacat Browser.
```
