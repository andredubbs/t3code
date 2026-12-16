"""Install the private editor alongside a local T3 Nightly custom frontend."""
import json
import os
from pathlib import Path
import plistlib
import secrets
import shutil
import socket
import subprocess
import sys
import tempfile

os.umask(0o077)
home = Path.home()
root = home / ".local/share/t3-mods"
app = root / "prompt-upgrade"
frontend = Path(sys.argv[1]).resolve(strict=True)
if frontend.parent != (root / "frontends").resolve() or not (frontend / "index.html").is_file():
    raise SystemExit("Expected a managed desktop asset directory")
app.mkdir(mode=0o700, exist_ok=True)
source = Path(__file__).resolve().parent
for name in ["editor.mjs", "generate.mjs", "scope.mjs"]:
    shutil.copyfile(source / name, app / (name + ".new"))
    (app / (name + ".new")).replace(app / name)
config = app / "upgrade-local.json"
if not config.exists():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        config.write_text(json.dumps(dict(port=sock.getsockname()[1],key=secrets.token_hex(32))))
config.chmod(0o600)
label = "com.andrewfuller.t3-prompt-upgrade"
domain = f"gui/{os.getuid()}"
agent = home / "Library/LaunchAgents" / (label + ".plist")
agent.write_bytes(plistlib.dumps(dict(Label=label,ProgramArguments=["/opt/homebrew/bin/node",str(app/"editor.mjs")],
    KeepAlive=True,RunAtLoad=True,ProcessType="Interactive",ThrottleInterval=15)))
target = domain + "/" + label
if subprocess.run(["launchctl","print",target],capture_output=True).returncode==0:
    subprocess.run(["launchctl","bootout",target],check=True)
subprocess.run(["launchctl","bootstrap",domain,str(agent)],check=True)
mode=frontend.stat().st_mode & 0o777
try:
    frontend.chmod(0o700)
    with tempfile.NamedTemporaryFile(dir=frontend,delete=False) as out:
        out.write(config.read_bytes())
    Path(out.name).replace(frontend/config.name)
finally:
    frontend.chmod(mode)
