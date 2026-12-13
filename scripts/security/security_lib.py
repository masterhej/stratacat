#!/usr/bin/env python3
"""Shared zero-dependency security automation utilities for Stratacat.

All network, cryptographic, patch-pruning, and feed-parsing logic uses Python's
standard library plus system `gpg` and `git`, minimizing supply-chain surface.
"""

from __future__ import annotations

import fnmatch
import hashlib
import json
import os
import pathlib
import re
import shutil
import subprocess
import tempfile
import time
import tomllib
import urllib.error
import urllib.parse
import urllib.request
from typing import Any

USER_AGENT = "Stratacat-Security-Automation/1.2 (+https://github.com/masterhej/stratacat)"
SHA256_RE = re.compile(r"^[0-9a-f]{64}$")
MFSA_NUM_RE = re.compile(r"mfsa(\d{4})-(\d+)\.yml$")
VERSION_RE = re.compile(r"^(\d+)\.(\d+)(?:\.(\d+))?(?:esr)?$")


def http_get_bytes(url: str, *, timeout: int = 30, retries: int = 3, accept: str | None = None) -> bytes:
    parsed = urllib.parse.urlparse(url)
    if parsed.scheme != "https":
        raise ValueError(f"Refusing non-HTTPS URL: {url}")
    headers = {"User-Agent": USER_AGENT}
    if accept:
        headers["Accept"] = accept
    gh_token = os.environ.get("GITHUB_TOKEN") or os.environ.get("GH_TOKEN")
    if gh_token and parsed.hostname == "api.github.com":
        headers["Authorization"] = f"Bearer {gh_token}"

    last_err: Exception | None = None
    for attempt in range(retries):
        req = urllib.request.Request(url, headers=headers)
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                return resp.read()
        except urllib.error.HTTPError as err:
            last_err = err
            if err.code in (400, 401, 403, 404, 410, 422):
                raise
        except (urllib.error.URLError, TimeoutError, OSError) as err:
            last_err = err
        if attempt + 1 < retries:
            time.sleep(1.5 * (attempt + 1))
    assert last_err is not None
    raise last_err


def http_get_json(url: str, *, timeout: int = 30, retries: int = 3) -> Any:
    raw = http_get_bytes(url, timeout=timeout, retries=retries, accept="application/json")
    return json.loads(raw.decode("utf-8"))


def http_get_text(url: str, *, timeout: int = 30, retries: int = 3) -> str:
    return http_get_bytes(url, timeout=timeout, retries=retries).decode("utf-8", errors="replace")


def load_sources_config(path: pathlib.Path) -> dict[str, Any]:
    return tomllib.loads(path.read_text(encoding="utf-8"))


def parse_upstream_lock(path: pathlib.Path) -> dict[str, str]:
    data: dict[str, str] = {}
    for raw in path.read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        key = key.strip()
        value = value.strip()
        if len(value) >= 2 and value[0] == value[-1] and value[0] in ('"', "'"):
            value = value[1:-1]
        data[key] = value
    return data


def update_upstream_lock(path: pathlib.Path, updates: dict[str, str]) -> str:
    lines = path.read_text(encoding="utf-8").splitlines()
    out: list[str] = []
    seen: set[str] = set()
    for line in lines:
        stripped = line.strip()
        if stripped and not stripped.startswith("#") and "=" in stripped:
            key, old_val = line.split("=", 1)
            k = key.strip()
            if k in updates:
                seen.add(k)
                quoted = old_val.strip().startswith('"') and old_val.strip().endswith('"')
                new_val = f'"{updates[k]}"' if quoted else updates[k]
                out.append(f"{k}={new_val}")
                continue
        out.append(line)
    for k, v in updates.items():
        if k not in seen:
            out.append(f"{k}={v}")
    rendered = "\n".join(out) + "\n"
    path.write_text(rendered, encoding="utf-8")
    return rendered


def parse_version_tuple(version: str) -> tuple[int, int, int]:
    m = VERSION_RE.match(version.strip())
    if not m:
        raise ValueError(f"Unrecognized Firefox version string: {version!r}")
    return (int(m.group(1)), int(m.group(2)), int(m.group(3) or "0"))


def same_esr_major(candidate: str, current: str) -> bool:
    return parse_version_tuple(candidate)[0] == parse_version_tuple(current)[0]


def is_newer_version(candidate: str, current: str) -> bool:
    return parse_version_tuple(candidate) > parse_version_tuple(current)


def extract_sha256_for_tarball(sums_text: str, rel_path: str) -> str:
    for line in sums_text.splitlines():
        parts = line.strip().split()
        if len(parts) >= 2 and parts[1].lstrip("*") == rel_path:
            digest = parts[0].lower()
            if not SHA256_RE.match(digest):
                raise ValueError(f"Malformed SHA-256 digest for {rel_path}: {digest!r}")
            return digest
    raise ValueError(f"Entry {rel_path!r} not found in SHA256SUMS")


def verify_mozilla_pgp_signature(
    sums_bytes: bytes,
    asc_bytes: bytes,
    key_path: pathlib.Path,
    expected_primary_fpr: str,
) -> dict[str, str]:
    """Verify Mozilla's detached PGP signature offline against the pinned key."""
    expected_fpr = expected_primary_fpr.replace(" ", "").upper()
    if not re.fullmatch(r"[0-9A-F]{40}", expected_fpr):
        raise ValueError(f"Invalid expected PGP fingerprint: {expected_primary_fpr!r}")
    if not key_path.is_file():
        raise FileNotFoundError(f"Pinned PGP key not found: {key_path}")

    with tempfile.TemporaryDirectory(prefix="stratacat-gpg-") as tmpdir:
        tmp = pathlib.Path(tmpdir)
        gnupghome = tmp / "gnupg"
        gnupghome.mkdir(mode=0o700)
        env = {**os.environ, "GNUPGHOME": str(gnupghome), "LC_ALL": "C"}

        imp = subprocess.run(
            ["gpg", "--batch", "--no-tty", "--import", str(key_path)],
            env=env,
            capture_output=True,
            text=True,
        )
        if imp.returncode != 0:
            raise RuntimeError(f"Failed to import pinned Mozilla PGP key: {imp.stderr.strip()}")

        listed = subprocess.run(
            ["gpg", "--batch", "--no-tty", "--with-colons", "--list-keys"],
            env=env,
            capture_output=True,
            text=True,
            check=True,
        )
        primary_fpr = ""
        for row in listed.stdout.splitlines():
            cols = row.split(":")
            if cols and cols[0] == "fpr":
                primary_fpr = cols[9].upper()
                break
        if primary_fpr != expected_fpr:
            raise RuntimeError(
                f"Pinned key fingerprint mismatch: got {primary_fpr!r}, expected {expected_fpr!r}"
            )

        sums_file = tmp / "SHA256SUMS"
        asc_file = tmp / "SHA256SUMS.asc"
        sums_file.write_bytes(sums_bytes)
        asc_file.write_bytes(asc_bytes)

        ver = subprocess.run(
            ["gpg", "--batch", "--no-tty", "--status-fd", "1", "--verify", str(asc_file), str(sums_file)],
            env=env,
            capture_output=True,
            text=True,
        )
        if ver.returncode != 0:
            raise RuntimeError(f"Mozilla PGP verification FAILED (rc={ver.returncode}): {ver.stderr.strip()}")

        goodsig = False
        validsig_primary = ""
        validsig_subkey = ""
        for line in ver.stdout.splitlines():
            if line.startswith("[GNUPG:] GOODSIG "):
                goodsig = True
            elif line.startswith("[GNUPG:] VALIDSIG "):
                fields = line.split()
                if len(fields) >= 12:
                    validsig_subkey = fields[2].upper()
                    validsig_primary = fields[11].upper()
            elif line.startswith(("[GNUPG:] BADSIG", "[GNUPG:] EXPSIG", "[GNUPG:] EXPKEYSIG", "[GNUPG:] REVKEYSIG")):
                raise RuntimeError(f"Rejected Mozilla PGP signature status: {line}")

        if not goodsig or validsig_primary != expected_fpr:
            raise RuntimeError(
                f"PGP signature did not validate against pinned Mozilla primary key "
                f"(goodsig={goodsig}, primary={validsig_primary!r}, expected={expected_fpr!r})"
            )
        return {
            "primary_fingerprint": validsig_primary,
            "signing_subkey": validsig_subkey,
            "status": "verified",
        }


def parse_mfsa_yaml(text: str, filename: str = "") -> dict[str, Any]:
    """Parse Mozilla Foundation Security Advisory YAML with stdlib only."""
    result: dict[str, Any] = {
        "id": pathlib.Path(filename).stem.upper() if filename else "",
        "filename": filename,
        "announced": "",
        "impact": "",
        "title": "",
        "fixed_in": [],
        "advisories": [],
    }
    in_fixed_in = False
    in_advisories = False
    current_adv: dict[str, Any] | None = None
    in_bugs = False

    def unquote(val: str) -> str:
        val = val.strip()
        if len(val) >= 2 and val[0] == val[-1] and val[0] in ("'", '"'):
            return val[1:-1]
        return val

    for raw in text.splitlines():
        if not raw.strip() or raw.lstrip().startswith("#"):
            continue
        indent = len(raw) - len(raw.lstrip(" "))
        stripped = raw.strip()

        if in_fixed_in and stripped.startswith("- "):
            result["fixed_in"].append(unquote(stripped[2:]))
            continue

        if indent == 0:
            in_fixed_in = False
            in_advisories = False
            in_bugs = False
            if current_adv is not None:
                result["advisories"].append(current_adv)
                current_adv = None
            if stripped.startswith("announced:"):
                result["announced"] = unquote(stripped.split(":", 1)[1])
            elif stripped.startswith("impact:"):
                result["impact"] = unquote(stripped.split(":", 1)[1]).lower()
            elif stripped.startswith("title:"):
                result["title"] = unquote(stripped.split(":", 1)[1])
            elif stripped == "fixed_in:":
                in_fixed_in = True
            elif stripped == "advisories:":
                in_advisories = True
            continue

        if in_advisories:
            if indent == 2 and stripped.endswith(":"):
                if current_adv is not None:
                    result["advisories"].append(current_adv)
                in_bugs = False
                current_adv = {
                    "cve": stripped[:-1].strip(),
                    "title": "",
                    "impact": result["impact"],
                    "reporter": "",
                    "bugs": [],
                }
            elif current_adv is not None:
                if indent == 4:
                    in_bugs = False
                    if stripped.startswith("title:"):
                        current_adv["title"] = unquote(stripped.split(":", 1)[1])
                    elif stripped.startswith("impact:"):
                        current_adv["impact"] = unquote(stripped.split(":", 1)[1]).lower()
                    elif stripped.startswith("reporter:"):
                        current_adv["reporter"] = unquote(stripped.split(":", 1)[1])
                    elif stripped == "bugs:":
                        in_bugs = True
                elif in_bugs and stripped.startswith("- url:"):
                    bug_raw = unquote(stripped.split(":", 1)[1])
                    m = re.search(r"(\d+)", bug_raw)
                    if m:
                        current_adv["bugs"].append(m.group(1))
                elif in_bugs and stripped.startswith("url:"):
                    bug_raw = unquote(stripped.split(":", 1)[1])
                    m = re.search(r"(\d+)", bug_raw)
                    if m:
                        current_adv["bugs"].append(m.group(1))

    if current_adv is not None:
        result["advisories"].append(current_adv)
    return result


def mfsa_sort_key(filename: str) -> tuple[int, int]:
    m = MFSA_NUM_RE.search(filename)
    if not m:
        return (0, 0)
    return (int(m.group(1)), int(m.group(2)))


def parse_series(series_path: pathlib.Path) -> list[str]:
    entries: list[str] = []
    for raw in series_path.read_text(encoding="utf-8").splitlines():
        line = raw.split("#", 1)[0].strip()
        if line:
            entries.append(line)
    return entries


def remove_from_series(series_path: pathlib.Path, to_remove: set[str]) -> None:
    if not to_remove:
        return
    kept: list[str] = []
    for raw in series_path.read_text(encoding="utf-8").splitlines():
        stripped = raw.split("#", 1)[0].strip()
        if stripped and stripped in to_remove:
            continue
        kept.append(raw)
    series_path.write_text("\n".join(kept).rstrip("\n") + "\n", encoding="utf-8")


def parse_backport_headers(patch_path: pathlib.Path) -> dict[str, Any]:
    info: dict[str, Any] = {"bugs": [], "cves": [], "origin": "", "summary": "", "source": ""}
    for raw in patch_path.read_text(encoding="utf-8", errors="replace").splitlines()[:25]:
        if raw.startswith("diff --git") or raw.startswith("--- "):
            break
        if not raw.startswith("# Stratacat-Backport-"):
            continue
        if ":" not in raw:
            continue
        key, val = raw.split(":", 1)
        val = val.strip()
        if key == "# Stratacat-Backport-Bug":
            info["bugs"].extend(re.findall(r"\d+", val))
        elif key == "# Stratacat-Backport-CVE":
            info["cves"].extend(re.findall(r"CVE-\d+-\d+", val, re.I))
        elif key == "# Stratacat-Backport-Origin":
            info["origin"] = val
        elif key == "# Stratacat-Backport-Summary":
            info["summary"] = val
        elif key == "# Stratacat-Backport-Source":
            info["source"] = val
    return info


def collect_tracked_backport_bugs(patches_dir: pathlib.Path, series_path: pathlib.Path) -> set[str]:
    bugs: set[str] = set()
    for rel in parse_series(series_path):
        if rel.startswith("backports/"):
            p = patches_dir / rel
            if p.is_file():
                bugs.update(parse_backport_headers(p)["bugs"])
                bugs.update(re.findall(r"bug(\d+)", p.name, re.I))
    return bugs


def validate_amo_download(url: str, hash_value: str, allowed_hosts: list[str]) -> tuple[str, str]:
    parsed = urllib.parse.urlparse(url)
    if parsed.scheme != "https" or parsed.hostname not in allowed_hosts:
        raise ValueError(f"Rejected untrusted AMO download URL: {url!r}")
    if not parsed.path.endswith(".xpi"):
        raise ValueError(f"Expected .xpi download URL, got: {url!r}")
    digest = hash_value.strip().lower()
    if digest.startswith("sha256:"):
        digest = digest[len("sha256:") :]
    if not SHA256_RE.match(digest):
        raise ValueError(f"Invalid SHA-256 hash from AMO API: {hash_value!r}")
    return url, digest


def sha256_file(path: pathlib.Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def matches_any_glob(text: str, patterns: list[str]) -> bool:
    low = text.lower()
    return any(fnmatch.fnmatch(low, pat.lower()) for pat in patterns)


def prune_landed_backports(
    extracted_tree: pathlib.Path,
    patches_dir: pathlib.Path,
    series_path: pathlib.Path,
    *,
    dry_run: bool = False,
) -> list[dict[str, Any]]:
    """Detect patches/backports/*.patch already applied in extracted_tree via reverse check."""
    pruned: list[dict[str, Any]] = []
    env = {**os.environ, "GIT_CEILING_DIRECTORIES": str(extracted_tree.parent)}
    to_remove: set[str] = set()
    for rel in parse_series(series_path):
        if not rel.startswith("backports/"):
            continue
        patch_file = patches_dir / rel
        if not patch_file.is_file():
            continue
        rev = subprocess.run(
            ["git", "-C", str(extracted_tree), "apply", "--reverse", "--check", str(patch_file)],
            env=env,
            capture_output=True,
            text=True,
        )
        if rev.returncode == 0:
            meta = parse_backport_headers(patch_file)
            pruned.append({"patch": rel, "bugs": meta["bugs"], "summary": meta["summary"]})
            to_remove.add(rel)

    if to_remove and not dry_run:
        remove_from_series(series_path, to_remove)
        for rel in to_remove:
            (patches_dir / rel).unlink(missing_ok=True)
    return pruned


def dry_run_patch_series(
    extracted_tree: pathlib.Path,
    patches_dir: pathlib.Path,
    series_path: pathlib.Path,
    *,
    skip_patches: set[str] | None = None,
) -> dict[str, Any]:
    """Apply all patches in series onto a temporary copy of extracted_tree at fuzz=0."""
    skip = skip_patches or set()
    entries = [p for p in parse_series(series_path) if p not in skip]
    results: list[dict[str, Any]] = []
    failed: list[dict[str, Any]] = []

    with tempfile.TemporaryDirectory(prefix="stratacat-apply-") as tmpdir:
        work = pathlib.Path(tmpdir) / "tree"
        shutil.copytree(extracted_tree, work, symlinks=True)
        env = {**os.environ, "GIT_CEILING_DIRECTORIES": tmpdir}
        for rel in entries:
            patch_file = patches_dir / rel
            proc = subprocess.run(
                ["git", "-C", str(work), "apply", "--", str(patch_file)],
                env=env,
                capture_output=True,
                text=True,
            )
            ok = proc.returncode == 0
            entry = {
                "patch": rel,
                "ok": ok,
                "error": proc.stderr.strip()[:2000] if not ok else "",
            }
            results.append(entry)
            if not ok:
                failed.append(entry)

    return {
        "all_clean": len(failed) == 0,
        "total": len(results),
        "passed": len(results) - len(failed),
        "failed_count": len(failed),
        "failed": failed,
        "results": results,
    }
