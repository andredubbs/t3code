import {
  chmodSync,
  lstatSync,
  readFileSync,
  realpathSync,
  renameSync,
  watch,
  writeFileSync,
  existsSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { randomBytes } from "node:crypto";

// Only the user's private, managed desktop frontend is eligible. Never place
// this capability in a developer build, web deployment or remote frontend.
export function attachEditor(home, config) {
  const settings = JSON.parse(
    readFileSync(join(home, ".t3/userdata/desktop-settings.json"), "utf8"),
  );
  const dir = settings.customFrontend?.directory;
  const root = join(home, ".local/share/t3-mods/frontends");
  if (!dir || dirname(dir) !== root || realpathSync(dir) !== dir) return false;
  const meta = lstatSync(dir);
  if (
    !meta.isDirectory() ||
    meta.uid !== process.getuid() ||
    meta.mode & 0o077 ||
    !lstatSync(join(dir, "index.html")).isFile()
  )
    return false;
  const dest = join(dir, "upgrade-local.json");
  if (existsSync(dest)) {
    const item = lstatSync(dest);
    if (!item.isFile() || item.uid !== meta.uid || item.mode & 0o077) return false;
    if (readFileSync(dest, "utf8") === config) return true;
  }
  const temp = join(dir, ".upgrade-" + randomBytes(12).toString("hex"));
  try {
    chmodSync(dir, 0o700);
    writeFileSync(temp, config, { flag: "wx", mode: 0o400 });
    renameSync(temp, dest);
  } finally {
    chmodSync(dir, meta.mode & 0o777);
  }
  return true;
}
export function followFrontend(home, config) {
  let timer;
  function refresh() {
    try {
      attachEditor(home, config);
    } catch {
      /* Directory or settings in transit. The next rename retries. */
    }
  }
  function changed() {
    clearTimeout(timer);
    timer = setTimeout(refresh, 180);
  }
  try {
    watch(join(home, ".t3/userdata"), (_, name) => {
      if (!name || name === "desktop-settings.json") changed();
    });
  } catch {
    /* Userdata dir not yet created. */
  }
  try {
    const frontendsDir = join(home, ".local/share/t3-mods/frontends");
    if (existsSync(frontendsDir)) watch(frontendsDir, changed);
  } catch {
    /* Packaged app mode without managed custom frontends (e.g. Air). */
  }
  refresh();
}
