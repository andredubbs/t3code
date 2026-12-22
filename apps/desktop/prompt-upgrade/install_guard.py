"""Source-inspection mistake-proofing for prompt-upgrade installs.

Prevents stale/diverged worktrees and out-of-band file edits from silently
overwriting a newer live install (Shingo's contact, fixed-value, and
motion-step checks), while keeping explicit, audited paths for legitimate
exceptions (idempotent reinstall, descendant upgrade, ancestor rollback, and
explicitly authorized replacement of drifted live files).
"""
from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
import subprocess
import time
from typing import Any

MANIFEST_NAME = "install-manifest.json"


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()


def git_info(repo_dir: Path) -> dict[str, Any]:
    """Read current git commit, branch, and repo root without mutating anything."""
    def run(*args: str) -> tuple[int, str]:
        p = subprocess.run(
            ["git", "-C", str(repo_dir), *args],
            capture_output=True,
            text=True,
        )
        return p.returncode, p.stdout.strip()

    rc_root, root = run("rev-parse", "--show-toplevel")
    if rc_root != 0 or not root:
        return {"available": False, "root": None, "commit": None, "branch": None, "dirty": None}
    rc_commit, commit = run("rev-parse", "HEAD")
    _, branch = run("rev-parse", "--abbrev-ref", "HEAD")
    rc_dirty, status_out = run("status", "--porcelain", "--", "apps/desktop/prompt-upgrade", "packages/shared/src")
    return {
        "available": rc_commit == 0 and bool(commit),
        "root": root,
        "commit": commit if rc_commit == 0 else None,
        "branch": branch or "HEAD",
        "dirty": bool(status_out) if rc_dirty == 0 else None,
    }


def git_is_ancestor(repo_dir: Path, older: str, newer: str) -> bool | None:
    """Return True if older is ancestor of newer, False if definitely not, None if unknown."""
    if not older or not newer:
        return None
    if older == newer:
        return True
    p = subprocess.run(
        ["git", "-C", str(repo_dir), "merge-base", "--is-ancestor", older, newer],
        capture_output=True,
        text=True,
    )
    if p.returncode == 0:
        return True
    if p.returncode == 1:
        return False
    return None


def load_manifest_state(app_dir: Path) -> tuple[str, dict[str, Any] | None]:
    """Return ('missing', None), ('ok', doc), or ('corrupt', None)."""
    path = app_dir / MANIFEST_NAME
    if not path.is_file():
        return "missing", None
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return "corrupt", None
    if not isinstance(data, dict) or not isinstance(data.get("files"), dict):
        return "corrupt", None
    return "ok", data


def load_manifest(app_dir: Path) -> dict[str, Any] | None:
    _, doc = load_manifest_state(app_dir)
    return doc


def detect_disk_drift(app_dir: Path, manifest: dict[str, Any]) -> list[str]:
    """Contact check: compare live disk SHA-256 hashes against recorded manifest."""
    expected = manifest.get("files")
    if not isinstance(expected, dict):
        return []
    drifted: list[str] = []
    for name, want_hash in sorted(expected.items()):
        p = app_dir / name
        if not p.is_file():
            drifted.append(f"missing:{name}")
        elif sha256_file(p) != want_hash:
            drifted.append(f"modified:{name}")
    return drifted


def check_install_entry(
    app_dir: Path,
    source_dir: Path,
    expected_files: list[str],
    *,
    manifest: dict[str, Any] | None = None,
    info: dict[str, Any] | None = None,
    allow_rollback: str | None = None,
    allow_replace_drifted: str | None = None,
    allow_diverged: str | None = None,
    peer_reachable: bool | None = None,
    ancestry_fn=git_is_ancestor,
) -> dict[str, Any]:
    """Evaluate all entry interlocks before touching a single installed file."""
    allow_rollback = (allow_rollback or "").strip() or None
    allow_replace_drifted = (allow_replace_drifted or "").strip() or None
    allow_diverged = (allow_diverged or "").strip() or None
    if manifest is not None:
        manifest_state, live = "ok", manifest
    else:
        manifest_state, live = load_manifest_state(app_dir)
    src = info if info is not None else git_info(source_dir)
    override_used: dict[str, str] | None = None
    warnings: list[str] = []

    if manifest_state == "corrupt":
        if allow_replace_drifted:
            override_used = {"kind": "replace_corrupt_manifest", "reason": allow_replace_drifted}
        else:
            return {
                "ok": False,
                "code": "corrupt_manifest",
                "reason": f"{MANIFEST_NAME} exists but is invalid or unreadable; refusing fail-open install.",
                "hint": "Inspect/restore the manifest or pass --allow-replace-drifted \"<reason>\".",
                "override": None,
                "warnings": warnings,
            }

    # 1. Fixed-value check: every expected source artifact must exist (no silent drops).
    missing_src = [name for name in expected_files if not (source_dir / name).is_file()]
    if missing_src:
        return {
            "ok": False,
            "code": "missing_expected_files",
            "reason": f"Missing required source artifact(s): {', '.join(missing_src)}",
            "hint": "Restore the missing file(s) before installing.",
            "override": None,
            "warnings": warnings,
        }

    # 2. Contact check: detect out-of-band modifications on disk (bypassed raw cp/rsync).
    if live is not None:
        drifted = detect_disk_drift(app_dir, live)
        if drifted:
            if allow_replace_drifted:
                override_used = {"kind": "replace_drifted", "reason": allow_replace_drifted}
            else:
                return {
                    "ok": False,
                    "code": "live_disk_drift",
                    "reason": f"Live files drifted outside install.py: {', '.join(drifted)}",
                    "hint": "Inspect/reconcile the live edits, or pass --allow-replace-drifted \"<reason>\".",
                    "drifted": drifted,
                    "override": None,
                    "warnings": warnings,
                }

    # 3. Motion-step (ancestry) check: block stale or diverged commits from clobbering live.
    if live and live.get("commit"):
        live_commit = str(live["commit"])
        live_branch = str(live.get("branch") or "unknown")
        if src.get("available") and src.get("commit"):
            new_commit = str(src["commit"])
            if new_commit != live_commit:
                forward = ancestry_fn(source_dir, live_commit, new_commit)
                if forward is True:
                    pass  # Normal descendant upgrade.
                elif forward is False:
                    backward = ancestry_fn(source_dir, new_commit, live_commit)
                    if backward is True and allow_rollback:
                        override_used = {
                            "kind": "rollback",
                            "reason": allow_rollback,
                            "fromCommit": live_commit,
                        }
                    elif allow_diverged:
                        override_used = {
                            "kind": "diverged",
                            "reason": allow_diverged,
                            "fromCommit": live_commit,
                        }
                    else:
                        kind = "stale_ancestor" if backward is True else "diverged_branch"
                        hint = (
                            f"Pass --allow-rollback \"<reason>\" to roll back intentionally to {new_commit[:11]}."
                            if backward is True
                            else f"Merge {live_commit[:11]} ({live_branch}) into {src.get('branch')} first, or pass --allow-diverged \"<reason>\"."
                        )
                        return {
                            "ok": False,
                            "code": kind,
                            "reason": f"Source {new_commit[:11]} ({src.get('branch')}) does not descend from live {live_commit[:11]} ({live_branch}).",
                            "hint": hint,
                            "liveCommit": live_commit,
                            "sourceCommit": new_commit,
                            "override": None,
                            "warnings": warnings,
                        }
                else:
                    # Unknown ancestry (shallow clone / missing object): fail safe unless explicitly authorized.
                    if allow_diverged:
                        override_used = {
                            "kind": "unknown_ancestry",
                            "reason": allow_diverged,
                            "fromCommit": live_commit,
                        }
                    else:
                        return {
                            "ok": False,
                            "code": "ancestry_unknown",
                            "reason": f"Cannot verify whether {new_commit[:11]} descends from live {live_commit[:11]} (shallow/missing git history).",
                            "hint": "Fetch full history or pass --allow-diverged \"<reason>\" if verified manually.",
                            "override": None,
                            "warnings": warnings,
                        }
        else:
            # Changed assumption: no .git available (e.g., standalone bundle synced to Air).
            # Never lock out a valid sync; record a warning and verify disk hashes instead.
            warnings.append("no_git_metadata_verified_by_hashes_only")

    # Never lock out a local install because a peer Mac is asleep/unreachable.
    if peer_reachable is False:
        warnings.append("peer_unreachable_parity_pending")

    return {
        "ok": True,
        "code": "allowed",
        "reason": None,
        "override": override_used,
        "warnings": warnings,
        "peerParity": "pending" if peer_reachable is False else "ok",
    }


def write_manifest(
    app_dir: Path,
    installed_names: list[str],
    source_info: dict[str, Any],
    *,
    override: dict[str, str] | None = None,
    peer_parity: str = "ok",
) -> dict[str, Any]:
    """Atomically write install-manifest.json with exact file hashes and provenance."""
    files: dict[str, str] = {}
    for name in sorted(installed_names):
        p = app_dir / name
        if p.is_file():
            files[name] = sha256_file(p)
    doc = {
        "schemaVersion": 1,
        "installedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "host": os.uname().nodename,
        "commit": source_info.get("commit"),
        "branch": source_info.get("branch"),
        "dirty": source_info.get("dirty"),
        "fileCount": len(files),
        "files": files,
        "peerParity": peer_parity,
    }
    if override is not None:
        doc["override"] = override
    target = app_dir / MANIFEST_NAME
    tmp = app_dir / f"{MANIFEST_NAME}.new"
    tmp.write_text(json.dumps(doc, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    tmp.chmod(0o600)
    tmp.replace(target)
    return doc
