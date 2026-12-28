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
import { basename, dirname, join } from "node:path";
import { randomBytes } from "node:crypto";

function extractNightlyBuild(value) {
  const m = String(value || "").match(/(?:^|[-._])(\d{6})(?:$|[-._])/);
  return m ? Number(m[1]) : null;
}

function installedPackagedVersion(appPlist = "/Applications/T3 Code (Nightly).app/Contents/Info.plist") {
  try {
    const plist = readFileSync(appPlist, "utf8");
    const m = plist.match(/<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/);
    return m ? m[1].trim() : null;
  } catch {
    return null;
  }
}

// Automatically clear a stale managed customFrontend pin once the packaged app
// has moved past the build that frontend targeted so desktop and server never drift.
export function pruneStaleCustomFrontend(home, packagedVersion = installedPackagedVersion()) {
  const packagedBuild = extractNightlyBuild(packagedVersion);
  if (packagedBuild === null) return false;
  const settingsPath = join(home, ".t3/userdata/desktop-settings.json");
  let settings;
  try {
    settings = JSON.parse(readFileSync(settingsPath, "utf8"));
  } catch {
    return false;
  }
  const dir = settings?.customFrontend?.directory;
  const root = join(home, ".local/share/t3-mods/frontends");
  if (!dir || dirname(dir) !== root) return false;
  const managedBuild = extractNightlyBuild(basename(dir));
  if (managedBuild === null || managedBuild >= packagedBuild) return false;
  const next = { ...settings };
  delete next.customFrontend;
  const temp = join(dirname(settingsPath), ".desktop-settings-" + randomBytes(8).toString("hex"));
  writeFileSync(temp, JSON.stringify(next, null, 2) + "\n", { flag: "wx", mode: 0o600 });
  renameSync(temp, settingsPath);
  return true;
}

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
      pruneStaleCustomFrontend(home);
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
