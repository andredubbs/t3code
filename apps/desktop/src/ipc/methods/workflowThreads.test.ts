import * as NodeSqlite from "node:sqlite";
import { describe, expect, it } from "vite-plus/test";

import { readDecisions, readRecoveries } from "./workflowThreads.ts";

function createFixture() {
  const db = new NodeSqlite.DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE orchestration_v2_projection_threads(
      thread_id TEXT PRIMARY KEY, title TEXT, updated_at TEXT, deleted_at TEXT,
      archived_at TEXT, payload_json TEXT
    );
    CREATE TABLE orchestration_v2_projection_runs(
      run_id TEXT PRIMARY KEY, thread_id TEXT, ordinal INTEGER, status TEXT, payload_json TEXT
    );
    CREATE UNIQUE INDEX run_ordinal ON orchestration_v2_projection_runs(thread_id, ordinal);
    CREATE TABLE orchestration_v2_projection_messages(
      message_id TEXT, thread_id TEXT, run_id TEXT, role TEXT, created_at TEXT,
      payload_json TEXT, streaming BOOLEAN
    );
    CREATE INDEX message_thread ON orchestration_v2_projection_messages(thread_id, created_at);
    CREATE INDEX message_run ON orchestration_v2_projection_messages(run_id);
    CREATE TABLE orchestration_v2_projection_turn_items(
      run_id TEXT, thread_id TEXT, type TEXT, status TEXT, ordinal INTEGER, payload_json TEXT
    );
    CREATE INDEX item_run ON orchestration_v2_projection_turn_items(run_id, ordinal);
    CREATE TABLE orchestration_v2_projection_runtime_requests(thread_id TEXT, status TEXT);
    CREATE INDEX request_thread ON orchestration_v2_projection_runtime_requests(thread_id, status);
  `);
  const run = db.prepare("INSERT INTO orchestration_v2_projection_runs VALUES (?, ?, ?, ?, ?)");
  const thread = db.prepare(
    "INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, NULL, NULL, ?)",
  );
  const message = db.prepare(
    "INSERT INTO orchestration_v2_projection_messages VALUES (?, ?, ?, ?, ?, ?, 0)",
  );
  const item = db.prepare(
    "INSERT INTO orchestration_v2_projection_turn_items VALUES (?, ?, ?, ?, 1, ?)",
  );
  function seed(
    id: string,
    status: string,
    {
      state = {},
      runState = {},
      request = "Deploy the requested desktop feature and verify it in the app.",
      reply = "",
      relay = false,
    } = {},
  ) {
    thread.run(id, `Thread ${id}`, "2026-10-01", JSON.stringify(state));
    run.run(id, id, 1, status, JSON.stringify(runState));
    message.run(
      `user-${id}`,
      id,
      id,
      "user",
      "2026-10-01",
      JSON.stringify({
        text: request,
        createdBy: "user",
        ...(relay ? { senderThreadId: "elsewhere" } : {}),
      }),
    );
    if (reply)
      message.run(
        `assistant-${id}`,
        id,
        id,
        "assistant",
        "2026-10-02",
        JSON.stringify({ text: reply }),
      );
  }
  return { db, seed, run, item, [Symbol.dispose]: () => db.close() };
}

describe("on-demand workflow sidebar projection", () => {
  it("lists interrupted work and distinguishes cap, timeout, and incomplete replies", async () => {
    using f = createFixture();
    f.seed("crash", "interrupted");
    f.seed("cap", "queued", { runState: { usageLimitContinuationOfRunId: "old" } });
    f.seed("timeout", "failed");
    f.item.run("timeout", "timeout", "error", "failed", '{"message":"deadline exceeded"}');
    f.seed("routine", "completed", { reply: "Should I proceed with checking the installed app?" });
    f.seed("unfinished", "completed", { reply: "Work is committed, but rollout is pending." });
    f.seed("finished", "completed", { reply: "Installed and verified it in the app." });
    f.seed("genuine-approval", "completed", { reply: "Should I proceed with the purchase?" });

    const result = await readRecoveries(f.db, null);
    expect(Object.fromEntries(result.map((row) => [row.threadId, row.reason]))).toEqual({
      crash: "interrupted",
      cap: "quota",
      timeout: "timeout",
      routine: "asked_to_proceed",
      unfinished: "delivery_pending",
    });

    f.run.run("newer", "crash", 2, "running", "{}");
    expect(await readRecoveries(f.db, "crash")).toEqual([]);
    f.seed("second-cycle", "failed");
    expect((await readRecoveries(f.db, null)).some((row) => row.threadId === "second-cycle")).toBe(
      true,
    );
  });

  it("excludes human holds, settled threads, active approval gates and relays", async () => {
    using f = createFixture();
    f.seed("settled", "interrupted", { state: { settledAt: "2026-10-02" } });
    f.seed("snooze", "failed", { state: { snoozedUntil: "2099-01-01" } });
    f.seed("hold", "queued", {
      runState: { queueHeld: true, usageLimitContinuationOfRunId: "old" },
    });
    f.seed("child", "failed", { state: { lineage: { relationshipToParent: "subagent" } } });
    f.seed("stop", "interrupted");
    f.item.run("stop", "stop", "run_interrupt_request", "completed", "{}");
    f.seed("running", "running");
    f.run.run("parallel-failure", "running", 2, "failed", "{}");
    f.seed("gate", "failed");
    f.db.exec(
      "INSERT INTO orchestration_v2_projection_runtime_requests VALUES ('gate', 'pending')",
    );
    f.seed("pause", "failed", { request: "Pause while I review the proposal." });
    f.seed("advisory", "failed", { request: "Keep this advisory. Do not implement anything." });
    f.seed("relayed", "failed", { relay: true });
    expect(await readRecoveries(f.db, null)).toEqual([]);
  });

  it("shows a question under Andrew's standing rule with the rule's own words, and nothing routine", () => {
    using f = createFixture();
    for (const id of ["buy", "mail", "pick", "closed", "gone"]) f.seed(id, "waiting");
    const rule =
      "Ask only before spending money, messaging/posting/submitting as Andrew, touching client repos, exposing secrets, or a proven human-only sign-in.";
    const entry = (id: string, question: string, status = "open") => ({
      id,
      status,
      owner: "andrew",
      title: id,
      question,
      needs_from_andrew: "Decide.",
      anchors: [{ kind: "t3_thread", ref: id }],
      evidence: ["The agent wrote this note itself, so it is not a quote of Andrew."],
    });
    const shown = readDecisions(f.db, {
      entries: {
        buy: entry("buy", "Which desk-drawer pedestal should we buy?"),
        mail: entry("mail", "Approve emailing the tester a fresh invite?"),
        pick: entry("pick", "Which refactor track should run first?"),
        closed: entry("closed", "Which pedestal should we buy?", "closed"),
        gone: {
          ...entry("gone", "Buy the pedestal?"),
          anchors: [{ kind: "t3_thread", ref: "missing" }],
        },
      },
    });
    expect(shown.map((item) => item.id).sort()).toEqual(["buy", "mail"]);
    expect(shown.every((item) => item.quote === rule)).toBe(true);
  });

  it("shows a decision only when the open owner record quotes that thread's human", () => {
    using f = createFixture();
    const exact = "I will decide which beta cohort gets the first release.";
    f.seed("owner", "waiting", { request: exact });
    f.seed("relay", "waiting", { request: exact, relay: true });
    f.seed("routine", "waiting", { request: "Please finish reviewing the installed application." });
    const entry = (id: string, quote: string, status = "open") => ({
      id,
      status,
      owner: "andrew",
      title: "Beta rollout",
      question: "Which beta cohort goes first?",
      needs_from_andrew: "Choose a cohort.",
      anchors: [{ kind: "t3_thread", ref: id }],
      evidence: [quote],
      closed_at_origin: { wording: "The agent had marked the source done." },
      dropped: ["Treating the earlier recommendation as final"],
    });
    expect(
      readDecisions(f.db, {
        entries: {
          owner: entry("owner", exact),
          relay: entry("relay", exact),
          routine: entry("routine", exact),
          closed: entry("owner", exact, "closed"),
          paraphrase: entry("owner", "I will choose which beta cohort goes first."),
        },
      }),
    ).toEqual([
      {
        id: "owner",
        threadId: "owner",
        title: "Beta rollout",
        question: "Which beta cohort goes first?",
        quote: exact,
      },
    ]);
  });
});
