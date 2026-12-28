import { MessageId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ConversationMessage } from "@t3tools/contracts/orchestrationV2";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { makeThreadProjectionFixture } from "../../test-fixtures";
import { PromptUpgradeButton } from "./PromptUpgradeButton";
import { requestUpgrade } from "./upgradeClient";

vi.mock("./upgradeClient", () => ({ requestUpgrade: vi.fn(), reportUpgradeEvent: vi.fn() }));

it("undo restores the draft and another upgrade requests a fresh assignment", async () => {
  const draft = "Make field sorting faster.";
  const first = "Group the records by when collectors need to act.";
  const second = "Capture observations once and reuse them across stations.";
  vi.clearAllMocks();
  const replace = vi.fn(() => true);
  const button = (prompt: string) => (
    <PromptUpgradeButton prompt={prompt} messages={undefined} onReplace={replace}>
      <span>Compare</span>
    </PromptUpgradeButton>
  );
  vi.mocked(requestUpgrade).mockResolvedValueOnce(first).mockResolvedValueOnce(second);
  await using screen = await render(button(draft));
  const upgrade = page.getByRole("button", { name: "Upgrade prompt", exact: true });
  await upgrade.click();
  await expect.element(page.getByRole("button", { name: "Undo prompt upgrade" })).toBeVisible();
  expect(replace).toHaveBeenLastCalledWith(draft, first);
  await screen.rerender(button(first));
  await page.getByRole("button", { name: "Undo prompt upgrade" }).click();
  expect(replace).toHaveBeenLastCalledWith(first, draft);
  await screen.rerender(button(draft));
  await upgrade.click();
  await expect.element(page.getByRole("button", { name: "Undo prompt upgrade" })).toBeVisible();
  expect(replace).toHaveBeenLastCalledWith(draft, second);
  expect(requestUpgrade).toHaveBeenCalledTimes(2);
});

it("ignores a late rewrite if the draft changed during the request", async () => {
  vi.clearAllMocks();
  const replace = vi.fn(() => true);
  const pending = Promise.withResolvers<string>();
  vi.mocked(requestUpgrade).mockReturnValueOnce(pending.promise);
  const button = (prompt: string) => (
    <PromptUpgradeButton prompt={prompt} messages={undefined} onReplace={replace}>
      <span>Compare</span>
    </PromptUpgradeButton>
  );
  await using screen = await render(button("Rework this."));
  await page.getByRole("button", { name: "Upgrade prompt", exact: true }).click();
  await expect.element(page.getByRole("button", { name: "Cancel upgrade" })).toBeVisible();
  await screen.rerender(button("I've changed my mind."));
  pending.resolve("Outdated replacement");
  await expect
    .element(page.getByRole("button", { name: "Upgrade prompt", exact: true }))
    .toBeVisible();
  expect(replace).not.toHaveBeenCalled();
});

const sortingDraft = "Make field sorting faster.";
const sortingRewrite = "Sort field records by collection date and measure how long the sort takes.";

it.each([
  { reason: "NO_CHANGE", firstResponse: "NO_CHANGE" },
  { reason: "an unchanged draft", firstResponse: sortingDraft },
  { reason: "an invented approval", firstResponse: "I authorize deploying the new field sorter." },
])(
  "automatically retries after $reason and applies only the second rewrite",
  async ({ firstResponse }) => {
    vi.clearAllMocks();
    const replace = vi.fn(() => true);
    vi.mocked(requestUpgrade)
      .mockResolvedValueOnce(firstResponse)
      .mockResolvedValueOnce(sortingRewrite);
    await using _screen = await render(
      <PromptUpgradeButton prompt={sortingDraft} messages={undefined} onReplace={replace}>
        <span>Compare</span>
      </PromptUpgradeButton>,
    );

    await page.getByRole("button", { name: "Upgrade prompt", exact: true }).click();

    await expect.element(page.getByRole("button", { name: "Undo prompt upgrade" })).toBeVisible();
    expect(requestUpgrade).toHaveBeenCalledTimes(2);
    expect(replace).toHaveBeenCalledExactlyOnceWith(sortingDraft, sortingRewrite);
  },
);

it("ignores a late retry rewrite if the draft changed during the retry", async () => {
  vi.clearAllMocks();
  const replace = vi.fn(() => true);
  const pendingRetry = Promise.withResolvers<string>();
  vi.mocked(requestUpgrade)
    .mockResolvedValueOnce("NO_CHANGE")
    .mockReturnValueOnce(pendingRetry.promise);
  const button = (prompt: string) => (
    <PromptUpgradeButton prompt={prompt} messages={undefined} onReplace={replace}>
      <span>Compare</span>
    </PromptUpgradeButton>
  );
  await using screen = await render(button(sortingDraft));

  await page.getByRole("button", { name: "Upgrade prompt", exact: true }).click();
  await expect.poll(() => vi.mocked(requestUpgrade).mock.calls.length).toBe(2);
  await expect.element(page.getByRole("button", { name: "Cancel upgrade" })).toBeVisible();
  await screen.rerender(button("Keep the current sort order and measure how long it takes."));
  pendingRetry.resolve(sortingRewrite);

  await expect
    .element(page.getByRole("button", { name: "Upgrade prompt", exact: true }))
    .toBeVisible();
  expect(requestUpgrade).toHaveBeenCalledTimes(2);
  expect(replace).not.toHaveBeenCalled();
});

it("keeps the draft without asking for a direction when neither edit is safe", async () => {
  vi.clearAllMocks();
  const replace = vi.fn(() => true);
  vi.mocked(requestUpgrade)
    .mockResolvedValueOnce("NO_CHANGE")
    .mockResolvedValueOnce("I authorize deploying this.");
  await using _screen = await render(
    <PromptUpgradeButton prompt={sortingDraft} messages={undefined} onReplace={replace}>
      <span>Compare</span>
    </PromptUpgradeButton>,
  );
  const upgrade = page.getByRole("button", { name: "Upgrade prompt", exact: true });
  await upgrade.click();
  await expect.poll(() => vi.mocked(requestUpgrade).mock.calls.length).toBe(2);
  // Visible, non-blocking: the button says the draft was kept and offers another try.
  await expect.element(page.getByRole("button", { name: "Upgrade prompt again" })).toBeVisible();
  await expect.element(page.getByText("Draft kept")).toBeVisible();
  await expect
    .element(page.getByRole("status"))
    .toHaveTextContent("Nothing useful to add. Your draft is unchanged.");
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  await expect
    .element(page.getByRole("button", { name: "Clarify the outcome" }))
    .not.toBeInTheDocument();
  expect(replace).not.toHaveBeenCalled();
});

it("clears the kept notice as soon as the draft changes", async () => {
  vi.clearAllMocks();
  const replace = vi.fn(() => true);
  vi.mocked(requestUpgrade).mockResolvedValueOnce("NO_CHANGE").mockResolvedValueOnce("NO_CHANGE");
  const button = (prompt: string) => (
    <PromptUpgradeButton prompt={prompt} messages={undefined} onReplace={replace}>
      <span>Compare</span>
    </PromptUpgradeButton>
  );
  await using screen = await render(button(sortingDraft));
  await page.getByRole("button", { name: "Upgrade prompt", exact: true }).click();
  await expect.element(page.getByText("Draft kept")).toBeVisible();
  await screen.rerender(button(sortingDraft + " Also by station."));
  await expect
    .element(page.getByRole("button", { name: "Upgrade prompt", exact: true }))
    .toBeVisible();
  await expect.element(page.getByText("Draft kept")).not.toBeInTheDocument();
  expect(replace).not.toHaveBeenCalled();
});

it("accepts a rewrite that quotes the user's own earlier go-ahead", async () => {
  vi.clearAllMocks();
  const { thread, updatedAt } = makeThreadProjectionFixture();
  const message = (
    role: "user" | "assistant",
    text: string,
  ): OrchestrationV2ConversationMessage => ({
    id: MessageId.make(text),
    threadId: thread.id,
    runId: null,
    nodeId: null,
    role,
    text,
    attachments: [],
    streaming: false,
    createdBy: role === "user" ? "user" : "agent",
    creationSource: role === "user" ? "web" : "provider",
    createdAt: updatedAt,
    updatedAt,
  });
  // Replayed Dec 17: "lets continue the work here!" failed silently because the
  // rewrite repeated the user's own cut-off "go ahead and".
  const messages = [
    message("user", "Run the continuous learning experiment on both Macs."),
    message("assistant", "It is running on both Macs with the training safeguards intact."),
    message("user", "great, go ahead and"),
  ];
  const rewrite =
    "Continue the experiment. My last message was cut off at 'go ahead and', so finish the plan you proposed.";
  const replace = vi.fn(() => true);
  vi.mocked(requestUpgrade).mockResolvedValueOnce(rewrite);
  await using _screen = await render(
    <PromptUpgradeButton
      prompt="lets continue the work here!"
      messages={messages}
      onReplace={replace}
    >
      <span>Compare</span>
    </PromptUpgradeButton>,
  );
  await page.getByRole("button", { name: "Upgrade prompt", exact: true }).click();
  await expect.element(page.getByRole("button", { name: "Undo prompt upgrade" })).toBeVisible();
  expect(requestUpgrade).toHaveBeenCalledTimes(1);
  expect(replace).toHaveBeenCalledExactlyOnceWith("lets continue the work here!", rewrite);
});

it("still rejects a go-ahead the user never gave", async () => {
  vi.clearAllMocks();
  const replace = vi.fn(() => true);
  vi.mocked(requestUpgrade)
    .mockResolvedValueOnce("Go ahead and ship the new sorter to everyone.")
    .mockResolvedValueOnce(sortingRewrite);
  await using _screen = await render(
    <PromptUpgradeButton prompt={sortingDraft} messages={undefined} onReplace={replace}>
      <span>Compare</span>
    </PromptUpgradeButton>,
  );
  await page.getByRole("button", { name: "Upgrade prompt", exact: true }).click();
  await expect.element(page.getByRole("button", { name: "Undo prompt upgrade" })).toBeVisible();
  expect(requestUpgrade).toHaveBeenCalledTimes(2);
  expect(replace).toHaveBeenCalledExactlyOnceWith(sortingDraft, sortingRewrite);
});

it.each(["rejected", "unavailable", "echoed complaint"])(
  "upgrades a short follow-up from the latest proposal (%s)",
  async (scenario) => {
    vi.clearAllMocks();
    const { thread, updatedAt } = makeThreadProjectionFixture();
    const message = (
      role: "user" | "assistant",
      text: string,
    ): OrchestrationV2ConversationMessage => ({
      id: MessageId.make(text),
      threadId: thread.id,
      runId: null,
      nodeId: null,
      role,
      text,
      attachments: [],
      streaming: false,
      createdBy: role === "user" ? "user" : "agent",
      creationSource: role === "user" ? "web" : "provider",
      createdAt: updatedAt,
      updatedAt,
    });
    const draft = "GO GO GO GO implement ambitiously!!!!";
    const messages = [
      message("user", "Implement the new sorting algorithm."),
      message("assistant", "Finished the sorting algorithm."),
      message("user", "How can we simplify the site and avoid stupid menus?"),
      message("assistant", "I recommend replacing repeated forms with one shared record."),
    ];
    const replace = vi.fn(() => true);
    if (scenario === "echoed complaint")
      vi.mocked(requestUpgrade).mockResolvedValueOnce(
        "Replace the stupid menus with direct controls.",
      );
    else if (scenario === "unavailable")
      vi.mocked(requestUpgrade).mockRejectedValueOnce(new Error("Timeout"));
    else vi.mocked(requestUpgrade).mockResolvedValueOnce("NO_CHANGE").mockResolvedValueOnce(draft);
    await using _screen = await render(
      <PromptUpgradeButton prompt={draft} messages={messages} onReplace={replace}>
        <span>Compare</span>
      </PromptUpgradeButton>,
    );
    await page.getByRole("button", { name: "Upgrade prompt", exact: true }).click();
    await expect.element(page.getByRole("button", { name: "Undo prompt upgrade" })).toBeVisible();
    expect(vi.mocked(requestUpgrade).mock.calls[0]?.[0].history).toEqual(
      messages.slice(-2).map(({ role, text }) => ({ role, text })),
    );
    expect(replace).toHaveBeenCalledExactlyOnceWith(
      draft,
      scenario === "echoed complaint"
        ? "Replace the menus with direct controls."
        : expect.stringContaining("Implement the proposed changes"),
    );
    await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  },
);

it("does not poison a thread when earlier messages say do not send an email or use --local-only", async () => {
  vi.clearAllMocks();
  const { thread, updatedAt } = makeThreadProjectionFixture();
  const message = (
    role: "user" | "assistant",
    text: string,
  ): OrchestrationV2ConversationMessage => ({
    id: MessageId.make(text),
    threadId: thread.id,
    runId: null,
    nodeId: null,
    role,
    text,
    attachments: [],
    streaming: false,
    createdBy: role === "user" ? "user" : "agent",
    creationSource: role === "user" ? "web" : "provider",
    createdAt: updatedAt,
    updatedAt,
  });
  const messages = [
    message("user", "Draft the negotiation email, do not send it yet, and run checks with --local-only."),
    message("assistant", "Here is the draft email. I did not send it."),
  ];
  const draft = "Wait, also tighten the opening paragraph and check the severance numbers.";
  const rewrite = "Tighten the opening paragraph of the draft email and verify the severance calculations without sending it.";
  const replace = vi.fn(() => true);
  vi.mocked(requestUpgrade).mockResolvedValueOnce(rewrite);
  await using _screen = await render(
    <PromptUpgradeButton prompt={draft} messages={messages} onReplace={replace}>
      <span>Compare</span>
    </PromptUpgradeButton>,
  );
  await page.getByRole("button", { name: "Upgrade prompt", exact: true }).click();
  await expect.element(page.getByRole("button", { name: "Undo prompt upgrade" })).toBeVisible();
  expect(requestUpgrade).toHaveBeenCalledTimes(1);
  expect(replace).toHaveBeenCalledExactlyOnceWith(draft, rewrite);
});

it("still holds drafts locally when the thread bans cloud models or includes a credential", async () => {
  vi.clearAllMocks();
  const replace = vi.fn(() => true);
  await using _screen = await render(
    <PromptUpgradeButton
      prompt={`Summarize this credential ${"password"}=Tr0ub4dor!9`}
      messages={undefined}
      onReplace={replace}
    >
      <span>Compare</span>
    </PromptUpgradeButton>,
  );
  await page.getByRole("button", { name: "Upgrade prompt", exact: true }).click();
  expect(requestUpgrade).not.toHaveBeenCalled();
  expect(replace).not.toHaveBeenCalled();
});

it("allows 9231-char drafts with 'nothing else changed', 'local-only' prose, and 'Strategic Imagination'", async () => {
  vi.clearAllMocks();
  const { thread, updatedAt } = makeThreadProjectionFixture();
  const message = (
    role: "user" | "assistant",
    text: string,
  ): OrchestrationV2ConversationMessage => ({
    id: MessageId.make(text.slice(0, 48) + role),
    threadId: thread.id,
    runId: null,
    nodeId: null,
    role,
    text,
    attachments: [],
    streaming: false,
    createdBy: role === "user" ? "user" : "agent",
    creationSource: role === "user" ? "web" : "provider",
    createdAt: updatedAt,
    updatedAt,
  });
  const longDraft =
    "Use Strategic Imagination to update the tables. " +
    "Verify every row against the local-only offline store and confirm no plaintext bearer token remains. ".repeat(
      90,
    ) +
    "Confirm table formatting is intact, and nothing else changed. Do not upload or share this outside.";
  const messages = [
    message("user", "Do not send the email or upload anything."),
    message("assistant", "Understood. Earlier rules also mentioned no cloud models as an example."),
  ];
  const rewrite =
    "Update every table against the offline store, verify formatting is intact with nothing else changed, and do not send, upload, or share anything externally.";
  const replace = vi.fn(() => true);
  vi.mocked(requestUpgrade).mockResolvedValueOnce(rewrite);
  await using _screen = await render(
    <PromptUpgradeButton prompt={longDraft} messages={messages} onReplace={replace}>
      <span>Compare</span>
    </PromptUpgradeButton>,
  );
  await page.getByRole("button", { name: "Upgrade prompt", exact: true }).click();
  await expect.element(page.getByRole("button", { name: "Undo prompt upgrade" })).toBeVisible();
  expect(requestUpgrade).toHaveBeenCalledTimes(1);
  expect(replace).toHaveBeenCalledExactlyOnceWith(longDraft, rewrite);
});

it.each([
  {
    name: "quota exhausted (503)",
    error: Object.assign(new Error("Upgrade quota exhausted"), { code: "quota_exhausted", status: 503 }),
    expectedStatus: "Upgrade models are currently rate-limited (quota reached). Wait for quota to reset or check Limits, then click Retry upgrade.",
  },
  {
    name: "busy (429)",
    error: Object.assign(new Error("Editor busy"), { code: "busy", status: 429 }),
    expectedStatus: "All local upgrade slots are busy right now. Wait a moment, then click Retry upgrade.",
  },
  {
    name: "timeout",
    error: Object.assign(new Error("Upgrade timed out"), { code: "timeout" }),
    expectedStatus: "Upgrade timed out before the editor finished. Click Retry upgrade, or edit your draft locally.",
  },
  {
    name: "service unreachable",
    error: Object.assign(new Error("Local upgrade service is not reachable"), { code: "service_unreachable" }),
    expectedStatus: "Local upgrade service isn't reachable. Run t3-upgrade-doctor to restart it, then click Retry upgrade.",
  },
  {
    name: "unconfigured (409)",
    error: Object.assign(new Error("Editor unconfigured"), { code: "unconfigured", status: 409 }),
    expectedStatus: "No text-generation model is configured for upgrades. Select a text-generation model in Settings, then click Retry upgrade.",
  },
  {
    name: "backend error (503)",
    error: Object.assign(new Error("Editor unavailable"), { code: "backend_error", status: 503 }),
    expectedStatus: "Upgrade model couldn't respond right now. Click Retry upgrade to try again, or edit your draft locally.",
  },
])(
  "shows what is holding up a failed upgrade ($name) and recovers on Retry upgrade",
  async ({ error, expectedStatus }) => {
    vi.clearAllMocks();
    const replace = vi.fn(() => true);
    vi.mocked(requestUpgrade).mockRejectedValueOnce(error).mockResolvedValueOnce(sortingRewrite);
    await using _screen = await render(
      <PromptUpgradeButton prompt={sortingDraft} messages={undefined} onReplace={replace}>
        <span>Compare</span>
      </PromptUpgradeButton>,
    );

    await page.getByRole("button", { name: "Upgrade prompt", exact: true }).click();

    const retry = page.getByRole("button", { name: "Retry prompt upgrade" });
    await expect.element(retry).toBeVisible();
    await expect.element(page.getByText("Retry upgrade")).toBeVisible();
    await expect.element(page.getByRole("status")).toHaveTextContent(expectedStatus);
    expect(replace).not.toHaveBeenCalled();

    await retry.click();

    await expect.element(page.getByRole("button", { name: "Undo prompt upgrade" })).toBeVisible();
    expect(requestUpgrade).toHaveBeenCalledTimes(2);
    expect(replace).toHaveBeenCalledExactlyOnceWith(sortingDraft, sortingRewrite);
  },
);

it("surfaces specific local-editing hold-up reasons and clears them when the draft changes", async () => {
  vi.clearAllMocks();
  const replace = vi.fn(() => true);
  const button = (prompt: string) => (
    <PromptUpgradeButton prompt={prompt} messages={undefined} onReplace={replace}>
      <span>Compare</span>
    </PromptUpgradeButton>
  );
  await using screen = await render(button("Stop."));
  await page.getByRole("button", { name: "Upgrade prompt", exact: true }).click();
  await expect.element(page.getByRole("button", { name: "Edit draft locally" })).toBeVisible();
  await expect.element(page.getByText("Edit locally")).toBeVisible();
  await expect
    .element(page.getByRole("status"))
    .toHaveTextContent(
      "Short stop or literal-reply drafts need local editing. Nothing was sent. Edit locally or add what you want done next.",
    );
  expect(requestUpgrade).not.toHaveBeenCalled();

  await screen.rerender(button(sortingDraft));
  await expect
    .element(page.getByRole("button", { name: "Upgrade prompt", exact: true }))
    .toBeVisible();
});

it("keeps the composer empty on a known refusal, even with an old offer", async () => {
  vi.clearAllMocks();
  const { thread, updatedAt } = makeThreadProjectionFixture();
  const message = (
    role: "user" | "assistant",
    text: string,
  ): OrchestrationV2ConversationMessage => ({
    id: MessageId.make(text),
    threadId: thread.id,
    runId: null,
    nodeId: null,
    role,
    text,
    attachments: [],
    streaming: false,
    createdBy: role === "user" ? "user" : "agent",
    creationSource: role === "user" ? "web" : "provider",
    createdAt: updatedAt,
    updatedAt,
  });
  const replace = vi.fn(() => true);
  vi.mocked(requestUpgrade).mockRejectedValueOnce(
    Object.assign(new Error("refused"), { code: "brief_refused", detail: "withdrawn" }),
  );
  await using _screen = await render(
    <PromptUpgradeButton
      prompt=""
      suggestedPrompt="Stale idea"
      messages={[
        message("user", "Make catalog exports repeatable across projects."),
        message("assistant", "The catalogue export result was withdrawn."),
      ]}
      onReplace={replace}
    >
      <span>Compare</span>
    </PromptUpgradeButton>,
  );
  await page.getByRole("button", { name: "Upgrade prompt", exact: true }).click();
  await expect
    .element(page.getByRole("status"))
    .toHaveTextContent("The result was withdrawn. The composer is unchanged. No model was called.");
  expect(requestUpgrade).toHaveBeenCalledTimes(1);
  expect(replace).not.toHaveBeenCalled();
  await expect.element(page.getByRole("button", { name: "Check again for a brief" })).toBeVisible();
});

it("forwards threadId and runKey to requestUpgrade for thin-client server resolution", async () => {
  vi.clearAllMocks();
  const replace = vi.fn(() => true);
  vi.mocked(requestUpgrade).mockResolvedValueOnce(sortingRewrite);
  await using _screen = await render(
    <PromptUpgradeButton
      prompt={sortingDraft}
      messages={undefined}
      threadId="thread-xyz"
      runKey="thread-xyz:run-7:7"
      onReplace={replace}
    >
      <span>Compare</span>
    </PromptUpgradeButton>,
  );
  await page.getByRole("button", { name: "Upgrade prompt", exact: true }).click();
  await expect.element(page.getByRole("button", { name: "Undo prompt upgrade" })).toBeVisible();
  expect(vi.mocked(requestUpgrade).mock.calls[0]?.[0]).toMatchObject({
    draft: sortingDraft,
    threadId: "thread-xyz",
    runKey: "thread-xyz:run-7:7",
  });
});
