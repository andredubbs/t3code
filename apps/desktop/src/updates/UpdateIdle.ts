import { existsSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

// Native quitAndInstall bypasses the external updater. Check the owning runs
// before touching the restart markers, tunnels or detached server.
export function updateIdle(baseDir: string): boolean {
  const directory = join(baseDir, "userdata");
  const path = join(directory, "statev2.sqlite");
  if (!existsSync(path)) return !existsSync(join(directory, "server-runtime.json"));
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(path, { readOnly: true });
    db.exec("BEGIN");
    return !db
      .prepare(`
      SELECT 1 FROM orchestration_v2_projection_runs
      WHERE status IN ('queued','preparing','starting','running','waiting')
      UNION ALL SELECT 1 FROM orchestration_v2_effect_outbox
      WHERE status IN ('pending','running') AND effect_type = 'provider-runtime.continue'
      UNION ALL SELECT 1 FROM workflow_runs
      WHERE status IN ('queued','preparing','starting','running','waiting','pending')
      LIMIT 1`)
      .get();
  } catch {
    return false;
  } finally {
    db?.close();
  }
}
