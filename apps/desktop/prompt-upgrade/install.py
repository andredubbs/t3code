"""Install the private prompt-upgrade editor and doctor on macOS (Pro or Air).

Usage:
  python3 install.py <managed-frontend-dir>   # attach to a managed customFrontend
  python3 install.py --standalone             # packaged T3 Code app mode
  python3 install.py --stage-only             # stage private files without changing any launch job
  python3 install.py --legacy-service         # explicitly maintain an older desktop's listener
  python3 install.py                          # auto-detect customFrontend from desktop-settings.json or standalone
"""
import json
import os
from pathlib import Path
import plistlib
import secrets
import shutil
import socket
import subprocess
import sys
import time

sys.path.insert(0, str(Path(__file__).resolve().parent))
import install_guard

os.umask(0o077)
home = Path.home()
root = home / ".local/share/t3-mods"
app = root / "prompt-upgrade"
bin_dir = home / ".local/bin"

def flag_value(name):
    if name in sys.argv[1:]:
        idx = sys.argv.index(name)
        if idx + 1 >= len(sys.argv):
            raise SystemExit(f"{name} requires a reason string")
        return sys.argv[idx + 1]
    return None

standalone = "--standalone" in sys.argv[1:]
stage_only = "--stage-only" in sys.argv[1:]
legacy_service = "--legacy-service" in sys.argv[1:]
allow_rollback = flag_value("--allow-rollback")
allow_replace_drifted = flag_value("--allow-replace-drifted")
allow_diverged = flag_value("--allow-diverged")
if stage_only and legacy_service:
    raise SystemExit("Choose either --stage-only or --legacy-service")
skip_indices = set()
for flag in ("--allow-rollback", "--allow-replace-drifted", "--allow-diverged"):
    if flag in sys.argv[1:]:
        i = sys.argv[1:].index(flag)
        skip_indices.add(i)
        skip_indices.add(i + 1)
positional = [a for i, a in enumerate(sys.argv[1:]) if i not in skip_indices and not a.startswith("--")]

if positional:
    frontend = Path(positional[0]).resolve(strict=True)
    if frontend.parent != (root / "frontends").resolve() or not (frontend / "index.html").is_file():
        raise SystemExit("Expected a managed desktop asset directory")
    selected = json.loads((home / ".t3/userdata/desktop-settings.json").read_text()).get("customFrontend") or {}
    if selected.get("directory") != str(frontend):
        raise SystemExit("Select this managed frontend in T3 before installation")
elif not standalone and not stage_only:
    settings_path = home / ".t3/userdata/desktop-settings.json"
    if settings_path.exists():
        selected = json.loads(settings_path.read_text()).get("customFrontend") or {}
        if selected.get("directory"):
            frontend = Path(selected["directory"]).resolve(strict=True)
            if frontend.parent != (root / "frontends").resolve() or not (frontend / "index.html").is_file():
                raise SystemExit("Expected a managed desktop asset directory")

# The live prompt writer has one owner: t3-train builds it from every handed-in module and locks it.
# Installing from a checkout would drop whatever that checkout does not have.
if (app / install_guard.MANIFEST_NAME).is_file() and not os.environ.get("T3_TRAIN_OWNER"):
    if "deny" in subprocess.run(["/bin/ls", "-le", str(app / install_guard.MANIFEST_NAME)],
                                capture_output=True, text=True).stdout:
        raise SystemExit(
            "The prompt writer is installed only by t3-train, from every handed-in change.\n"
            "Hand yours in, then ship it in minutes:\n"
            "  t3-train hand-in --id NAME --branch BRANCH --from CHECKOUT --description \"What it does\"\n"
            "  t3-train helper"
        )

root.mkdir(parents=True, mode=0o700, exist_ok=True)
app.mkdir(parents=True, mode=0o700, exist_ok=True)
source = Path(__file__).resolve().parent
shared_guard = source.parents[2] / "packages/shared/src/promptUpgradeGuard.js"
shared_contract = source.parents[2] / "packages/shared/src/suggestionContract.js"

files_to_copy = [
    (source / "editor.mjs", app / "editor.mjs"),
    (source / "local-offer.mjs", app / "local-offer.mjs"),
    (source / "offer-quality.mjs", app / "offer-quality.mjs"),
    (source / "outcome.mjs", app / "outcome.mjs"),
    (source / "evaluator.mjs", app / "evaluator.mjs"),
    (source / "optimizer.mjs", app / "optimizer.mjs"),
    (source / "compiler.mjs", app / "compiler.mjs"),
    (source / "meaning.mjs", app / "meaning.mjs"),
    (source / "generate.mjs", app / "generate.mjs"),
    (source / "directory.mjs", app / "directory.mjs"),
    (source / "scope.mjs", app / "scope.mjs"),
    (source / "limits.mjs", app / "limits.mjs"),
    (source / "frontend.mjs", app / "frontend.mjs"),
    (source / "doctor.mjs", app / "doctor.mjs"),
    (source / "regression-corpus.json", app / "regression-corpus.json"),
    (shared_guard, app / "client-guard.mjs"),
    (shared_contract, app / "suggestion-contract.mjs"),
    (source / "demand.mjs", app / "demand.mjs"),
]
# Source-inspection interlock: block stale/diverged branches, missing required
# artifacts, and silent clobbering of out-of-band live edits before copying anything.
expected_names = [src.name for src, _ in files_to_copy if src.parent == source]
source_info = install_guard.git_info(source)
entry = install_guard.check_install_entry(
    app,
    source,
    expected_names,
    info=source_info,
    allow_rollback=allow_rollback,
    allow_replace_drifted=allow_replace_drifted,
    allow_diverged=allow_diverged,
)
if not entry["ok"]:
    raise SystemExit(
        f"Install blocked [{entry['code']}]: {entry['reason']}\nHint: {entry['hint']}"
    )
for warning in entry.get("warnings", []):
    print(f"Note: {warning}", file=sys.stderr)
# Bundle the same TypeScript selectors the server uses, so the private
# launch agent needs no dependency on a particular source checkout at runtime.
preload_tmp = app / "preload.new.mjs"
subprocess.run([
    shutil.which("bun") or "/opt/homebrew/bin/bun", "build", "preload-entry.mjs",
    "--target=node", "--minify", "--outfile", str(preload_tmp),
], cwd=source, check=True)
def different(src, dst):
    return not dst.is_file() or src.read_bytes() != dst.read_bytes()

changed = different(preload_tmp, app / "preload.mjs")
if changed:
    preload_tmp.replace(app / "preload.mjs")
else:
    preload_tmp.unlink()
for src, dst in files_to_copy:
    if not different(src, dst):
        continue
    if dst.suffix == ".mjs" and dst.name != "doctor.mjs":
        changed = True
    tmp = dst.with_name(dst.name + ".new")
    shutil.copyfile(src, tmp)
    tmp.replace(dst)
(app / "doctor.mjs").chmod(0o700)
installed_names = sorted({dst.name for _, dst in files_to_copy} | {"preload.mjs"})
manifest = install_guard.write_manifest(
    app,
    installed_names,
    source_info,
    override=entry.get("override"),
    peer_parity=entry.get("peerParity", "ok"),
)
print(f"Wrote {install_guard.MANIFEST_NAME}: commit={(manifest['commit'] or 'none')[:11]} files={manifest['fileCount']}")

bin_dir.mkdir(parents=True, exist_ok=True)
doctor_link = bin_dir / "t3-upgrade-doctor"
if doctor_link.exists() or doctor_link.is_symlink():
    doctor_link.unlink()
doctor_link.symlink_to(app / "doctor.mjs")

config = app / "upgrade-local.json"
if not config.exists():
    changed = True
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        config.write_text(json.dumps(dict(port=sock.getsockname()[1], key=secrets.token_hex(32))))
config.chmod(0o600)

if not legacy_service:
    print(f"Staged prompt editor files in {app}")
    raise SystemExit(0)

node_bin = shutil.which("node") or "/opt/homebrew/bin/node"
label = "com.andrewfuller.t3-prompt-upgrade"
domain = f"gui/{os.getuid()}"
agent = home / "Library/LaunchAgents" / (label + ".plist")
agent.parent.mkdir(parents=True, exist_ok=True)
previous = agent.read_bytes() if agent.exists() else None
agent.write_bytes(
    plistlib.dumps(
        dict(
            Label=label,
            ProgramArguments=[node_bin, str(app / "editor.mjs")],
            KeepAlive=True,
            RunAtLoad=True,
            ProcessType="Interactive",
            ThrottleInterval=15,
        )
    )
)
target = domain + "/" + label
def loaded():
    return subprocess.run(["launchctl", "print", target], capture_output=True).returncode == 0


def editor_pid():
    result = subprocess.run(["launchctl", "list", label], capture_output=True, text=True)
    return next((line.split("=")[-1].strip() for line in result.stdout.splitlines()
                 if '"PID"' in line), None)


# RunAtLoad starts the editor. Killing that process again here puts the
# replacement under launchd's throttle and drops clicks for up to 15s.
old_pid = editor_pid()
reload_job = previous != agent.read_bytes()
if loaded() and reload_job:
    subprocess.run(["launchctl", "bootout", target], check=True)
    for _ in range(40):
        if not loaded():
            break
        time.sleep(0.25)
    else:
        raise SystemExit("The previous editor job did not unload")
if not loaded():
    subprocess.run(["launchctl", "bootstrap", domain, str(agent)], check=True)
elif changed and old_pid:
    # KeepAlive starts the replacement once the editor drains active clicks.
    subprocess.run(["launchctl", "kill", "SIGTERM", target], check=True)
if old_pid and (changed or reload_job):
    for _ in range(420):
        if editor_pid() != old_pid:
            break
        time.sleep(0.5)
    else:
        raise SystemExit("The previous editor is still finishing active work")
# Durable install guard: wait briefly for editor.mjs to bind and verify health via t3-upgrade-doctor.
doctor_ok = False
doctor_err = ""
for _ in range(40):
    time.sleep(0.5)
    chk = subprocess.run([str(doctor_link), "--json"], capture_output=True, text=True)
    if chk.returncode == 0:
        doctor_ok = True
        break
    doctor_err = (chk.stderr or chk.stdout or "").strip()
if not doctor_ok:
    raise SystemExit(f"Post-install t3-upgrade-doctor check failed:\n{doctor_err[:800]}")
print(f"Installed prompt-upgrade editor + doctor to {app} ({label})")
