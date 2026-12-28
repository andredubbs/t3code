/* oxlint-disable effecttsgo/node-builtin-import -- tiny zero-daemon shim and journal outside SQLite snapshots */
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

export interface DetachedTaskStartedRecord {
  readonly event: "started";
  readonly taskId: string;
  readonly threadId: string;
  readonly runId: string | null;
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd: string;
  readonly shimPid: number;
  readonly cmdPid: number | null;
  readonly outputPath: string;
  readonly serverEpoch: number;
  readonly startedAt: string;
}

export interface DetachedTaskCompletedRecord {
  readonly event: "completed";
  readonly taskId: string;
  readonly threadId: string;
  readonly runId: string | null;
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly error: string | null;
  readonly outputPath: string;
  readonly completedAt: string;
}

export interface DetachedTaskReconciledRecord {
  readonly event: "reconciled";
  readonly taskId: string;
  readonly serverEpoch: number;
  readonly reconciledAt: string;
  readonly outcome: "completed" | "orphaned";
}

export type DetachedTaskJournalRecord =
  | DetachedTaskStartedRecord
  | DetachedTaskCompletedRecord
  | DetachedTaskReconciledRecord;

export interface ReconciledDetachedTasks {
  readonly live: ReadonlyArray<DetachedTaskStartedRecord>;
  readonly missedCompletions: ReadonlyArray<DetachedTaskCompletedRecord>;
  readonly orphaned: ReadonlyArray<DetachedTaskStartedRecord>;
  readonly acknowledgedCount: number;
}

export interface SpawnDetachedTaskInput {
  readonly baseDir: string;
  readonly taskId?: string;
  readonly threadId: string;
  readonly runId?: string | null;
  readonly command: string;
  readonly args?: ReadonlyArray<string>;
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly serverEpoch?: number;
}

export const detachedTasksDir = (baseDir: string) =>
  NodePath.join(baseDir, "runtime", "detached-tasks");

export const detachedTasksJournalPath = (baseDir: string) =>
  NodePath.join(detachedTasksDir(baseDir), "journal.jsonl");

export const detachedTaskOutputPath = (baseDir: string, taskId: string) =>
  NodePath.join(detachedTasksDir(baseDir), "outputs", `${taskId}.log`);

export const serverEpochPath = (baseDir: string) =>
  NodePath.join(baseDir, "runtime", "server-epoch.json");

function appendRecordSync(journalPath: string, record: DetachedTaskJournalRecord): void {
  NodeFS.mkdirSync(NodePath.dirname(journalPath), { recursive: true, mode: 0o700 });
  const line = `${JSON.stringify(record)}\n`;
  const fd = NodeFS.openSync(journalPath, "a", 0o600);
  try {
    NodeFS.writeSync(fd, line, undefined, "utf8");
    NodeFS.fsyncSync(fd);
  } finally {
    NodeFS.closeSync(fd);
  }
}

export function readCurrentServerEpoch(baseDir: string): number {
  try {
    const raw = JSON.parse(NodeFS.readFileSync(serverEpochPath(baseDir), "utf8")) as {
      readonly epoch?: unknown;
    };
    return typeof raw.epoch === "number" && Number.isInteger(raw.epoch) && raw.epoch >= 0
      ? raw.epoch
      : 0;
  } catch {
    return 0;
  }
}

/**
 * Advances and persists the monotonic server epoch outside statev2.sqlite so
 * database rollbacks never reset task acknowledgements or queued-run epochs.
 */
export function readOrAdvanceServerEpoch(baseDir: string): number {
  const file = serverEpochPath(baseDir);
  NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true, mode: 0o700 });
  const next = readCurrentServerEpoch(baseDir) + 1;
  const tmp = `${file}.tmp.${process.pid}.${NodeCrypto.randomBytes(4).toString("hex")}`;
  NodeFS.writeFileSync(
    tmp,
    JSON.stringify({ epoch: next, startedAt: new Date().toISOString(), pid: process.pid }),
    { mode: 0o600 },
  );
  NodeFS.renameSync(tmp, file);
  return next;
}

export function isProcessAlive(pid: number | null | undefined): boolean {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "EPERM";
  }
}

// Inline shim script passed via `node -e`. Lives only while the single command runs:
// spawns the command with stdout/stderr directed to outputPath, atomically appends the
// completion record with fsync, and exits immediately with zero idle footprint.
const SHIM_RUNNER_SOURCE = `
const fs = require("node:fs");
const path = require("node:path");
const cp = require("node:child_process");
const cfg = JSON.parse(process.argv[1]);
fs.mkdirSync(path.dirname(cfg.outputPath), { recursive: true, mode: 0o700 });
fs.mkdirSync(path.dirname(cfg.journalPath), { recursive: true, mode: 0o700 });
const outFd = fs.openSync(cfg.outputPath, "a", 0o600);
function append(rec) {
  const fd = fs.openSync(cfg.journalPath, "a", 0o600);
  try {
    fs.writeSync(fd, JSON.stringify(rec) + String.fromCharCode(10), undefined, "utf8");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}
const child = cp.spawn(cfg.command, cfg.args, {
  cwd: cfg.cwd,
  env: process.env,
  stdio: ["ignore", outFd, outFd],
});
fs.closeSync(outFd);
append({
  event: "started",
  taskId: cfg.taskId,
  threadId: cfg.threadId,
  runId: cfg.runId,
  command: cfg.command,
  args: cfg.args,
  cwd: cfg.cwd,
  shimPid: process.pid,
  cmdPid: child.pid ?? null,
  outputPath: cfg.outputPath,
  serverEpoch: cfg.serverEpoch,
  startedAt: cfg.startedAt,
});
let finished = false;
function finish(exitCode, signal, error) {
  if (finished) return;
  finished = true;
  append({
    event: "completed",
    taskId: cfg.taskId,
    threadId: cfg.threadId,
    runId: cfg.runId,
    exitCode: typeof exitCode === "number" ? exitCode : null,
    signal: signal ?? null,
    error: error ? String(error) : null,
    outputPath: cfg.outputPath,
    completedAt: new Date().toISOString(),
  });
  process.exit(0);
}
child.once("error", (err) => finish(null, null, err.message || String(err)));
child.once("exit", (code, sig) => finish(code, sig, null));
`;

export function spawnDetachedTask(input: SpawnDetachedTaskInput): {
  readonly taskId: string;
  readonly shimPid: number;
  readonly outputPath: string;
  readonly journalPath: string;
} {
  const taskId = input.taskId ?? `dt-${Date.now()}-${NodeCrypto.randomBytes(4).toString("hex")}`;
  const dir = detachedTasksDir(input.baseDir);
  const outputsDir = NodePath.join(dir, "outputs");
  NodeFS.mkdirSync(outputsDir, { recursive: true, mode: 0o700 });
  const journalPath = detachedTasksJournalPath(input.baseDir);
  const outputPath = detachedTaskOutputPath(input.baseDir, taskId);
  const cwd = input.cwd ?? input.baseDir;
  const args = input.args ?? [];
  const serverEpoch = input.serverEpoch ?? readCurrentServerEpoch(input.baseDir);
  const startedAt = new Date().toISOString();
  const payload = JSON.stringify({
    taskId,
    threadId: input.threadId,
    runId: input.runId ?? null,
    command: input.command,
    args,
    cwd,
    outputPath,
    journalPath,
    serverEpoch,
    startedAt,
  });
  const shim = NodeChildProcess.spawn(process.execPath, ["-e", SHIM_RUNNER_SOURCE, payload], {
    cwd,
    env: input.env ?? process.env,
    detached: true,
    stdio: "ignore",
  });
  if (shim.pid === undefined) {
    throw new Error(`Failed to spawn detached task shim for ${taskId}`);
  }
  shim.unref();
  // Write the started record immediately from the parent too so even a crash before the shim
  // executes its first line does not lose track of the taskId.
  appendRecordSync(journalPath, {
    event: "started",
    taskId,
    threadId: input.threadId,
    runId: input.runId ?? null,
    command: input.command,
    args,
    cwd,
    shimPid: shim.pid,
    cmdPid: null,
    outputPath,
    serverEpoch,
    startedAt,
  });
  return { taskId, shimPid: shim.pid, outputPath, journalPath };
}

export function readDetachedTaskJournal(baseDir: string): ReadonlyArray<DetachedTaskJournalRecord> {
  const journalPath = detachedTasksJournalPath(baseDir);
  let text: string;
  try {
    text = NodeFS.readFileSync(journalPath, "utf8");
  } catch {
    return [];
  }
  const records: DetachedTaskJournalRecord[] = [];
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    try {
      const parsed = JSON.parse(line) as DetachedTaskJournalRecord;
      if (parsed && typeof parsed === "object" && typeof parsed.taskId === "string") {
        records.push(parsed);
      }
    } catch {
      // Tolerate a partial trailing line written during an unclean shutdown.
    }
  }
  return records;
}

export function reconcileDetachedTasks(
  baseDir: string,
  _serverEpoch?: number,
): ReconciledDetachedTasks {
  const records = readDetachedTaskJournal(baseDir);
  const started = new Map<string, DetachedTaskStartedRecord>();
  const completed = new Map<string, DetachedTaskCompletedRecord>();
  const acknowledged = new Set<string>();
  for (const record of records) {
    if (record.event === "started") {
      // Prefer the shim record (which carries cmdPid) over the parent bootstrap record.
      const prev = started.get(record.taskId);
      if (prev === undefined || (prev.cmdPid === null && record.cmdPid !== null)) {
        started.set(record.taskId, record);
      }
    } else if (record.event === "completed") {
      completed.set(record.taskId, record);
    } else if (record.event === "reconciled") {
      acknowledged.add(record.taskId);
    }
  }
  const live: DetachedTaskStartedRecord[] = [];
  const missedCompletions: DetachedTaskCompletedRecord[] = [];
  const orphaned: DetachedTaskStartedRecord[] = [];
  for (const [taskId, comp] of completed) {
    if (!acknowledged.has(taskId)) {
      missedCompletions.push(comp);
    }
  }
  for (const [taskId, start] of started) {
    if (completed.has(taskId) || acknowledged.has(taskId)) continue;
    if (isProcessAlive(start.shimPid) || isProcessAlive(start.cmdPid)) {
      live.push(start);
    } else {
      orphaned.push(start);
    }
  }
  return { live, missedCompletions, orphaned, acknowledgedCount: acknowledged.size };
}

export function acknowledgeDetachedTask(
  baseDir: string,
  taskId: string,
  serverEpoch: number,
  outcome: "completed" | "orphaned" = "completed",
): void {
  appendRecordSync(detachedTasksJournalPath(baseDir), {
    event: "reconciled",
    taskId,
    serverEpoch,
    reconciledAt: new Date().toISOString(),
    outcome,
  });
}

export function readRecentDetachedTaskSummary(
  baseDir: string,
  threadId: string,
  limit = 10,
): string | undefined {
  const records = readDetachedTaskJournal(baseDir);
  const started = new Map<string, DetachedTaskStartedRecord>();
  const completed = new Map<string, DetachedTaskCompletedRecord>();
  for (const record of records) {
    if (record.event === "started" && record.threadId === threadId) {
      started.set(record.taskId, record);
    } else if (record.event === "completed" && record.threadId === threadId) {
      completed.set(record.taskId, record);
    }
  }
  const lines: string[] = [];
  for (const [taskId, start] of [...started.entries()].slice(-limit)) {
    const comp = completed.get(taskId);
    if (comp) {
      lines.push(
        `- ${taskId}: exited code=${comp.exitCode ?? "null"} signal=${comp.signal ?? "none"} output=${comp.outputPath}`,
      );
    } else if (isProcessAlive(start.shimPid) || isProcessAlive(start.cmdPid)) {
      lines.push(`- ${taskId}: running (shimPid=${start.shimPid}) output=${start.outputPath}`);
    } else {
      lines.push(`- ${taskId}: exited without completion record output=${start.outputPath}`);
    }
  }
  return lines.length === 0 ? undefined : lines.join("\n");
}
