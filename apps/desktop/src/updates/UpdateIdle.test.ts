import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, test } from "vitest";
import { updateIdle } from "./UpdateIdle.ts";

test("a downloaded update waits for active runs, recovery and workflow work", () => {
  const home = mkdtempSync(join(tmpdir(), "t3-idle-"));
  mkdirSync(join(home, "userdata"));
  const db = new DatabaseSync(join(home, "userdata", "statev2.sqlite"));
  try {
    expect(updateIdle(home)).toBe(false);
    db.exec(`CREATE TABLE orchestration_v2_projection_runs(status);
      CREATE TABLE orchestration_v2_effect_outbox(status,effect_type);
      CREATE TABLE workflow_runs(status);`);
    expect(updateIdle(home)).toBe(true);
    for (const table of ["orchestration_v2_projection_runs", "workflow_runs"]) {
      db.exec(`INSERT INTO ${table} VALUES ('running')`);
      expect(updateIdle(home)).toBe(false);
      db.exec(`UPDATE ${table} SET status='completed'`);
    }
    db.exec(
      "INSERT INTO orchestration_v2_effect_outbox VALUES ('pending','provider-runtime.continue')",
    );
    expect(updateIdle(home)).toBe(false);
    db.exec("UPDATE orchestration_v2_effect_outbox SET status='succeeded'");
    expect(updateIdle(home)).toBe(true);
  } finally {
    db.close();
    rmSync(home, { recursive: true, force: true });
  }
});
