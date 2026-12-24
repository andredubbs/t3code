import { assert, it } from "@effect/vitest";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import { canResumeTransport, transportContinuation } from "./TransportRecovery.ts";

function lost() {
  const run = {
    id: "r1",
    threadId: "t",
    ordinal: 1,
    providerThreadId: "p",
    startedAt: 1,
    status: "failed",
    rootNodeId: "root",
    userMessageId: "m",
    modelSelection: { model: "original" },
  };
  const projection = {
    thread: { activeProviderThreadId: "p" },
    runs: [run],
    messages: [{ id: "m", createdBy: "user" }],
    runtimeRequests: [],
    turnItems: [
      { runId: "r1", type: "command_execution", status: "completed" },
      {
        runId: "r1",
        nodeId: "root",
        type: "error",
        status: "failed",
        failure: { class: "transport_error", retryable: true },
      },
    ],
  } as unknown as OrchestrationV2ThreadProjection;
  return { projection, source: projection.runs[0]! };
}
it("continues one failed run in place with a stable identity and no replayed user text", () => {
  const { projection, source } = lost();
  assert.isTrue(canResumeTransport(projection, source));
  const cmd = transportContinuation(source);
  assert.deepEqual(cmd, transportContinuation(source));
  assert.equal(cmd.text, "");
  assert.equal(cmd.modelSelection, source.modelSelection);
  assert.equal(cmd.manualContinuationOfRunId, source.id);
  assert.isFalse(
    canResumeTransport(projection, { ...source, manualContinuationOfRunId: source.id }),
  );
});
it("leaves uncertain side effects, newer work, pending requests and closed threads alone", () => {
  const { projection: p, source } = lost();
  for (const status of ["running", "failed", "cancelled"] as const) {
    const items = p.turnItems.map((item) =>
      item.type === "command_execution" ? { ...item, status } : item,
    );
    assert.isFalse(canResumeTransport({ ...p, turnItems: items }, source));
  }
  assert.isFalse(canResumeTransport({ ...p, runs: [source, { ...source, ordinal: 2 }] }, source));
  assert.isFalse(
    canResumeTransport({ ...p, thread: { ...p.thread, settledOverride: "settled" } }, source),
  );
  assert.isFalse(
    canResumeTransport(
      { ...p, runtimeRequests: [{ status: "pending" }] as unknown as typeof p.runtimeRequests },
      source,
    ),
  );
  for (const failure of [
    { class: "usage_limit" },
    { class: "transport_error", retryable: false },
  ] as const) {
    const items = p.turnItems.map((item) =>
      item.type === "error" ? { ...item, failure: { ...item.failure, ...failure } } : item,
    );
    assert.isFalse(canResumeTransport({ ...p, turnItems: items }, source));
  }
});
