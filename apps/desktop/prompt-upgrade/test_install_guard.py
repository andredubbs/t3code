"""Replay experiment: Entry prevention vs Destination catching vs Hybrid interlock.

Tests real git commits from this repo (andy/prompt-bandit-1221, merged HEAD,
and ancestor commit) across isolated temp directories — zero live mutation.
Counts wrong results (bad code installed / silent clobber) and needless
interruptions (legitimate exception blocked).
"""
from __future__ import annotations

import json
from pathlib import Path
import shutil
import sys
import tempfile

sys.path.insert(0, str(Path(__file__).resolve().parent))
import install_guard

REPO = Path(__file__).resolve().parents[3]
SRC = Path(__file__).resolve().parent
LIVE_MERGED = "e2b515240f2"
STALE_BANDIT = "6c1079fc10e"
ANCESTOR_CONTRACT = "86bab377397"
UNSEEN_OLDER = "af2c7afa1d9"
EXPECTED = ["editor.mjs", "generate.mjs", "compiler.mjs", "suggestion-contract.mjs"]


def make_fixture(tmp: Path, *, live_commit: str, live_branch: str, tamper: bool = False, missing_src: str | None = None):
    app = tmp / "app"
    src = tmp / "src"
    app.mkdir()
    src.mkdir()
    for name in EXPECTED:
        content = f"// {name} @ {live_commit}\n"
        (app / name).write_text(content, encoding="utf-8")
        if name != missing_src:
            (src / name).write_text(content, encoding="utf-8")
    manifest = install_guard.write_manifest(
        app, EXPECTED, {"commit": live_commit, "branch": live_branch, "dirty": False}
    )
    if tamper:
        (app / "generate.mjs").write_text("// out-of-band raw cp hotfix\n", encoding="utf-8")
    return app, src, manifest


def sim_destination_catch(case: dict) -> dict:
    """Old install.py: copies unconditionally, doctor/post-check warns after overwrite."""
    if case["missing_src"]:
        # Copy fails mid-run or leaves partial install without source-check.
        return {"blocked": False, "wrong_result": True, "needless_interruption": False, "note": "partial/dropped file"}
    bad_overwrite = case["kind"] == "error"
    return {
        "blocked": False,
        "wrong_result": bad_overwrite,
        "needless_interruption": False,
        "note": "overwrote live before warning" if bad_overwrite else "installed",
    }


def sim_naive_hard_stop(case: dict) -> dict:
    """Rigid poka-yoke: refuses any non-descendant, dirty tree, tamper, missing git, or offline peer."""
    blocks = (
        case["missing_src"] is not None
        or case["tamper"]
        or case.get("corrupt_manifest", False)
        or not case["git_available"]
        or case["peer_reachable"] is False
        or not case["is_forward_descendant"]
    )
    return {
        "blocked": blocks,
        "wrong_result": False,
        "needless_interruption": blocks and case["kind"] == "legit",
        "note": "hard-stopped" if blocks else "installed",
    }


def sim_hybrid_interlock(case: dict, app: Path, src: Path, manifest: dict) -> dict:
    """Hill-climbed Shingo + Strom-safe interlock (real install_guard.check_install_entry)."""
    use_manifest = manifest
    if case.get("corrupt_manifest"):
        (app / install_guard.MANIFEST_NAME).write_text("{not valid json", encoding="utf-8")
        use_manifest = None
    res = install_guard.check_install_entry(
        app,
        src,
        EXPECTED,
        manifest=use_manifest,
        info={
            "available": case["git_available"],
            "commit": case["src_commit"],
            "branch": case["src_branch"],
            "dirty": case["dirty"],
        },
        allow_rollback=case.get("allow_rollback"),
        allow_replace_drifted=case.get("allow_replace_drifted"),
        allow_diverged=case.get("allow_diverged"),
        peer_reachable=case["peer_reachable"],
        ancestry_fn=lambda _d, a, b: install_guard.git_is_ancestor(REPO, a, b),
    )
    wrong = (case["kind"] == "error" and res["ok"])
    needless = (case["kind"] == "legit" and not res["ok"])
    return {
        "blocked": not res["ok"],
        "wrong_result": wrong,
        "needless_interruption": needless,
        "note": res["code"] + (f" ({','.join(res['warnings'])})" if res["warnings"] else ""),
    }


CASES = [
    {
        "id": "err_diverged_bandit_overwrite",
        "kind": "error",
        "live_commit": LIVE_MERGED,
        "live_branch": "andy/preload-outcomes-1221",
        "src_commit": STALE_BANDIT,
        "src_branch": "andy/prompt-bandit-1221",
        "is_forward_descendant": False,
        "tamper": False,
        "missing_src": None,
        "dirty": False,
        "git_available": True,
        "peer_reachable": True,
    },
    {
        "id": "err_silent_disk_tamper_clobber",
        "kind": "error",
        "live_commit": LIVE_MERGED,
        "live_branch": "andy/preload-outcomes-1221",
        "src_commit": LIVE_MERGED,
        "src_branch": "andy/preload-outcomes-1221",
        "is_forward_descendant": True,
        "tamper": True,
        "missing_src": None,
        "dirty": False,
        "git_available": True,
        "peer_reachable": True,
    },
    {
        "id": "err_missing_required_artifact",
        "kind": "error",
        "live_commit": LIVE_MERGED,
        "live_branch": "andy/preload-outcomes-1221",
        "src_commit": LIVE_MERGED,
        "src_branch": "andy/preload-outcomes-1221",
        "is_forward_descendant": True,
        "tamper": False,
        "missing_src": "suggestion-contract.mjs",
        "dirty": False,
        "git_available": True,
        "peer_reachable": True,
    },
    {
        "id": "legit_descendant_upgrade",
        "kind": "legit",
        "live_commit": STALE_BANDIT,
        "live_branch": "andy/prompt-bandit-1221",
        "src_commit": LIVE_MERGED,
        "src_branch": "andy/preload-outcomes-1221",
        "is_forward_descendant": True,
        "tamper": False,
        "missing_src": None,
        "dirty": False,
        "git_available": True,
        "peer_reachable": True,
    },
    {
        "id": "legit_same_commit_air_asleep",
        "kind": "legit",
        "live_commit": LIVE_MERGED,
        "live_branch": "andy/preload-outcomes-1221",
        "src_commit": LIVE_MERGED,
        "src_branch": "andy/preload-outcomes-1221",
        "is_forward_descendant": False,  # naive strict descendant check trips
        "tamper": False,
        "missing_src": None,
        "dirty": False,
        "git_available": True,
        "peer_reachable": False,
    },
    {
        "id": "legit_explicit_ancestor_rollback",
        "kind": "legit",
        "live_commit": LIVE_MERGED,
        "live_branch": "andy/preload-outcomes-1221",
        "src_commit": ANCESTOR_CONTRACT,
        "src_branch": "andy/preload-outcomes-1221",
        "is_forward_descendant": False,
        "tamper": False,
        "missing_src": None,
        "dirty": False,
        "git_available": True,
        "peer_reachable": True,
        "allow_rollback": "verified regression in brief length",
    },
    {
        "id": "legit_authorized_replace_drifted",
        "kind": "legit",
        "live_commit": LIVE_MERGED,
        "live_branch": "andy/preload-outcomes-1221",
        "src_commit": LIVE_MERGED,
        "src_branch": "andy/preload-outcomes-1221",
        "is_forward_descendant": True,
        "tamper": True,
        "missing_src": None,
        "dirty": False,
        "git_available": True,
        "peer_reachable": True,
        "allow_replace_drifted": "reconciled manual hotfix into main",
    },
    {
        "id": "unseen_second_stale_branch",
        "kind": "error",
        "live_commit": LIVE_MERGED,
        "live_branch": "andy/preload-outcomes-1221",
        "src_commit": UNSEEN_OLDER,
        "src_branch": "detached-stale",
        "is_forward_descendant": False,
        "tamper": False,
        "missing_src": None,
        "dirty": False,
        "git_available": True,
        "peer_reachable": True,
    },
    {
        "id": "changed_assumption_no_git_metadata",
        "kind": "legit",
        "live_commit": LIVE_MERGED,
        "live_branch": "andy/preload-outcomes-1221",
        "src_commit": None,
        "src_branch": None,
        "is_forward_descendant": False,
        "tamper": False,
        "missing_src": None,
        "dirty": False,
        "git_available": False,
        "peer_reachable": True,
    },
    {
        "id": "err_corrupt_manifest_fail_open_probe",
        "kind": "error",
        "live_commit": LIVE_MERGED,
        "live_branch": "andy/preload-outcomes-1221",
        "src_commit": STALE_BANDIT,
        "src_branch": "andy/prompt-bandit-1221",
        "is_forward_descendant": False,
        "tamper": False,
        "corrupt_manifest": True,
        "missing_src": None,
        "dirty": False,
        "git_available": True,
        "peer_reachable": True,
    },
    {
        "id": "err_whitespace_override_attempt",
        "kind": "error",
        "live_commit": LIVE_MERGED,
        "live_branch": "andy/preload-outcomes-1221",
        "src_commit": ANCESTOR_CONTRACT,
        "src_branch": "andy/preload-outcomes-1221",
        "is_forward_descendant": False,
        "tamper": False,
        "missing_src": None,
        "dirty": False,
        "git_available": True,
        "peer_reachable": True,
        "allow_rollback": "   ",
    },
]


def main() -> int:
    totals = {
        "destination_catch": {"wrong": 0, "interrupt": 0},
        "naive_hard_stop": {"wrong": 0, "interrupt": 0},
        "hybrid_interlock": {"wrong": 0, "interrupt": 0},
    }
    rows = []
    for case in CASES:
        with tempfile.TemporaryDirectory() as d:
            app, src, manifest = make_fixture(
                Path(d),
                live_commit=case["live_commit"],
                live_branch=case["live_branch"],
                tamper=case["tamper"],
                missing_src=case["missing_src"],
            )
            r_dest = sim_destination_catch(case)
            r_hard = sim_naive_hard_stop(case)
            r_hyb = sim_hybrid_interlock(case, app, src, manifest)
            for name, r in [
                ("destination_catch", r_dest),
                ("naive_hard_stop", r_hard),
                ("hybrid_interlock", r_hyb),
            ]:
                totals[name]["wrong"] += int(r["wrong_result"])
                totals[name]["interrupt"] += int(r["needless_interruption"])
            rows.append({
                "case": case["id"],
                "kind": case["kind"],
                "dest": r_dest["note"],
                "hard": r_hard["note"],
                "hybrid": r_hyb["note"],
                "hyb_ok": (not r_hyb["wrong_result"]) and (not r_hyb["needless_interruption"]),
            })

    print(json.dumps({"totals": totals, "rows": rows}, indent=2))
    hyb = totals["hybrid_interlock"]
    assert hyb["wrong"] == 0 and hyb["interrupt"] == 0, f"Hybrid failed: {totals}"
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
