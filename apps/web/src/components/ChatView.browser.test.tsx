import {
  scopeProjectRef,
  scopeThreadRef,
  scopedThreadKey,
} from "@t3tools/client-runtime/environment";
import {
  EventId,
  MessageId,
  ProviderThreadId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import {
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ThreadLaunchInput,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import {
  COMPOSER_CONTEXT_CLIPBOARD_MIME,
  decodeComposerContextFragment,
} from "@t3tools/shared/composerContextClipboard";
import { formatComposerContextReference } from "@t3tools/shared/composerContextReferences";
import type * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { expect, it, vi } from "vite-plus/test";
import { cdp, page, userEvent } from "vite-plus/test/browser";

// The route loads ChatView lazily, and its first transform (React Compiler over ~4k lines)
// takes 6-11s; importing it here keeps that out of the test's timeout.
import "~/components/ChatView";
import { deriveTimelineWorking } from "~/components/ChatView.logic";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentThreadDetails } from "~/state/threads";
import {
  composerFileNeedsReattach,
  DraftId,
  readComposerDraftPrompt,
  useComposerDraftStore,
} from "~/composerDraftStore";
import { buildMessageContext } from "~/lib/composerContextRecords";
import {
  forgetVoiceRecording,
  readVoiceRecording,
  saveVoiceRecording,
} from "~/lib/voiceRecordingStore";
import { useRightPanelStore } from "~/rightPanelStore";
import {
  addPreparingComposerImages,
  removePreparingComposerImages,
} from "~/components/chat/preparingComposerImages";
import { buildAskAboutPullRequestHandoff } from "~/components/pullRequest/pullRequestDetail.logic";
import { writeHandoffToComposer } from "~/components/pullRequest/usePullRequestActions";
import { openThreadPopout, threadPopoutWindow } from "~/threadPopoutStore";
import {
  CLAUDE_PROVIDER,
  CODEX_PROVIDER,
  ENVIRONMENT_ID,
  PROJECT_ID,
  answerRpc,
  dispatchedCommands,
  installFakeEnvironment,
  pushThreadEvent,
  rejectPendingCommand,
  threadWithHistory,
  type FakeDriver,
  type FakeThread,
} from "../../test/fakeEnvironment";
import { openApp } from "../../test/openApp";
import { act, stubGlobal } from "../../test/render";

const desktopSuggestionSettings = {
  promptSuggestionsEnabled: true,
  textGenerationModelSelection: { instanceId: "opencode", model: "test" },
  providerInstances: { opencode: { driver: "opencode", enabled: true, usageAccess: "allowed" } },
};

const PNG = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  ),
  (char) => char.charCodeAt(0),
);

/** Accepts every attachment upload without sending its bytes, until disposed. */
function acceptAttachmentUploads(): Disposable {
  const mint = answerRpc(WS_METHODS.attachmentsCreateUploadUrl, () =>
    Effect.succeed({ attachmentId: "upload-1", relativeUrl: "/upload", expiresAt: 0 }),
  );
  // Sending verifies each ready upload still exists on the server.
  const verify = answerRpc(WS_METHODS.assetsCreateUrl, () =>
    Effect.succeed({ relativeUrl: "/upload-1", expiresAt: 0 }),
  );
  const status = vi.spyOn(XMLHttpRequest.prototype, "status", "get").mockReturnValue(200);
  const send = vi.spyOn(XMLHttpRequest.prototype, "send").mockImplementation(function (
    this: XMLHttpRequest,
  ) {
    queueMicrotask(() => this.dispatchEvent(new ProgressEvent("load")));
  });
  return {
    [Symbol.dispose]: () => {
      send.mockRestore();
      status.mockRestore();
      mint[Symbol.dispose]();
      verify[Symbol.dispose]();
    },
  };
}

// One input event, where typing a key at a time takes seconds on a loaded CI runner.
const insertText = (text: string) => cdp().send("Input.insertText", { text });

/** Holds every call to `method` until `release`, then ends it with `end`, until disposed. */
class LaunchRefused extends Schema.TaggedError<LaunchRefused>()("LaunchRefused", {}) {}

function holdRpc<Input>(method: string, end: Effect.Effect<never, Error>) {
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const calls: Input[] = [];
  const answer = answerRpc(method, (input: Input) => {
    calls.push(input);
    return Effect.promise(() => held).pipe(Effect.andThen(end));
  });
  return { calls, release, [Symbol.dispose]: () => answer[Symbol.dispose]() };
}

// The socket is the only fake layer.
vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

// Null runs the real compression; a test sets it to hold an image in preparation.
const compression = vi.hoisted(() => ({ gate: null as Promise<void> | null }));
vi.mock(import("~/lib/imageCompression"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    prepareImageForAttachment: async (...args) => {
      await compression.gate;
      return actual.prepareImageForAttachment(...args);
    },
  };
});

it("a new draft does not load its reserved thread before the server lists it", async () => {
  using _environment = installFakeEnvironment([]);
  using fetchSpy = vi.spyOn(globalThis, "fetch");
  const draftId = DraftId.make("draft-27443");
  const threadId = ThreadId.make("thread-27443");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, { threadId });

  await using _app = await openApp(`/draft/${draftId}`);
  await expect.element(page.getByTestId("composer-editor")).toBeVisible();
  // The shell snapshot has arrived once the sidebar lists the project, so the connection is up.
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();

  const threadRequests = fetchSpy.mock.calls
    .map(([input]) => String(input instanceof Request ? input.url : input))
    .filter((url) => url.includes(`/api/orchestration/threads/${threadId}/`));
  // A 404 here marks the thread deleted, and the view never loads it once the send creates it.
  expect(threadRequests).toEqual([]);
});

it.each([false, true])(
  "a first New worktree send reaches launch while Git status is pending (suggestions %s)",
  async (promptSuggestionsEnabled) => {
    using _environment = installFakeEnvironment([], { settings: { promptSuggestionsEnabled } });
    using _refs = answerRpc(WS_METHODS.vcsListRefs, () =>
      Effect.succeed({
        refs: [],
        isRepo: true,
        hasPrimaryRemote: false,
        nextCursor: null,
        totalCount: 0,
      }),
    );
    using _layoutCommands = answerRpc(WS_METHODS.workspaceLayoutCommands, () =>
      Effect.succeed({ commands: [] }),
    );
    using launch = holdRpc<OrchestrationV2ThreadLaunchInput>(
      ORCHESTRATION_V2_WS_METHODS.launchThread,
      Effect.fail(new LaunchRefused()),
    );
    const draftId = DraftId.make(`draft-git-status-pending-${promptSuggestionsEnabled}`);
    useComposerDraftStore
      .getState()
      .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
        threadId: ThreadId.make(`thread-git-status-pending-${promptSuggestionsEnabled}`),
        envMode: "worktree",
        workspaceExplicit: true,
      });
    await using _app = await openApp(`/draft/${draftId}`);
    const editor = page.getByTestId("composer-editor");
    await expect.element(editor).toBeVisible();
    await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();
    await userEvent.click(editor);
    await insertText("Start without waiting for status");
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() => expect(launch.calls).toHaveLength(1));
    expect(launch.calls[0]?.workspaceStrategy).toEqual({ type: "worktree" });
    const projectCheck = page.getByText("Check project and base branch", { exact: true }).first();
    await expect.element(projectCheck).toBeVisible();
    const setup = page.getByRole("region", { name: "Worktree setup" });
    await expect.element(setup.getByText("Check out files")).toBeVisible();
    await expect.element(setup.getByText("Start agent")).toBeVisible();
    await userEvent.click(setup.getByRole("button", { name: "Details" }));
    await expect.element(setup.getByText("Project", { exact: true })).toBeVisible();
    launch.release();
    await expect.element(projectCheck).not.toBeInTheDocument();
    await expect.element(editor).toHaveTextContent("Start without waiting for status");
  },
);

it("offers a prompt upgrade on a new draft without sending it", async () => {
  using _environment = installFakeEnvironment([], { settings: desktopSuggestionSettings });
  using fetchSpy = vi.spyOn(globalThis, "fetch");
  const draftId = DraftId.make("draft-upgrade");
  const threadId = ThreadId.make("thread-upgrade");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, { threadId });

  await using _app = await openApp(`/draft/${draftId}`);
  await expect.element(page.getByTestId("composer-editor")).toBeVisible();
  // The shell snapshot has arrived once the sidebar lists the project, so the connection is up.
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();

  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  await userEvent.keyboard("{Tab}");
  expect(editor.element().textContent).toBe("");
  await userEvent.click(editor);
  await userEvent.keyboard("Make this work offline.");
  await page.getByRole("button", { name: "Compare assignments", exact: true }).click();
  await expect.element(page.getByText(/Let me finish the next edit/)).toBeVisible();
  expect(editor.element().textContent).toBe("Make this work offline.");
  await page.getByRole("button", { name: "Use assignment" }).click();
  await vi.waitFor(() => expect(editor.element().textContent).toContain("local record of changes"));
  expect(editor.element().textContent).not.toContain("prompt-upgrade");
  expect(dispatchedCommands().map((command) => command.type)).not.toContain("message.dispatch");
  const threadRequests = fetchSpy.mock.calls
    .map(([input]) => String(input instanceof Request ? input.url : input))
    .filter((url) => url.includes(`/api/orchestration/threads/${threadId}/`));
  // A 404 here marks the thread deleted, and the view never loads it once the send creates it.
  expect(threadRequests).toEqual([]);
});

it.each(["image only", "text with an image"] as const)(
  "a failed first send (%s) keeps the new draft and lets the user copy any failed message text",
  async (kind) => {
    using _environment = installFakeEnvironment([]);
    const slug = kind.replaceAll(" ", "-");
    const draftId = DraftId.make(`draft-${slug}-refused`);
    useComposerDraftStore
      .getState()
      .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
        threadId: ThreadId.make(`thread-${slug}-refused`),
      });
    // A refusal fails at once; an interrupted launch would wait for a reconnect and be resent.
    using launch = holdRpc(
      ORCHESTRATION_V2_WS_METHODS.launchThread,
      Effect.fail(new LaunchRefused()),
    );
    await using _app = await openApp(`/draft/${draftId}`);
    using _uploads = acceptAttachmentUploads();
    const editor = page.getByTestId("composer-editor");
    await expect.element(editor).toBeVisible();
    // The send needs the project, which arrives with the shell snapshot.
    await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();

    // Each case starts blank, so the pasted image sits beside the text rather than inline.
    expect(editor.element().textContent).toBe("");
    await userEvent.click(editor);
    const clipboardData = new DataTransfer();
    clipboardData.items.add(new File([PNG], "shot.png", { type: "image/png" }));
    editor
      .element()
      .dispatchEvent(
        new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
      );
    await expect.element(page.getByRole("img", { name: "shot.png" })).toBeVisible();
    if (kind === "text with an image") await insertText("Describe this");
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() => expect(launch.calls).toHaveLength(1));
    await userEvent.keyboard("next draft");
    await expect.element(editor).toHaveTextContent("next draft");
    launch.release();

    await expect.element(page.getByText("Message not sent")).toBeVisible();
    await expect.element(editor).toHaveTextContent("next draft");
    if (kind === "image only") {
      // With no text there is nothing to copy.
      expect(page.getByText("Copy message", { exact: true }).query()).toBeNull();
      return;
    }

    const copied = new DataTransfer();
    using _copyText = vi
      .spyOn(navigator.clipboard, "writeText")
      .mockImplementation(async (text) => {
        copied.setData("text/plain", text);
      });
    using _copy = vi.spyOn(navigator.clipboard, "write").mockImplementation(async (items) => {
      for (const item of items) {
        for (const type of item.types) {
          const blob = await item.getType(type);
          if (type.startsWith("image/")) copied.items.add(new File([blob], "shot.png", { type }));
          else copied.setData(type, await blob.text());
        }
      }
    });
    await page.getByRole("button", { name: "Copy message", exact: true }).click();
    await vi.waitFor(() => expect(copied.getData("text/plain")).toContain("Describe this"));
    await editor.click();
    await act(() =>
      editor
        .element()
        .dispatchEvent(
          new ClipboardEvent("paste", { clipboardData: copied, bubbles: true, cancelable: true }),
        ),
    );
    expect(editor.element().textContent).toContain("Describe this");
    await vi.waitFor(() =>
      expect(page.getByRole("img", { name: "shot.png" }).elements()).toHaveLength(1),
    );
  },
);

it.each(["new", "existing"] as const)(
  "Enter while an image compresses shows a cancellable banner, cancels on edit or Esc, and still sends after leaving a %s thread",
  async (kind) => {
    const thread = threadWithHistory(`upload-wait-${kind}`, 1);
    const other = threadWithHistory(`upload-wait-other-${kind}`, 1);
    using _environment = installFakeEnvironment(kind === "existing" ? [thread, other] : [other], {
      acceptCommands: true,
    });
    const draftId = DraftId.make(`draft-upload-wait-${kind}`);
    if (kind === "new") {
      useComposerDraftStore
        .getState()
        .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
          threadId: thread.id,
        });
    }
    using launch = holdRpc(ORCHESTRATION_V2_WS_METHODS.launchThread, Effect.interrupt);
    await using app = await openApp(
      kind === "new" ? `/draft/${draftId}` : `/${ENVIRONMENT_ID}/${thread.id}`,
    );
    const compressed = Promise.withResolvers<void>();
    compression.gate = compressed.promise;
    using _compression = { [Symbol.dispose]: () => (compression.gate = null) };
    using _uploads = acceptAttachmentUploads();
    const editor = page.getByTestId("composer-editor");
    await expect.element(editor).toBeVisible();
    await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();

    await userEvent.click(editor);
    const clipboardData = new DataTransfer();
    clipboardData.items.add(new File([PNG], "shot.png", { type: "image/png" }));
    editor
      .element()
      .dispatchEvent(
        new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
      );

    // Enter arms the send and shows the banner plus a disabled spinner button.
    await userEvent.keyboard("check image{Enter}");
    await expect.element(page.getByText("Sending once image is ready")).toBeVisible();
    const waitingButton = page.getByRole("button", { name: "Sending when ready", exact: true });
    await expect.element(waitingButton).toBeDisabled();
    await expect.element(waitingButton).toHaveAttribute("aria-busy", "true");

    // Typing disarms the queued send and keeps the edit.
    await userEvent.keyboard(" now");
    await expect.element(page.getByText("Sending once image is ready")).not.toBeInTheDocument();
    await expect.element(editor).toHaveTextContent("check image now");

    // Enter arms again; Esc cancels cleanly.
    await userEvent.keyboard("{Enter}");
    await expect.element(page.getByText("Sending once image is ready")).toBeVisible();
    await userEvent.keyboard("{Escape}");
    await expect.element(page.getByText("Sending once image is ready")).not.toBeInTheDocument();

    // Enter arms again; leaving the thread still sends once the image is ready.
    await userEvent.keyboard("{Enter}");
    await expect.element(page.getByText("Sending once image is ready")).toBeVisible();
    await app.router.navigate({ to: `/${ENVIRONMENT_ID}/${other.id}` });
    await expect.element(page.getByText(`Answer 0 for upload-wait-other-${kind}.`)).toBeVisible();

    compressed.resolve();
    await vi.waitFor(() => {
      if (kind === "new") {
        expect(launch.calls).toHaveLength(1);
      } else {
        expect(dispatchedCommands()).toContainEqual(
          expect.objectContaining({
            type: "message.dispatch",
            threadId: thread.id,
            attachments: [expect.objectContaining({ type: "image", id: "upload-1" })],
          }),
        );
      }
    });
    launch.release();
  },
);

it("keeps the original human prompt across a server restart, then dismisses the resumed hint", async () => {
  const thread = threadWithHistory("restart-brief", 2);
  const other = threadWithHistory("unrelated-assignment", 1);
  const original = thread.runs[0]!;
  const resumed = { ...thread.runs[1]!, restartContinuationOfRunId: original.id };
  const base = {
    threadId: thread.id,
    nodeId: null,
    streaming: false,
    attachments: [],
    createdAt: original.requestedAt,
    updatedAt: resumed.requestedAt,
  };
  const messages: FakeThread["messages"] = [
    {
      ...base,
      runId: original.id,
      id: original.userMessageId,
      role: "user",
      createdBy: "user",
      creationSource: "web",
      text: "Improve the composer suggestions.",
    },
    {
      ...base,
      runId: resumed.id,
      id: resumed.userMessageId,
      role: "user",
      createdBy: "agent",
      creationSource: "server",
      text: "Resume the turn.",
      notification: { source: { kind: "system" }, outcome: "updated", summary: "Restart" },
    },
    {
      ...base,
      runId: resumed.id,
      id: MessageId.make("resumed-answer"),
      role: "assistant",
      createdBy: "agent",
      creationSource: "provider",
      text: "Research quality remains unverified across providers.",
    },
  ];
  using _environment = installFakeEnvironment(
    [{ ...thread, runs: [{ ...original, status: "cancelled" }, resumed], messages }, other],
    { settings: desktopSuggestionSettings },
  );
  promptSuggester.mockResolvedValueOnce(
    JSON.stringify({
      text: "Let the composer suggestions turn a successful result into a reusable benchmark across every provider, and treat it as a failure if local checks pass while a restarted session loses the original human goal.",
      options: [
        {
          move: "verify_cycle",
          label: "Verify across providers",
          reason: "Research quality remains unverified across providers.",
          text: "Let the composer suggestions turn a successful result into a reusable benchmark across every provider, and treat it as a failure if local checks pass while a restarted session loses the original human goal.",
        },
      ],
    }),
  );
  using _suggestion = answerRpc(ORCHESTRATION_V2_WS_METHODS.subscribePromptSuggestion, () =>
    Stream.make(null).pipe(Stream.concat(Stream.never)),
  );
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
  await expect.element(page.getByText(/composer suggestions/)).toBeVisible();
  await router.navigate({ to: `/${ENVIRONMENT_ID}/${other.id}` });
  await expect.element(page.getByText(`Answer 0 for ${other.id}.`)).toBeVisible();
  await expect
    .element(page.getByText(/reusable capability.*composer suggestions/i))
    .not.toBeInTheDocument();
  await router.navigate({ to: `/${ENVIRONMENT_ID}/${thread.id}` });
  await expect.element(page.getByText(/composer suggestions/)).toBeVisible();
  await page.getByRole("button", { name: "Compare assignments", exact: true }).click();
  await page.getByRole("button", { name: "Use assignment" }).click();
  const editor = page.getByTestId("composer-editor");
  await vi.waitFor(() =>
    expect(editor.element().textContent).toContain("composer suggestions turn a successful result"),
  );
  expect(editor.element().textContent).not.toContain("Resume the turn");
  await page.getByRole("button", { name: "Undo prompt upgrade" }).click();
  await vi.waitFor(() => expect(editor.element().textContent).toBe(""));
  expect(dispatchedCommands().map((command) => command.type)).not.toContain("message.dispatch");
  await userEvent.click(editor);
  await userEvent.keyboard("{Tab}");
  await vi.waitFor(() =>
    expect(editor.element().textContent).toMatch(/composer suggestions turn a successful result/i),
  );
  expect(editor.element().textContent).not.toContain("Resume the turn");
  await userEvent.keyboard("{ControlOrMeta>}a{/ControlOrMeta}{Backspace}");
  await vi.waitFor(() => expect(editor.element().textContent).toBe(""));
  await userEvent.keyboard("draft stays mine{Tab}");
  await vi.waitFor(() => expect(editor.element().textContent).toBe("draft stays mine"));
  await userEvent.click(editor);
  await userEvent.keyboard("{ControlOrMeta>}a{/ControlOrMeta}{Backspace}");
  await vi.waitFor(() => expect(editor.element().textContent).toBe(""));
  await expect.element(page.getByRole("button", { name: "Use suggested prompt" })).toBeVisible();
  await userEvent.keyboard("{Escape}");
  expect(dispatchedCommands().map((command) => command.type)).not.toContain("message.dispatch");
  await expect
    .element(page.getByRole("button", { name: "Use suggested prompt" }))
    .not.toBeInTheDocument();
  await expect
    .element(page.getByRole("button", { name: "Compare assignments", exact: true }))
    .toBeVisible();
});

it("upgrades a follow-up or an existing draft without sending or losing edits", async () => {
  const thread = threadWithHistory("prompt-upgrade-existing", 1);
  using _environment = installFakeEnvironment([thread], {
    settings: desktopSuggestionSettings,
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
  const editor = page.getByTestId("composer-editor");
  const upgrade = page.getByRole("button", { name: "Compare assignments", exact: true });
  const undo = page.getByRole("button", { name: "Undo prompt upgrade" });
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  await expect.element(upgrade).toBeVisible();
  await upgrade.click();
  await expect.element(page.getByText(/Type the outcome/)).toBeVisible();
  await userEvent.keyboard("{Escape}");
  expect(editor.element().textContent).toBe("");
  await userEvent.click(editor);
  await userEvent.keyboard("Detect when an old skill stops working.");
  await upgrade.click();
  await expect.element(page.getByText(/Trace one lost behavior/)).toBeVisible();
  await page.getByRole("button", { name: "Remove a step" }).click();
  await expect.element(page.getByText(/compensate for a limitation/)).toBeVisible();
  await page.getByRole("button", { name: "Recover a lost behavior" }).click();
  await page.getByRole("button", { name: "Use assignment" }).click();
  await vi.waitFor(() => expect(editor.element().textContent).toContain("Trace one lost behavior"));
  expect(editor.element().textContent).toContain("Detect when an old skill stops working.");
  expect(editor.element().textContent).not.toContain("prompt-upgrade");
  await expect.element(undo).toBeVisible();
  await vi.waitFor(() => expect(editor.element().contains(document.activeElement)).toBe(true));
  await userEvent.keyboard(" Keep it private.");
  expect(editor.element().textContent?.endsWith(" Keep it private.")).toBe(true);
  await undo.click();
  await vi.waitFor(() =>
    expect(editor.element().textContent).toBe(
      "Detect when an old skill stops working. Keep it private.",
    ),
  );
  expect(dispatchedCommands().map((command) => command.type)).not.toContain("message.dispatch");
});

const promptEditor = vi.hoisted(() =>
  vi.fn<
    (
      input: { draft: string; history: readonly { role: string; text: string }[] },
      signal: AbortSignal,
    ) => Promise<string>
  >(),
);
const desktopEditorMock = vi.hoisted(() => ({ value: true }));
const upgradeEvents = vi.hoisted(() => vi.fn());
const promptSuggester = vi.hoisted(() =>
  vi
    .fn<
      (
        input: {
          runKey: string;
          goal: string;
          result: string;
          priorCapabilities: readonly string[];
        },
        signal: AbortSignal,
      ) => Promise<string>
    >()
    .mockRejectedValue(new Error("Editor unavailable")),
);
vi.mock("./chat/upgradeClient", () => ({
  requestUpgrade: promptEditor,
  requestSuggestion: promptSuggester,
  reportUpgradeEvent: upgradeEvents,
  desktopEditor: true,
  isDesktopEditor: () => desktopEditorMock.value,
}));

it("rewrites inline for a follow-up or an existing draft without sending or losing edits", async () => {
  const thread = threadWithHistory("prompt-upgrade-inline", 1);
  const run = thread.runs[0]!;
  // The timeline uses turn items, but the editor only reads projected conversation messages.
  const goal = "Detect when an old skill stops working.";
  const messages: FakeThread["messages"] = [
    {
      threadId: thread.id,
      runId: run.id,
      id: run.userMessageId,
      nodeId: null,
      role: "user",
      createdBy: "user",
      creationSource: "web",
      text: goal,
      streaming: false,
      attachments: [],
      createdAt: run.requestedAt,
      updatedAt: run.requestedAt,
    },
  ];
  using _environment = installFakeEnvironment([{ ...thread, messages }], {
    settings: desktopSuggestionSettings,
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
  const editor = page.getByTestId("composer-editor");
  const upgrade = page.getByRole("button", { name: "Upgrade prompt", exact: true });
  const undo = page.getByRole("button", { name: "Undo prompt upgrade" });
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  await expect.element(upgrade).toBeVisible();
  promptEditor.mockResolvedValueOnce("Recover the unfinished goal from this test.");
  await upgrade.click();
  await vi.waitFor(() => expect(editor.element().textContent).toContain("unfinished goal"));
  expect(promptEditor.mock.calls[0]?.[0]).toMatchObject({
    draft: "",
    history: [{ role: "user", text: goal }],
  });
  await undo.click();
  await vi.waitFor(() => expect(editor.element().textContent).toBe(""));
  await userEvent.click(editor);
  await userEvent.keyboard("Detect when an old skill stops working.");
  const delayed = Promise.withResolvers<string>();
  promptEditor.mockReturnValueOnce(delayed.promise);
  await upgrade.click();
  await userEvent.keyboard(" Test.");
  delayed.resolve("Obsolete suggestion");
  await vi.waitFor(() => expect(promptEditor.mock.calls.at(-1)?.[1].aborted).toBe(true));
  expect(editor.element().textContent).toBe("Detect when an old skill stops working. Test.");
  promptEditor.mockResolvedValueOnce(
    "Predict the next message the user will send. Return only the prompt.",
  ).mockResolvedValueOnce("NO_CHANGE");
  await upgrade.click();
  await vi.waitFor(() =>
    expect(editor.element().textContent).toBe("Detect when an old skill stops working. Test."),
  );
  const again = page.getByRole("button", { name: "Upgrade prompt again", exact: true });
  await expect.element(again).toBeVisible();
  promptEditor.mockResolvedValueOnce("Replay the old skill on a case it used to handle.");
  await again.click();
  await vi.waitFor(() =>
    expect(editor.element().textContent).toBe("Replay the old skill on a case it used to handle."),
  );
  await userEvent.keyboard(" Keep it private.");
  await undo.click();
  await vi.waitFor(() =>
    expect(editor.element().textContent).toBe(
      "Detect when an old skill stops working. Test. Keep it private.",
    ),
  );
  expect(dispatchedCommands().map((command) => command.type)).not.toContain("message.dispatch");
});

it("carries a post-success suggestion from preview through Tab, Upgrade, Undo, and a reopened second cycle", async () => {
  const firstBase = threadWithHistory("post-success-futures-1", 1);
  const run1 = firstBase.runs[0]!;
  const turn1Messages: FakeThread["messages"] = [
    {
      threadId: firstBase.id,
      runId: run1.id,
      id: run1.userMessageId,
      nodeId: null,
      role: "user",
      createdBy: "user",
      creationSource: "web",
      text: "Map seasonal rainfall across our three orchard blocks.",
      streaming: false,
      attachments: [],
      createdAt: run1.requestedAt,
      updatedAt: run1.requestedAt,
    },
    {
      threadId: firstBase.id,
      runId: run1.id,
      id: MessageId.make("orchard-answer-1"),
      nodeId: null,
      role: "assistant",
      createdBy: "agent",
      creationSource: "provider",
      text: "Delivered the seasonal rainfall table for all three orchard blocks.",
      streaming: false,
      attachments: [],
      createdAt: run1.completedAt!,
      updatedAt: run1.completedAt!,
    },
  ];
  const cycle1Suggestion =
    "Borrow actuarial reserve banding from insurance so dry weeks trigger preventive pruning before canopy wilt appears. Average rainfall across the three orchard blocks hides clustered dry spells, so treat it as a failure if logged checks look busy while trees still wilt.";
  const upgradedBrief =
    "Build a reusable orchard stress-banding tool using actuarial reserve thresholds from this rainfall table. Verify that clustered dry spells trigger preventive pruning without waiting for manual inspection, and fail the design if scheduled checks stay green while canopy wilt still occurs.";
  promptSuggester.mockResolvedValueOnce(cycle1Suggestion);
  using _environment = installFakeEnvironment([{ ...firstBase, messages: turn1Messages }], {
    settings: desktopSuggestionSettings,
  });
  using _suggestion = answerRpc(ORCHESTRATION_V2_WS_METHODS.subscribePromptSuggestion, () =>
    Stream.make(null).pipe(Stream.concat(Stream.never)),
  );
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${firstBase.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
  const editor = page.getByTestId("composer-editor");
  const upgrade = page.getByRole("button", { name: "Upgrade prompt", exact: true });
  const undo = page.getByRole("button", { name: "Undo prompt upgrade" });

  await expect.element(page.getByText(/actuarial reserve banding/)).toBeVisible();
  await userEvent.click(editor);
  await userEvent.keyboard("{Tab}");
  await vi.waitFor(() => expect(editor.element().textContent).toBe(cycle1Suggestion));

  promptEditor.mockResolvedValueOnce(upgradedBrief);
  await upgrade.click();
  await vi.waitFor(() => expect(editor.element().textContent).toBe(upgradedBrief));
  // Even though the cross-field suggestion introduced novel terms, Upgrade still received the completed exchange.
  expect(promptEditor.mock.calls.at(-1)?.[0].history).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ role: "user", text: expect.stringContaining("seasonal rainfall") }),
      expect.objectContaining({
        role: "assistant",
        text: expect.stringContaining("three orchard blocks"),
      }),
    ]),
  );

  await undo.click();
  await vi.waitFor(() => expect(editor.element().textContent).toBe(cycle1Suggestion));
  expect(dispatchedCommands().map((command) => command.type)).not.toContain("message.dispatch");

  // Reopen the thread after Cycle 1's upgraded assignment ran and delivered the tool.
  const secondBase = threadWithHistory("post-success-futures-2", 2);
  const sRun1 = secondBase.runs[0]!;
  const sRun2 = secondBase.runs[1]!;
  const turn2Messages: FakeThread["messages"] = [
    {
      threadId: secondBase.id,
      runId: sRun1.id,
      id: sRun1.userMessageId,
      nodeId: null,
      role: "user",
      createdBy: "user",
      creationSource: "web",
      text: "Map seasonal rainfall across our three orchard blocks.",
      streaming: false,
      attachments: [],
      createdAt: sRun1.requestedAt,
      updatedAt: sRun1.requestedAt,
    },
    {
      threadId: secondBase.id,
      runId: sRun1.id,
      id: MessageId.make("orchard-answer-2-1"),
      nodeId: null,
      role: "assistant",
      createdBy: "agent",
      creationSource: "provider",
      text: "Delivered the seasonal rainfall table for all three orchard blocks.",
      streaming: false,
      attachments: [],
      createdAt: sRun1.completedAt!,
      updatedAt: sRun1.completedAt!,
    },
    {
      threadId: secondBase.id,
      runId: sRun2.id,
      id: sRun2.userMessageId,
      nodeId: null,
      role: "user",
      createdBy: "user",
      creationSource: "web",
      text: upgradedBrief,
      streaming: false,
      attachments: [],
      createdAt: sRun2.requestedAt,
      updatedAt: sRun2.requestedAt,
    },
    {
      threadId: secondBase.id,
      runId: sRun2.id,
      id: MessageId.make("orchard-answer-2-2"),
      nodeId: null,
      role: "assistant",
      createdBy: "agent",
      creationSource: "provider",
      text: "Built the reusable orchard stress-banding tool with automated pruning alerts.",
      streaming: false,
      attachments: [],
      createdAt: sRun2.completedAt!,
      updatedAt: sRun2.completedAt!,
    },
  ];
  const cycle2Suggestion =
    "Feed actual post-pruning soil-moisture recovery back into the orchard stress-banding tool so next season's reserve thresholds recalibrate automatically. Even if alerts look active, treat it as a failure if pruning dates stay unchanged after a wet spring.";
  promptSuggester.mockResolvedValueOnce(cycle2Suggestion);
  using _reopenedEnv = installFakeEnvironment([{ ...secondBase, messages: turn2Messages }], {
    settings: desktopSuggestionSettings,
  });
  const reopenedRouter = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${secondBase.id}`] }),
  );
  await reopenedRouter.load();
  await using _reopenedApp = await render(<AppRoot router={reopenedRouter} />, { router: false });
  await expect.element(page.getByText(/post-pruning soil-moisture recovery/)).toBeVisible();
  expect(promptSuggester.mock.calls.at(-1)?.[0]).toEqual({
    byRun: true,
    runKey: `${secondBase.id}:${sRun2.id}:${sRun2.ordinal}`,
    threadId: secondBase.id,
  });
});

it("a file picked after the phone composer collapses still attaches", async () => {
  const thread = threadWithHistory("thread-40993", 1);
  using _environment = installFakeEnvironment([thread]);
  await page.viewport(390, 844);
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  using _uploads = acceptAttachmentUploads();
  const editor = page.getByTestId("composer-editor");
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  await userEvent.click(editor);
  await expect.element(page.getByRole("button", { name: "Attach files" })).toBeVisible();
  const input = document.querySelector<HTMLInputElement>(
    'form[data-chat-composer-form] input[type="file"]',
  );
  expect(input).not.toBeNull();

  // Opening the native picker blurs the editor, which collapses the phone composer.
  (editor.element() as HTMLElement).blur();
  await expect.element(page.getByRole("button", { name: "Attach files" })).not.toBeInTheDocument();
  const files = new DataTransfer();
  files.items.add(new File([PNG], "picked.png", { type: "image/png" }));
  input!.files = files.files;
  input!.dispatchEvent(new Event("change", { bubbles: true }));

  await expect.element(page.getByRole("img", { name: "picked.png" })).toBeVisible();
});

it("a stashed prompt ending in a file chip restores with the chip", async () => {
  using _environment = installFakeEnvironment([]);
  const draftId = DraftId.make("draft-28338");
  const drafts = useComposerDraftStore.getState();
  drafts.setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
    threadId: ThreadId.make("thread-28338"),
  });
  drafts.setPrompt(draftId, "Check [package.json](package.json) ");
  await using _app = await openApp(`/draft/${draftId}`);
  const chip = page.getByRole("button", { name: "Preview package.json" });
  await expect.element(chip).toBeVisible();
  // The stash shortcut is a no-op until the shell snapshot lists the project.
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();

  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  await userEvent.keyboard("{ControlOrMeta>}s{/ControlOrMeta}");
  await expect.element(chip).not.toBeInTheDocument();
  await userEvent.keyboard("{ControlOrMeta>}s{/ControlOrMeta}");

  await vi.waitFor(() => expect(editor.element().textContent).toContain("Check"));
  expect(editor.element().textContent).not.toContain("[package.json](package.json)");
  await expect.element(chip).toBeVisible();
});

// regression: #52584 "Ask a question" left the caret before the pull request chip, so `/` opened no menu
it("a draft opened with a pull request chip starts with the caret after the chip", async () => {
  using _environment = installFakeEnvironment([]);
  await using app = await openApp("/");
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();

  // Mirrors "Ask a question": open a new draft, then write the handoff once navigation resolves.
  const draftId = DraftId.make("draft-52584");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
      threadId: ThreadId.make("thread-52584"),
    });
  await act(async () => {
    await app.router.navigate({ to: "/draft/$draftId", params: { draftId } });
    writeHandoffToComposer(
      draftId,
      buildAskAboutPullRequestHandoff({
        number: 7,
        title: "Change README",
        url: "https://github.com/acme/widgets/pull/7",
        headBranch: "feature",
        baseBranch: "main",
        state: "open",
        isDraft: false,
      }),
    );
  });
  const editor = page.getByTestId("composer-editor");
  await expect.element(editor.getByRole("button", { name: /#7/ })).toBeVisible();
  await expect.element(editor).toHaveFocus();

  await insertText("/");
  // Typed text belongs after the chip; before it, `/` touches the chip's link and reads as a path.
  await vi.waitFor(() => expect(editor.element().textContent?.trimEnd().endsWith("/")).toBe(true));
});

it("a rejected send leaves the timeline when a new draft was typed meanwhile", async () => {
  const thread = threadWithHistory("rejected-send", 1);
  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    holdCommand: (command) => command.type === "message.dispatch",
  });
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();

  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  await userEvent.keyboard("Failed prompt{Enter}");
  await vi.waitFor(() =>
    expect(dispatchedCommands().map((command) => command.type)).toContain("message.dispatch"),
  );
  await expect.element(page.getByText("Failed prompt")).toBeVisible();
  await userEvent.keyboard("Next draft");

  await rejectPendingCommand("Attachment 'sample.png' cannot be sent.");

  await expect.element(page.getByText("Attachment 'sample.png' cannot be sent.")).toBeVisible();
  await expect.element(page.getByText("Failed prompt")).not.toBeInTheDocument();
  expect(editor.element().textContent).toContain("Next draft");
});

it("a send leaves a queued message alone that was opened for an edit before it ended", async () => {
  const history = threadWithHistory("rejected-send-edit", 1);
  const queuedRun = {
    ...history.runs[0]!,
    id: RunId.make("queued-run"),
    ordinal: 2,
    userMessageId: MessageId.make("queued-user"),
    status: "queued" as const,
    startedAt: null,
    completedAt: null,
  };
  const thread = { ...history, runs: [...history.runs, queuedRun] };
  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    holdCommand: (command) => command.type === "message.dispatch",
  });
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  await userEvent.keyboard("Failed prompt");
  // The send waits for this image, so it clears its draft after the edit opened.
  const image = { id: "image", name: "shot.png", file: new File([PNG], "shot.png"), hidden: false };
  const draftKey = scopedThreadKey(scopeThreadRef(ENVIRONMENT_ID, thread.id));
  addPreparingComposerImages(draftKey, [image]);
  await userEvent.keyboard("{Enter}");
  await userEvent.click(page.getByLabelText("Edit queued message"));
  // The placeholder of a queued run whose message is not loaded.
  await expect.element(editor).toHaveTextContent("Queued message");
  removePreparingComposerImages(draftKey, new Set([image.id]));
  await vi.waitFor(() =>
    expect(dispatchedCommands().map((command) => command.type)).toContain("message.dispatch"),
  );

  await rejectPendingCommand("The message was refused.");
  await expect.element(page.getByText("The message was refused.")).toBeVisible();
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({ type: "queued-run.edit", text: "Queued message" }),
    ),
  );
});

it("Enter on an empty prompt resumes an interrupted thread", async () => {
  const history = threadWithHistory("interrupted", 1);
  const interruptedRun = { ...history.runs[0]!, status: "interrupted" as const };
  const thread = { ...history, runs: [interruptedRun] };
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await expect.element(page.getByRole("button", { name: "Resume thread" })).toBeVisible();

  await userEvent.click(page.getByTestId("composer-editor"));
  await userEvent.keyboard("{Enter}");

  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({ manualContinuationOfRunId: interruptedRun.id }),
    ),
  );
});

it("Escape in the empty composer shows Stop as Stopping, like a click", async () => {
  const history = threadWithHistory("stopping", 1);
  const runningRun = { ...history.runs[0]!, status: "running" as const, completedAt: null };
  const thread = { ...history, runs: [runningRun] };
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await expect.element(page.getByRole("button", { name: "Stop generation" })).toBeVisible();

  await userEvent.click(page.getByTestId("composer-editor"));
  await userEvent.keyboard("{Escape}");

  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({ type: expect.stringMatching(/^(thread\.stop|run\.interrupt)$/) }),
    ),
  );
  // The accepted interrupt's events never arrive, so the run stays active, as it does while
  // the provider is still stopping.
  await expect
    .element(page.getByRole("button", { name: "Stopping" }), { timeout: 2_000 })
    .toBeDisabled();
});

it("/side sends the draft's attachments and context, and keeps them when it does not start", async () => {
  await page.viewport(1400, 900);
  const thread = threadWithHistory("side-attachments", 1);
  let holdFork = false;
  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    holdCommand: (command) => holdFork && command.type === "thread.fork",
  });
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  using _uploads = acceptAttachmentUploads();
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();

  const editor = page.getByRole("textbox", { name: `Message ${thread.title}`, exact: true });
  const image = page.getByRole("img", { name: "shot.png" });
  const sendImageToSideChat = async () => {
    await userEvent.click(editor);
    const clipboardData = new DataTransfer();
    clipboardData.items.add(new File([PNG], "shot.png", { type: "image/png" }));
    editor
      .element()
      .dispatchEvent(
        new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
      );
    await expect.element(image).toBeVisible();
    await insertText("/side what is this?");
    await userEvent.keyboard("{Enter}");
    await expect.element(image).not.toBeInTheDocument();
  };
  // The tab opens once the start finished; until then `/side` refuses another side chat.
  const sideChatTabs = page.getByRole("button", { name: "Side chat", exact: true });
  const sentMessage = async (fields: Record<string, unknown>, openTabs: number) => {
    await vi.waitFor(() =>
      expect(dispatchedCommands()).toContainEqual(
        expect.objectContaining({ type: "message.dispatch", ...fields }),
      ),
    );
    await expect.element(sideChatTabs).toHaveLength(openTabs);
  };

  await sendImageToSideChat();
  await sentMessage(
    {
      text: "what is this?",
      attachments: [expect.objectContaining({ type: "image", id: "upload-1" })],
      context: {
        version: 1,
        records: [expect.objectContaining({ kind: "image", attachmentId: "upload-1" })],
      },
    },
    1,
  );

  // A reply alone is enough to send.
  await page.getByRole("button", { name: "Reply to this response" }).first().click();
  await userEvent.click(editor);
  await insertText("/side ");
  await userEvent.keyboard("{Enter}");
  await sentMessage(
    {
      context: expect.objectContaining({
        records: [expect.objectContaining({ kind: "response" })],
      }),
    },
    2,
  );

  // A failed start puts the message back after the draft typed meanwhile.
  holdFork = true;
  await sendImageToSideChat();
  await insertText("next draft");
  await vi.waitFor(() =>
    expect(dispatchedCommands().filter((command) => command.type === "thread.fork")).toHaveLength(
      3,
    ),
  );
  await rejectPendingCommand("Side chats are paused.");
  await expect.element(image).toBeVisible();
  await vi.waitFor(() =>
    expect((editor.element() as HTMLElement).innerText.split("\n").filter(Boolean)).toEqual([
      "next draft",
      "/side what is this?",
    ]),
  );
});

it("/fork from the command menu leaves a draft with an image alone, as sending /fork does", async () => {
  await page.viewport(1400, 900);
  const thread = threadWithHistory("fork-attachments", 1);
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  using _uploads = acceptAttachmentUploads();
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();

  const editor = page.getByRole("textbox", { name: `Message ${thread.title}`, exact: true });
  await userEvent.click(editor);
  const clipboardData = new DataTransfer();
  clipboardData.items.add(new File([PNG], "shot.png", { type: "image/png" }));
  editor
    .element()
    .dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
  await expect.element(page.getByRole("img", { name: "shot.png" })).toBeVisible();
  await insertText("/fork");
  await userEvent.click(page.getByText("/fork", { exact: true }).last());

  await expect
    .poll(() => dispatchedCommands().filter((command) => command.type === "thread.fork"), {
      timeout: 1_000,
    })
    .toHaveLength(0);
  await expect.element(page.getByRole("img", { name: "shot.png" })).toBeVisible();
});

it("/side in a thread pop-out starts nothing and keeps the draft", async () => {
  const thread = threadWithHistory("side-popout", 1);
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  const prompt = "/side what is this?";
  useComposerDraftStore.getState().setPrompt(threadRef, prompt);

  expect(await openThreadPopout(threadRef, () => import("./threadPopoutChat"))).toBe(true);
  const popout = threadPopoutWindow(threadRef)!.document;
  const send = await vi.waitFor(() => {
    const button = popout.querySelector<HTMLButtonElement>('button[type="submit"]');
    expect(button?.disabled).toBe(false);
    return button!;
  });
  send.click();

  // The text once went to the thread as an ordinary message.
  await vi.waitFor(() =>
    expect(`${document.body.textContent}${popout.body.textContent}`).toContain(
      "Side chat not started",
    ),
  );
  expect(dispatchedCommands().map((sent) => sent.type)).not.toContain("message.dispatch");
  expect(readComposerDraftPrompt(threadRef)).toBe(prompt);
});

it("returns focus to the pop-out composer when one of its menus closes", async () => {
  const thread = threadWithHistory("menu-focus-popout", 1);
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  using _environment = installFakeEnvironment([thread]);
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();

  expect(await openThreadPopout(threadRef, () => import("./threadPopoutChat"))).toBe(true);
  const popoutWindow = threadPopoutWindow(threadRef)!;
  const popout = popoutWindow.document;
  const trigger = await vi.waitFor(() => {
    const button = popout.querySelector<HTMLButtonElement>('button[aria-label="GPT-5.4"]');
    expect(button).not.toBeNull();
    return button!;
  });
  // The main window keeps focus on its own field while the user works in the pop-out.
  const mainInput = document.body.appendChild(document.createElement("input"));
  using _mainInput = { [Symbol.dispose]: () => mainInput.remove() };
  mainInput.focus();

  await act(async () => {
    trigger.focus();
    trigger.click();
  });
  await vi.waitFor(() => expect(trigger.getAttribute("aria-expanded")).toBe("true"));
  const PopoutKeyboardEvent = (popoutWindow as typeof window).KeyboardEvent;
  await act(async () => {
    popout.activeElement?.dispatchEvent(
      new PopoutKeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
    );
  });

  await vi.waitFor(() => expect(trigger.getAttribute("aria-expanded")).toBe("false"));
  await vi.waitFor(() =>
    expect(popout.activeElement?.getAttribute("contenteditable")).toBe("true"),
  );
});

it("copies selected Markdown and user context chips in a thread pop-out", async () => {
  const baseThread = threadWithHistory("copy-popout", 1);
  const messageContext = buildMessageContext({
    terminalContexts: [
      {
        id: "term-popout-1",
        threadId: baseThread.id,
        createdAt: "2026-01-01T00:00:00.000Z",
        terminalId: "default",
        terminalLabel: "Terminal 1",
        lineStart: 1,
        lineEnd: 2,
        text: "echo popout-context-ok",
      },
    ],
    reviewComments: [],
    previewAnnotations: [],
  })!;
  const terminalRecord = messageContext.records[0]!;
  const userMessageText = `Check ${formatComposerContextReference(terminalRecord)} please`;
  const firstUserItem = baseThread.items[0]!;
  const thread = {
    ...baseThread,
    items: [
      firstUserItem.type === "user_message"
        ? { ...firstUserItem, text: userMessageText, context: messageContext }
        : firstUserItem,
      ...baseThread.items.slice(1),
    ],
  };
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  using _environment = installFakeEnvironment([thread]);
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  const answer = `Answer 0 for ${thread.id}.`;
  await expect.element(page.getByText(answer)).toBeVisible();

  expect(await openThreadPopout(threadRef, () => import("./threadPopoutChat"))).toBe(true);
  const popout = threadPopoutWindow(threadRef)!.document;
  const paragraph = await vi.waitFor(() => {
    const match = [...popout.querySelectorAll("p")].find((p) => p.textContent === answer);
    expect(match).toBeDefined();
    return match!;
  });
  const range = popout.createRange();
  range.selectNodeContents(paragraph);
  const selection = popout.getSelection()!;
  selection.removeAllRanges();
  selection.addRange(range);
  const clipboardData = new DataTransfer();
  paragraph.dispatchEvent(new ClipboardEvent("copy", { bubbles: true, clipboardData }));

  // The handler once read the main window's selection and left the copy to the browser.
  expect(clipboardData.getData("text/plain")).toBe(answer);

  // Context chips were dropped because the handler read the main window's empty selection.
  window.getSelection()?.removeAllRanges();
  const userParagraph = await vi.waitFor(() => {
    const match = [...popout.querySelectorAll("p")].find(
      (p) => p.textContent?.includes("Check") && p.textContent?.includes("please"),
    );
    expect(match).toBeDefined();
    return match!;
  });
  const userRange = popout.createRange();
  userRange.selectNodeContents(userParagraph);
  selection.removeAllRanges();
  selection.addRange(userRange);
  const userClipboardData = new DataTransfer();
  userParagraph.dispatchEvent(
    new ClipboardEvent("copy", {
      bubbles: true,
      cancelable: true,
      clipboardData: userClipboardData,
    }),
  );

  expect(userClipboardData.getData("text/plain")).toBe(userMessageText);
  // Chips are buttons, which the rich text copy drops as controls.
  const pasted = new DOMParser().parseFromString(
    userClipboardData.getData("text/html"),
    "text/html",
  );
  expect(pasted.body.textContent).toBe(`Check ${terminalRecord.label} please`);
  expect(pasted.querySelector("button, svg")).toBeNull();
  expect(
    decodeComposerContextFragment(userClipboardData.getData(COMPOSER_CONTEXT_CLIPBOARD_MIME))
      ?.records,
  ).toEqual([terminalRecord]);
});

it("accepts a suggested prompt when clicking the Tab hint", async () => {
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
  };
  promptSuggester.mockClear();
  const base = threadWithHistory("thread-desktop-suggestion", 1);
  const run = base.runs[0]!;
  const messages: FakeThread["messages"] = [
    {
      threadId: base.id,
      runId: run.id,
      id: run.userMessageId,
      nodeId: null,
      role: "user",
      createdBy: "user",
      creationSource: "web",
      text: "Check the composer rollout across desktop and iPhone.",
      streaming: false,
      attachments: [],
      createdAt: run.requestedAt,
      updatedAt: run.requestedAt,
    },
    {
      threadId: base.id,
      runId: run.id,
      id: MessageId.make("desktop-suggestion-answer"),
      nodeId: null,
      role: "assistant",
      createdBy: "agent",
      creationSource: "provider",
      text: "Desktop composer is updated, while iPhone build parity remains unverified.",
      streaming: false,
      attachments: [],
      createdAt: run.completedAt!,
      updatedAt: run.completedAt!,
    },
  ];
  const suggestionText =
    "Compare the installed desktop composer against the iPhone build on a reopened thread and treat it as a failure if automated checks pass while the iPhone composer still drops the suggestion.";
  promptSuggester.mockResolvedValueOnce(suggestionText);
  using _environment = installFakeEnvironment([{ ...base, messages }], {
    settings: desktopSuggestionSettings,
  });
  await page.viewport(1280, 800);
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${base.id}`);
  await expect.poll(() => upgradeEvents.mock.calls.some(([event]) =>
    event.outcome === "suggestion_visible" &&
    event.runKey === `${base.id}:${run.id}:${run.ordinal}` &&
    Object.keys(event).length === 2,
  )).toBe(true);
  await page.getByRole("button", { name: "Use suggested prompt" }).click();
  const editor = page.getByTestId("composer-editor");
  await expect.element(editor).toHaveFocus();
  await expect.element(editor).toHaveTextContent(suggestionText);
  expect(promptSuggester).toHaveBeenCalledWith(
    {
      byRun: true,
      runKey: `${base.id}:${run.id}:${run.ordinal}`,
      threadId: base.id,
    },
    expect.any(AbortSignal),
  );
});

it.each([true, false, "authored"] as const)(
  "accepts full briefs on touch composers (native suggestion: %s)",
  async (native) => {
    const prevDesktop = desktopEditorMock.value;
    desktopEditorMock.value = false;
    await using _restoreDesktop = {
      [Symbol.asyncDispose]: async () => {
        desktopEditorMock.value = prevDesktop;
      },
    };
    const viewport = { width: window.innerWidth, height: window.innerHeight };
    await using _viewport = {
      [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
    };
    const thread = threadWithHistory(
      native === "authored"
        ? "thread-touch-authored"
        : native
          ? "thread-touch-native"
          : "thread-touch-local",
      1,
    );
    const run = thread.runs[0]!;
    const runId = run.id;
    const base = {
      threadId: thread.id,
      runId,
      nodeId: null,
      streaming: false,
      attachments: [],
      createdAt: run.requestedAt,
      updatedAt: run.requestedAt,
    };
    const messages: FakeThread["messages"] = [
      {
        ...base,
        id: run.userMessageId,
        role: "user",
        createdBy: "user",
        creationSource: "web",
        text: "Fix the slow search.",
      },
      {
        ...base,
        id: MessageId.make("reply"),
        role: "assistant",
        createdBy: "agent",
        creationSource: "provider",
        text: "Tail latency remains unverified.",
      },
    ];
    const offered =
      "Make the search usable before the slowest index returns. Compare a local index against streaming ranked matches. Replay an old entry and a new edit, then measure time to the first useful action and how often the winner changes.";
    const preview =
      native === "authored"
        ? "Make the search usable before the slowest index returns. …"
        : "Let me act on the first trustworthy match while the rest of the search is still running. …";
    const detail =
      native === "authored" ? "how often the winner changes" : "first trustworthy match";
    using _environment = installFakeEnvironment([{ ...thread, messages }], {
      settings: desktopSuggestionSettings,
    });
    using _suggestion = answerRpc(ORCHESTRATION_V2_WS_METHODS.subscribePromptSuggestion, () =>
      native === "authored"
        ? Stream.make({ runId, text: offered, authored: true as const }).pipe(
            Stream.concat(Stream.never),
          )
        : native
          ? Stream.make({
              runId,
              text: "Use prompt-upgrade to write one ready-to-send assignment. Return only the prompt. Compare the proposed fix with eliminating the extra tap. Verify that the original draft survives a resize, then test a second time after reopening the same thread.",
            }).pipe(Stream.concat(Stream.never))
          : Stream.make(null).pipe(Stream.concat(Stream.never)),
    );
    const realMatchMedia = window.matchMedia.bind(window);
    using _touchOnly = vi.spyOn(window, "matchMedia").mockImplementation((query) => {
      if (query === "(any-pointer: fine)" || query === "(pointer: coarse)") {
        return {
          matches: query === "(pointer: coarse)",
          media: query,
          onchange: null,
          addEventListener: () => {},
          removeEventListener: () => {},
          addListener: () => {},
          removeListener: () => {},
          dispatchEvent: () => false,
        } as MediaQueryList;
      }
      return realMatchMedia(query);
    });
    await page.viewport(390, 844);
    await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  
      await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
    // Collapsed phone composer surfaces the suggestion before expanding.
    await expect
      .element(page.getByRole("button", { name: "Expand composer" }))
      .toHaveTextContent(preview);
    await page.getByRole("button", { name: "Expand composer" }).click();
    await page.getByRole("button", { name: "Use suggested prompt" }).click();
    const editor = page.getByTestId("composer-editor");
    await vi.waitFor(() => expect(editor.element().textContent).toContain(detail));
    await userEvent.click(editor);
    await userEvent.keyboard("{ControlOrMeta>}a{/ControlOrMeta}{Backspace}");
    await vi.waitFor(() => expect(editor.element().textContent).toBe(""));

    // At iPad width with no fine pointer, the expanded composer shows and accepts the suggestion.
    await page.viewport(820, 1180);
    await expect
      .element(
        page.getByText(
          native === "authored" ? /slowest index returns/ : /first trustworthy match/,
        ),
      )
      .toBeVisible();
    await page.getByRole("button", { name: "Use suggested prompt" }).click();
    await vi.waitFor(() => expect(editor.element().textContent).toContain(detail));
  },
);

it("pastes oversized local files as path chips in full access and keeps the limit error otherwise", async () => {
  const thread = threadWithHistory("oversized-local-paste", 1);
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  const editor = page.getByRole("textbox", { name: `Message ${thread.title}`, exact: true });
  await userEvent.click(editor);
  await insertText("extract this OLD please");
  await userEvent.keyboard(
    "{ArrowLeft}{ArrowLeft}{ArrowLeft}{ArrowLeft}{ArrowLeft}{ArrowLeft}{ArrowLeft}{Shift>}{ArrowLeft}{ArrowLeft}{ArrowLeft}{/Shift}",
  );

  const archive = new File(["x"], "Fight Night Round 3 (USA).7z", {
    type: "application/x-7z-compressed",
  });
  Object.defineProperty(archive, "size", { value: 51 * 1024 * 1024 });
  const dispatchFilePaste = (files: File[]) => {
    const event = new ClipboardEvent("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", {
      value: {
        types: ["Files", "text/plain"],
        files,
        items: files.map((file) => ({
          kind: "file",
          type: file.type,
          getAsFile: () => file,
          webkitGetAsEntry: () => ({ isDirectory: false }),
        })),
        getData: (format: string) =>
          format === "text/plain" ? files.map((file) => file.name).join("\n") : "",
      },
    });
    editor.element().dispatchEvent(event);
  };

  {
    using _bridge = stubGlobal("desktopBridge", {
      getLocalEnvironmentEnabled: () => true,
      getLocalEnvironmentBootstraps: () => [],
      getPathForFile: (file: File) => `/tmp/${file.name}`,
      getWindowZoomFactor: () => 1,
    });
    await act(() => {
      dispatchFilePaste([archive]);
    });
  }

  await expect
    .element(page.getByRole("button", { name: "Preview /tmp/Fight Night Round 3 (USA).7z" }))
    .toBeVisible();
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({
        type: "message.dispatch",
        text: "extract this [Fight Night Round 3 (USA).7z](/tmp/Fight%20Night%20Round%203%20%28USA%29.7z) please",
      }),
    ),
  );

  // Mixed ordinary-file + oversized local paste mid-prompt keeps both chips together at the caret.
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  await userEvent.click(editor);
  await insertText("check this please");
  await userEvent.keyboard("{ArrowLeft}{ArrowLeft}{ArrowLeft}{ArrowLeft}{ArrowLeft}{ArrowLeft}");
  const note = new File(["hello"], "note.txt", { type: "text/plain" });
  {
    using _bridge = stubGlobal("desktopBridge", {
      getLocalEnvironmentEnabled: () => true,
      getLocalEnvironmentBootstraps: () => [],
      getPathForFile: (file: File) => `/tmp/${file.name}`,
      getWindowZoomFactor: () => 1,
    });
    await act(() => {
      dispatchFilePaste([note, archive]);
    });
  }
  await vi.waitFor(() =>
    expect(readComposerDraftPrompt(threadRef)).toMatch(
      /^check this \[note\.txt\]\(t3-context:\/\/v1\/file\/[^)]+\) \[Fight Night Round 3 \(USA\)\.7z\]\(\/tmp\/Fight%20Night%20Round%203%20%28USA%29\.7z\) please$/,
    ),
  );
  await act(() => {
    useComposerDraftStore.getState().clearComposerContent(threadRef);
  });

  // On a WSL local backend, Windows paths convert before insertion.
  {
    const toLocalBackendPath = vi.fn(async (_backendId: string, windowsPath: string) =>
      windowsPath.replace(/^C:\\Users\\test\\/, "/mnt/c/Users/test/").replaceAll("\\", "/"),
    );
    using _bridge = stubGlobal("desktopBridge", {
      getLocalEnvironmentEnabled: () => true,
      getLocalEnvironmentBootstraps: () => [{ id: "primary", runningDistro: "Ubuntu" }],
      getPathForFile: (file: File) => `C:\\Users\\test\\${file.name}`,
      toLocalBackendPath,
      getWindowZoomFactor: () => 1,
    });
    await act(() => {
      dispatchFilePaste([archive]);
    });
    expect(toLocalBackendPath).toHaveBeenCalledWith(
      "primary",
      "C:\\Users\\test\\Fight Night Round 3 (USA).7z",
    );
    await expect
      .element(
        page.getByRole("button", {
          name: "Preview /mnt/c/Users/test/Fight Night Round 3 (USA).7z",
        }),
      )
      .toBeVisible();
  }

  // Outside full access, the same local file still hits the attachment size limit error.
  await act(() => {
    useComposerDraftStore.getState().clearComposerContent(threadRef);
    useComposerDraftStore.getState().setRuntimeMode(threadRef, "approval-required");
  });
  {
    using _bridge = stubGlobal("desktopBridge", {
      getLocalEnvironmentEnabled: () => true,
      getLocalEnvironmentBootstraps: () => [],
      getPathForFile: (file: File) => `/tmp/${file.name}`,
      getWindowZoomFactor: () => 1,
    });
    await act(() => {
      dispatchFilePaste([archive]);
    });
  }
  await expect.element(page.getByText(/exceeds the .* attachment limit\./)).toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "Preview /tmp/Fight Night Round 3 (USA).7z" }))
    .not.toBeInTheDocument();
});

it("opening the right panel keeps the chat on screen", async () => {
  const thread = threadWithHistory("thread-panel", 1);
  using _environment = installFakeEnvironment([thread]);
  await page.viewport(1400, 900);
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await expect.element(page.getByTestId("composer-editor")).toBeVisible();

  act(() => useRightPanelStore.getState().open(scopeThreadRef(ENVIRONMENT_ID, thread.id), "diff"));

  // The chat once rendered forever here, and the app's error screen replaced both.
  await vi.waitFor(() =>
    expect(document.querySelector("[data-active-tab='true']")).toHaveTextContent("Diff"),
  );
  await expect.element(page.getByTestId("composer-editor")).toBeVisible();
});

it("leaves a deleted thread's link when the environment has no other threads", async () => {
  const deleted = { ...threadWithHistory("thread-deleted", 1), deleted: true as const };
  using _environment = installFakeEnvironment([deleted]);
  await page.viewport(1400, 900);
  const deletedPath = `/${ENVIRONMENT_ID}/${deleted.id}`;
  const leftDeletedThread = Promise.withResolvers<string>();
  await using _app = await openApp(deletedPath, ({ history }) => {
    const unsubscribe = history.subscribe(() => {
      if (history.location.pathname === deletedPath) return;
      unsubscribe();
      leftDeletedThread.resolve(history.location.pathname);
    });
  });

  expect(await leftDeletedThread.promise).toBe("/");
});

it("a delegated thread names its source by the environment's current name in both places", async () => {
  // The source was renamed after it delegated, and this client is connected to it.
  const delegated = {
    ...threadWithHistory("thread-delegated", 1),
    linkOrigin: { sessionId: "session-source", label: "T3 Code · old-name", access: "full-access" },
    delegatedFrom: {
      environmentId: ENVIRONMENT_ID,
      threadId: ThreadId.make("parent"),
      title: "Parent",
    },
  } as const;
  using _environment = installFakeEnvironment([delegated]);
  await page.viewport(1400, 900);
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${delegated.id}`);

  await expect.element(page.getByText("Subagent of")).toBeVisible();
  await expect
    .element(page.getByText(/^From /), { timeout: 5_000 })
    .toHaveTextContent("From Render scenarios");
});

it.each([
  ["its file finishes uploading", true],
  ["the thread's earlier command is answered", false],
])("a sent message keeps its prompt in the saved draft until %s", async (_until, hasFile) => {
  const thread = threadWithHistory(hasFile ? "thread-56383" : "thread-behind-command", 1);
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    holdCommand: (command) => command.type === "thread.visit",
  });
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  using _mint = answerRpc(WS_METHODS.attachmentsCreateUploadUrl, () =>
    Effect.succeed({ attachmentId: "upload-1", relativeUrl: "/upload", expiresAt: 0 }),
  );
  // The upload never finishes, as on a slow link when the page reloads.
  using _send = vi.spyOn(XMLHttpRequest.prototype, "send").mockImplementation(() => {});
  const editor = page.getByTestId("composer-editor");
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  await userEvent.click(editor);
  if (hasFile) {
    const input = document.querySelector<HTMLInputElement>(
      'form[data-chat-composer-form] input[type="file"]',
    );
    const files = new DataTransfer();
    files.items.add(new File(["step 1 took 9s\n"], "build.log", { type: "text/plain" }));
    input!.files = files.files;
    input!.dispatchEvent(new Event("change", { bubbles: true }));
    await expect.element(page.getByText("build.log").first()).toBeVisible();
    await userEvent.click(editor);
  }
  await insertText("Summarise the slowest steps");
  await userEvent.keyboard("{Enter}");
  // The composer is empty again; a reload must still bring back the unsent prompt.
  await vi.waitFor(() => expect(readComposerDraftPrompt(threadRef)).toBe(""));
  expect(dispatchedCommands().map((sent) => sent.type)).not.toContain("message.dispatch");
  window.dispatchEvent(new Event("beforeunload"));
  await useComposerDraftStore.persist.rehydrate();
  expect(readComposerDraftPrompt(threadRef)).toContain("Summarise the slowest steps");
});

it("recovers a saved voice recording from IndexedDB when reloaded mid-upload", async () => {
  const thread = threadWithHistory("thread-voice-reload", 1);
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  const recording = new File([new Uint8Array(32_044)], "recording-1700000000000.wav", {
    type: "audio/wav",
  });
  saveVoiceRecording(recording);
  using _cleanup = { [Symbol.dispose]: () => forgetVoiceRecording(recording.name) };
  await vi.waitFor(async () =>
    expect(
      await readVoiceRecording({ name: recording.name, sizeBytes: recording.size }),
    ).not.toBeNull(),
  );

  useComposerDraftStore.getState().addFiles(threadRef, [
    {
      type: "file",
      id: "voice-reload-1",
      name: recording.name,
      mimeType: "audio/wav",
      sizeBytes: recording.size,
      file: recording,
    },
  ]);
  window.dispatchEvent(new Event("beforeunload"));
  await useComposerDraftStore.persist.rehydrate();
  const hydrated = useComposerDraftStore.getState().getComposerDraft(threadRef)?.files[0];
  expect(hydrated && composerFileNeedsReattach(hydrated)).toBe(true);

  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  using _uploads = acceptAttachmentUploads();
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();

  await vi.waitFor(() => {
    const recovered = useComposerDraftStore.getState().getComposerDraft(threadRef)?.files[0];
    expect(recovered?.file).toBeInstanceOf(File);
    expect(recovered?.uploadedAttachmentId).toBe("upload-1");
  });
  await expect.element(page.getByText("Attach again")).not.toBeInTheDocument();
});

// regression: #57058 clicking the open thread's sidebar row again left focus on the row
it("clicking the open thread's sidebar row again keeps the composer ready to type", async () => {
  await page.viewport(1400, 900);
  const alpha = threadWithHistory("refocus-alpha", 1);
  const beta = threadWithHistory("refocus-beta", 1);
  using _environment = installFakeEnvironment([alpha, beta]);
  await using app = await openApp(`/${ENVIRONMENT_ID}/${alpha.id}`);
  const betaKey = scopedThreadKey(scopeThreadRef(ENVIRONMENT_ID, beta.id));
  const betaRow = page.elementLocator(
    await vi.waitFor(() => {
      const row = document.querySelector<HTMLElement>(
        `[role="button"][data-sidebar-row="${betaKey}"]`,
      );
      expect(row).not.toBeNull();
      return row!;
    }),
  );
  await expect.element(betaRow).toBeVisible();

  await userEvent.click(betaRow);
  await vi.waitFor(() => expect(app.router.state.location.pathname).toContain(beta.id));
  const editor = page.getByTestId("composer-editor");
  await expect.element(editor).toHaveFocus();

  await userEvent.click(betaRow);
  await expect.element(editor).toHaveFocus();
});

it("F2 right after clicking the open thread's sidebar row still starts its rename", async () => {
  await page.viewport(1400, 900);
  const alpha = threadWithHistory("rename-alpha", 1);
  const beta = threadWithHistory("rename-beta", 1);
  using _environment = installFakeEnvironment([alpha, beta]);
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${beta.id}`);
  const betaKey = scopedThreadKey(scopeThreadRef(ENVIRONMENT_ID, beta.id));
  const betaRow = page.elementLocator(
    await vi.waitFor(() => {
      const row = document.querySelector<HTMLElement>(
        `[role="button"][data-sidebar-row="${betaKey}"]`,
      );
      expect(row).not.toBeNull();
      return row!;
    }),
  );
  const editor = page.getByTestId("composer-editor");
  await expect.element(editor).toHaveFocus();

  await userEvent.click(betaRow);
  await expect.element(editor).toHaveFocus();
  const focusedKeys: string[] = [];
  const recordKey = (event: Event) => {
    if (event instanceof KeyboardEvent) focusedKeys.push(event.key);
  };
  editor.element().addEventListener("keydown", recordKey);
  await userEvent.keyboard("{F2}");
  editor.element().removeEventListener("keydown", recordKey);
  await vi.waitFor(() =>
    expect(document.querySelector(`[data-sidebar-row="${betaKey}"] input`)).toHaveFocus(),
  );
  // The focused surface (a terminal, when one has focus) must not also receive the F2.
  expect(focusedKeys).toEqual([]);
});

it("retries an unavailable preload when the composer becomes visible again", async () => {
  await page.viewport(1400, 900);
  const base = threadWithHistory("retry-running-composer", 1);
  const run = base.runs[0]!;
  const messages: FakeThread["messages"] = [
    {
      threadId: base.id,
      runId: run.id,
      id: run.userMessageId,
      nodeId: null,
      role: "user",
      createdBy: "user",
      creationSource: "web",
      text: "Make our shared modules roll out cleanly across every consumer app.",
      streaming: false,
      attachments: [],
      createdAt: run.requestedAt,
      updatedAt: run.requestedAt,
    },
    {
      threadId: base.id,
      runId: run.id,
      id: MessageId.make("multi-move-answer-1"),
      nodeId: null,
      role: "assistant",
      createdBy: "agent",
      creationSource: "provider",
      text: "Two apps run 1.4.0 locally, while 21 consumers remain on 1.3.0 until the check lands.",
      streaming: false,
      attachments: [],
      createdAt: run.completedAt!,
      updatedAt: run.completedAt!,
    },
  ];
  const text = "Land the shared 1.4.0 source commit cleanly so all 21 remaining consumers can upgrade in waves, then verify Loupe and Candy Tunes keep their local overrides intact.";
  let visibility: DocumentVisibilityState = "visible";
  using _visibility = vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visibility);
  promptSuggester.mockClear();
  promptSuggester
    .mockRejectedValueOnce(Object.assign(new Error("No capacity"), { code: "quota_exhausted" }))
    .mockResolvedValueOnce(JSON.stringify({ text, options: [] }));
  using _environment = installFakeEnvironment([{ ...base, messages }], {
    settings: desktopSuggestionSettings,
  });
  using _suggestion = answerRpc(ORCHESTRATION_V2_WS_METHODS.subscribePromptSuggestion, () =>
    Stream.make(null).pipe(Stream.concat(Stream.never)),
  );
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${base.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
  const hint = page.getByRole("button", { name: "Use suggested prompt" });
  await vi.waitFor(() => expect(promptSuggester).toHaveBeenCalledTimes(1));
  await expect.element(hint).not.toBeInTheDocument();
  // An edit and erase must not start a second attempt for the same opening.
  await page.getByTestId("composer-editor").click();
  await userEvent.keyboard("a{Backspace}");
  await new Promise((resolve) => setTimeout(resolve, 350));
  expect(promptSuggester).toHaveBeenCalledTimes(1);
  await act(async () => {
    visibility = "hidden";
    document.dispatchEvent(new Event("visibilitychange"));
  });
  expect(promptSuggester).toHaveBeenCalledTimes(1);
  await act(async () => {
    visibility = "visible";
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await expect.element(hint, { timeout: 8000 }).toBeVisible();
  expect(promptSuggester).toHaveBeenCalledTimes(2);
  await hint.click();
  await vi.waitFor(() => expect(page.getByTestId("composer-editor").element().textContent).toContain("21 remaining consumers"));
  expect(dispatchedCommands().map((command) => command.type)).not.toContain("message.dispatch");
});

it("loads a multi-move /suggest set into Tab and Compare without aborting on composer re-renders", async () => {
  await page.viewport(1400, 900);
  const base = threadWithHistory("multi-move-suggest", 1);
  const run = base.runs[0]!;
  const messages: FakeThread["messages"] = [
    {
      threadId: base.id,
      runId: run.id,
      id: run.userMessageId,
      nodeId: null,
      role: "user",
      createdBy: "user",
      creationSource: "web",
      text: "Make our shared modules roll out cleanly across every consumer app.",
      streaming: false,
      attachments: [],
      createdAt: run.requestedAt,
      updatedAt: run.requestedAt,
    },
    {
      threadId: base.id,
      runId: run.id,
      id: MessageId.make("multi-move-answer-1"),
      nodeId: null,
      role: "assistant",
      createdBy: "agent",
      creationSource: "provider",
      text: "Two apps run 1.4.0 locally, while 21 consumers remain on 1.3.0 until the check lands.",
      streaming: false,
      attachments: [],
      createdAt: run.completedAt!,
      updatedAt: run.completedAt!,
    },
  ];
  let visibility: DocumentVisibilityState = "hidden";
  using _visibility = vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visibility);
  const deferred = Promise.withResolvers<string>();
  let suggestSignal: AbortSignal | undefined;
  promptSuggester.mockImplementationOnce((_payload, signal) => {
    suggestSignal = signal;
    return deferred.promise;
  });
  using _environment = installFakeEnvironment([{ ...base, messages }], {
    settings: desktopSuggestionSettings,
  });
  using _suggestion = answerRpc(ORCHESTRATION_V2_WS_METHODS.subscribePromptSuggestion, () =>
    Stream.make(null).pipe(Stream.concat(Stream.never)),
  );
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${base.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
  await expect.element(page.getByTestId("composer-editor")).toBeVisible();
  expect(suggestSignal).toBeUndefined();
  visibility = "visible";
  document.dispatchEvent(new Event("visibilitychange"));
  await vi.waitFor(() => expect(suggestSignal).toBeDefined());
  // Trigger composer re-renders while /suggest is in flight; signal must NOT abort.
  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  await userEvent.keyboard("a{Backspace}");
  expect(suggestSignal?.aborted).toBe(false);

  const move1 =
    "Land the shared 1.4.0 source commit cleanly so all 21 remaining consumers can upgrade in waves, then verify Loupe and Candy Tunes keep their local overrides intact.";
  const move2 =
    "Eliminate the manual per-app consumer bump by checking every consumer against the published package manifest on each release and surfacing drift automatically.";
  const move3 =
    "Borrow federated evaluation from multi-tenant telemetry so non-client consumer apps share aggregate module scoring signals while keeping raw user feedback isolated per app.";
  deferred.resolve(
    JSON.stringify({
      text: move1,
      options: [
        {
          move: "carry_goal",
          label: "Land shared 1.4.0",
          reason: "21 of 23 consumers are still stuck on 1.3.0.",
          text: move1,
        },
        {
          move: "remove_recurrence",
          label: "Automate consumer bumps",
          reason: "Manual version bumps repeat on every package release.",
          text: move2,
        },
        {
          move: "parallel_leverage",
          label: "Pool eval signals safely",
          reason: "Cross-app scoring can compound without sharing raw feedback.",
          text: move3,
        },
      ],
    }),
  );
  await expect.element(page.getByText(/Land the shared 1\.4\.0 source commit/)).toBeVisible();
  await page.getByRole("button", { name: "Compare assignments", exact: true }).click();
  await expect.element(page.getByRole("button", { name: "Land shared 1.4.0" })).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Automate consumer bumps" })).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Pool eval signals safely" })).toBeVisible();
  await page.getByRole("button", { name: "Automate consumer bumps" }).click();
  await expect.element(page.getByText(/Eliminate the manual per-app consumer bump/)).toBeVisible();
  expect(dispatchedCommands().map((command) => command.type)).not.toContain("message.dispatch");
});

it("drops to an empty composer and logs quality_rejected when /suggest returns lazy or Mad-Lib prompts", async () => {
  await page.viewport(1400, 900);
  upgradeEvents.mockClear();
  const base = threadWithHistory("drop-to-empty-quality-gate", 1);
  const run = base.runs[0]!;
  const messages: FakeThread["messages"] = [
    {
      threadId: base.id,
      runId: run.id,
      id: run.userMessageId,
      nodeId: null,
      role: "user",
      createdBy: "user",
      creationSource: "web",
      text: "Why is fseventsd eating 28 GB of RAM on my Mac?",
      streaming: false,
      attachments: [],
      createdAt: run.requestedAt,
      updatedAt: run.requestedAt,
    },
    {
      threadId: base.id,
      runId: run.id,
      id: MessageId.make("drop-empty-answer-1"),
      nodeId: null,
      role: "assistant",
      createdBy: "agent",
      creationSource: "provider",
      text: "opencode background watchers and throwaway builds.XXXXXX folders leaked 28 GB in fseventsd.",
      streaming: false,
      attachments: [],
      createdAt: run.completedAt!,
      updatedAt: run.completedAt!,
    },
  ];
  promptSuggester.mockResolvedValueOnce(
    JSON.stringify({
      text: 'Extend the new “finish” capability into the next cycle so each real outcome automatically sharpens the next run without my intervention. Reject any shortcut where metrics look healthy while I still have to fix the output by hand.',
      options: [
        {
          move: "carry_goal",
          label: "Extend finish capability",
          reason: "Mad-Lib fallback",
          text: 'Extend the new “finish” capability into the next cycle so each real outcome automatically sharpens the next run without my intervention. Reject any shortcut where metrics look healthy while I still have to fix the output by hand.',
        },
        {
          move: "remove_recurrence",
          label: "Off-topic handoff",
          reason: "Generic template",
          text: "Find the moments where my only contribution was to tell the system to keep going. Reconstruct the last stalled handoffs and separate real decisions only I can make from waits where the next safe action was already known.",
        },
      ],
    }),
  );
  using _environment = installFakeEnvironment([{ ...base, messages }], {
    settings: desktopSuggestionSettings,
  });
  using _suggestion = answerRpc(ORCHESTRATION_V2_WS_METHODS.subscribePromptSuggestion, () =>
    Stream.make(null).pipe(Stream.concat(Stream.never)),
  );
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${base.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
  await expect.element(page.getByText(`Answer 0 for ${base.id}.`)).toBeVisible();
  await vi.waitFor(() =>
    expect(upgradeEvents).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: "quality_rejected", rule: "mad_lib_template" }),
    ),
  );
  await expect.element(page.getByRole("button", { name: "Use suggested prompt" })).not.toBeInTheDocument();
});

it("never falls back to hard-coded canned templates like 'still get into the cabin' on desktop when /suggest fails", async () => {
  await page.viewport(1400, 900);
  const base = threadWithHistory("asia-trip-no-canned-fallback", 1);
  const run = base.runs[0]!;
  const messages: FakeThread["messages"] = [
    {
      threadId: base.id,
      runId: run.id,
      id: run.userMessageId,
      nodeId: null,
      role: "user",
      createdBy: "user",
      creationSource: "web",
      text: "Update our Asia Trip Packing Plan with our backpacks and Jules's accommodation spreadsheet.",
      streaming: false,
      attachments: [],
      createdAt: run.requestedAt,
      updatedAt: run.requestedAt,
    },
    {
      threadId: base.id,
      runId: run.id,
      id: MessageId.make("asia-trip-answer-1"),
      nodeId: null,
      role: "assistant",
      createdBy: "agent",
      creationSource: "provider",
      text: "Starting with the backpacks you already own. The framed trekking pack research and Lao Airlines' cabin restrictions are linked as options, not a shopping list.",
      streaming: false,
      attachments: [],
      createdAt: run.completedAt!,
      updatedAt: run.completedAt!,
    },
  ];
  promptSuggester.mockImplementation(() => Promise.reject(new Error("Editor unavailable")));
  try {
    using _environment = installFakeEnvironment([{ ...base, messages }], {
      settings: desktopSuggestionSettings,
    });
    using _suggestion = answerRpc(ORCHESTRATION_V2_WS_METHODS.subscribePromptSuggestion, () =>
      Stream.make(null).pipe(Stream.concat(Stream.never)),
    );
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    });
    const router = getRouter(
      createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${base.id}`] }),
    );
    await router.load();
    await using _app = await render(<AppRoot router={router} />, { router: false });
    await expect.element(page.getByText(`Answer 0 for ${base.id}.`)).toBeVisible();
    await expect.element(page.getByText(/still get into the cabin/i)).not.toBeInTheDocument();
    await expect.element(page.getByRole("button", { name: "Use suggested prompt" })).not.toBeInTheDocument();
    await page.getByRole("button", { name: "Compare assignments", exact: true }).click();
    await expect.element(page.getByText(/Fit the load and the cabin/i)).not.toBeInTheDocument();
    await expect.element(page.getByText(/Type the outcome you want/)).toBeVisible();
  } finally {
    promptSuggester.mockImplementation(async () => "");
  }
});

it("falls through to /suggest when a server-authored suggestion fails the quality gate", async () => {
  await page.viewport(1400, 900);
  const base = threadWithHistory("server-authored-rejected-fallthrough", 1);
  const run = base.runs[0]!;
  const messages: FakeThread["messages"] = [
    {
      threadId: base.id,
      runId: run.id,
      id: run.userMessageId,
      nodeId: null,
      role: "user",
      createdBy: "user",
      creationSource: "web",
      text: "Fix fseventsd eating 28 GB of RAM due to opencode throwaway build directories.",
      streaming: false,
      attachments: [],
      createdAt: run.requestedAt,
      updatedAt: run.requestedAt,
    },
    {
      threadId: base.id,
      runId: run.id,
      id: MessageId.make("fseventsd-answer-1"),
      nodeId: null,
      role: "assistant",
      createdBy: "agent",
      creationSource: "provider",
      text: "fseventsd leaked 28 GB of RAM because opencode opened 39,000 watchers on throwaway builds.XXXXXX folders. Restart fseventsd and reuse fixed build paths.",
      streaming: false,
      attachments: [],
      createdAt: run.completedAt!,
      updatedAt: run.completedAt!,
    },
  ];
  const recoveredText =
    "Eliminate the recurring 28 GB fseventsd watcher leak permanently by routing opencode build directories into a fixed path and measuring watcher counts before and after a 20-build stress loop, treating any monotonic watcher climb as a failure.";
  promptSuggester.mockImplementation(async () =>
    JSON.stringify({
      text: recoveredText,
      options: [
        {
          move: "remove_recurrence",
          label: "Stop watcher leak",
          reason: "Replaces the throwaway builds.XXXXXX pattern.",
          text: recoveredText,
        },
      ],
    }),
  );
  try {
    using _environment = installFakeEnvironment([{ ...base, messages }], {
      settings: desktopSuggestionSettings,
    });
    using _suggestion = answerRpc(ORCHESTRATION_V2_WS_METHODS.subscribePromptSuggestion, () =>
      Stream.make({
        runId: run.id,
        authored: true,
        text: "Find the moments where my only contribution was to tell the system to keep going. Reconstruct the last stalled handoffs and separate real decisions only I can make from waits where the next safe action was already known.",
      }).pipe(Stream.concat(Stream.never)),
    );
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    });
    const router = getRouter(
      createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${base.id}`] }),
    );
    await router.load();
    await using _app = await render(<AppRoot router={router} />, { router: false });
    await expect.element(page.getByText(`Answer 0 for ${base.id}.`)).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Use suggested prompt" })).toBeVisible();
    await expect.element(page.getByText(/Eliminate the recurring 28 GB fseventsd/)).toBeVisible();
  } finally {
    promptSuggester.mockImplementation(async () => "");
  }
});

it("a confirmed sidebar rename shows the new title while the server is saving it", async () => {
  await page.viewport(1400, 900);
  const thread = threadWithHistory("rename-pending", 1);
  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    holdCommand: (command) => command.type === "thread.metadata.update",
  });
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  const threadKey = scopedThreadKey(scopeThreadRef(ENVIRONMENT_ID, thread.id));
  const row = await vi.waitFor(() => {
    const element = document.querySelector<HTMLElement>(
      `[role="button"][data-sidebar-row="${threadKey}"]`,
    );
    expect(element).not.toBeNull();
    return element!;
  });
  await userEvent.click(page.elementLocator(row));
  await userEvent.keyboard("{F2}");
  const input = await vi.waitFor(() => {
    const element = document.querySelector<HTMLInputElement>(
      `[data-sidebar-row="${threadKey}"] input`,
    );
    expect(element).toHaveFocus();
    return element!;
  });
  await userEvent.fill(page.elementLocator(input), "Deployment tasks");
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() =>
    expect(dispatchedCommands().map((command) => command.type)).toContain("thread.metadata.update"),
  );

  await vi.waitFor(() =>
    expect(document.querySelector(`[data-sidebar-row="${threadKey}"] input`)).toBeNull(),
  );
  expect(document.querySelector(`[data-sidebar-row="${threadKey}"]`)?.textContent).toContain(
    "Deployment tasks",
  );
  expect(document.querySelector(`[data-sidebar-row="${threadKey}"]`)?.textContent).not.toContain(
    thread.title,
  );
});

it("/fork in an embedded side chat forks from its last completed response", async () => {
  await page.viewport(1400, 900);
  const parent = threadWithHistory("parent-fork", 1);
  const sideChat = { ...threadWithHistory("side-fork", 1), sideChatOf: parent.id };
  const parentRef = scopeThreadRef(ENVIRONMENT_ID, parent.id);
  const sideChatRef = scopeThreadRef(ENVIRONMENT_ID, sideChat.id);
  using _environment = installFakeEnvironment([parent, sideChat], { acceptCommands: true });
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${parent.id}`);
  await expect.element(page.getByText(`Answer 0 for ${parent.id}.`)).toBeVisible();
  act(() => useRightPanelStore.getState().openThread(parentRef, sideChat.id));
  await expect.element(page.getByText(`Answer 0 for ${sideChat.id}.`)).toBeVisible();

  const sideEditor = page.getByTestId("side-thread-pane").getByTestId("composer-editor");
  await userEvent.click(sideEditor);
  await insertText("/fork");
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => {
    expect(
      dispatchedCommands().find((command) => command.type === "thread.fork"),
      "side chat /fork dispatches thread.fork",
    ).toEqual(
      expect.objectContaining({
        sourceThreadId: sideChat.id,
        sourcePoint: { type: "run", runId: sideChat.runs[0]!.id },
      }),
    );
  });
  await expect
    .element(page.getByRole("textbox", { name: `Message ${sideChat.title} fork`, exact: true }))
    .toBeVisible();
  expect(readComposerDraftPrompt(sideChatRef)).toBe("");
});

it("a model picked for an existing thread reaches the server before any message is sent", async () => {
  const stored = {
    instanceId: ProviderInstanceId.make("codex"),
    model: "gpt-5.4",
    options: [{ id: "reasoningEffort", value: "high" }],
  };
  const thread = { ...threadWithHistory("thread-model-pick", 1), modelSelection: stored };
  const aliasThread = {
    ...threadWithHistory("thread-model-alias", 1),
    modelSelection: { ...stored, model: "gpt-5-codex" },
  };
  using _environment = installFakeEnvironment([thread, aliasThread], { acceptCommands: true });
  await using app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await expect.element(page.getByText("Answer 0 for thread-model-pick.")).toBeVisible();

  const modelSets = () =>
    dispatchedCommands().filter((command) => command.type === "thread.model-selection.set");

  await page.getByRole("button", { name: "GPT-5.4", exact: true }).click();
  await page.getByRole("option", { name: /GPT-5\.5/ }).click();
  await vi.waitFor(() =>
    expect(modelSets()).toEqual([
      expect.objectContaining({
        threadId: thread.id,
        modelSelection: { instanceId: "codex", model: "gpt-5.5" },
      }),
    ]),
  );

  // A thread stored under an alias keeps its options when its canonical model is picked.
  await userEvent.keyboard("{Escape}");
  await app.router.navigate({ href: `/${ENVIRONMENT_ID}/${aliasThread.id}` });
  await expect.element(page.getByText("Answer 0 for thread-model-alias.")).toBeVisible();
  await page.getByRole("button", { name: "GPT-5.4", exact: true }).click();
  await page.getByRole("option", { name: /GPT-5\.4/ }).click();
  await vi.waitFor(() =>
    expect(modelSets().at(-1)).toEqual(
      expect.objectContaining({ threadId: aliasThread.id, modelSelection: stored }),
    ),
  );
});

const CLAUDE = ProviderInstanceId.make("claudeAgent");
const CLAUDE_DRIVER = ProviderDriverKind.make("claudeAgent");

/** A Claude thread whose 250k-token context went cold long ago, with its native thread kept for handoff. */
function coldClaudeThread(threadId = "thread-claude") {
  const thread = threadWithHistory(threadId, 3, {
    instanceId: CLAUDE,
    model: "claude-opus-4-6",
  });
  const at = DateTime.makeUnsafe("2026-03-17T19:12:28.000Z");
  const providerThread: OrchestrationV2ProviderThread = {
    id: ProviderThreadId.make("provider-thread-claude"),
    driver: CLAUDE_DRIVER,
    providerInstanceId: CLAUDE,
    providerSessionId: null,
    appThreadId: thread.id,
    ownerNodeId: null,
    nativeThreadRef: { driver: CLAUDE_DRIVER, nativeId: "native-claude", strength: "strong" },
    nativeConversationHeadRef: null,
    status: "idle",
    firstRunOrdinal: 1,
    lastRunOrdinal: 3,
    handoffIds: [],
    forkedFrom: null,
    pendingBackgroundTasks: [],
    contextUsage: { usedTokens: 250_000, maxTokens: 1_000_000 },
    nativeMetadata: null,
    goal: null,
    createdAt: at,
    updatedAt: at,
  };
  return { ...thread, providerThreads: [providerThread] };
}

it("sends a Codex follow-up on a cold Claude thread without compacting first", async () => {
  const thread = coldClaudeThread();
  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    providers: [CLAUDE_PROVIDER, CODEX_PROVIDER],
  });
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await expect.element(page.getByText(`Answer 2 for ${thread.id}.`)).toBeVisible();
  const compactAndSend = page.getByRole("button", { name: "Compact and send" });
  await expect.element(compactAndSend).toBeVisible();

  await page.getByRole("button", { name: "Claude Opus 4.6", exact: true }).click();
  // The picker lists only the active provider's models until you search.
  await userEvent.type(page.getByPlaceholder("Search models..."), "GPT-5.4");
  await page.getByRole("option", { name: "GPT-5.4", exact: false }).click();
  await expect.element(page.getByRole("button", { name: "GPT-5.4", exact: true })).toBeVisible();
  await expect.element(compactAndSend).not.toBeInTheDocument();
  // Picking a model leaves the composer's settings menu open.
  await userEvent.keyboard("{Escape}");

  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  await userEvent.type(editor, "keep going");
  await userEvent.keyboard("{Enter}");

  const messages = () =>
    dispatchedCommands().flatMap((command) =>
      command.type === "message.dispatch"
        ? [{ text: command.text, instanceId: command.modelSelection?.instanceId }]
        : [],
    );
  const sent = { text: "keep going", instanceId: CODEX_PROVIDER.instanceId };
  await vi.waitFor(() => expect(messages()).toContainEqual(sent));
  expect(messages()).toEqual([sent]);
});

async function openBootstrapThread(codex: Record<string, unknown>) {
  const thread = { ...threadWithHistory("thread-bootstrap", 0), title: "New thread" };
  await using stack = new AsyncDisposableStack();
  stack.use(
    installFakeEnvironment([thread], { providers: [codex, CLAUDE_PROVIDER], acceptCommands: true }),
  );
  stack.use(await openApp(`/${ENVIRONMENT_ID}/${thread.id}`));
  return stack.move();
}

// `t3` in a folder makes one empty thread there on Codex, whether or not Codex is installed.
it("the empty thread the server made on Codex uses the agent that is set up", async () => {
  await using _app = await openBootstrapThread({
    ...CODEX_PROVIDER,
    installed: false,
    version: null,
    status: "error",
    auth: { status: "unknown" },
    message: "Codex CLI (`codex`) is not installed or not on PATH.",
    setup: { canAuthenticate: true, canInstall: true },
  });

  await expect.element(page.getByRole("button", { name: /Opus 4\.6/ })).toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "GPT-5.4", exact: true }))
    .not.toBeInTheDocument();
  await expect.element(page.getByText(/Codex is not set up/)).not.toBeInTheDocument();

  // The first message goes to the agent the composer shows.
  const editor = page.getByTestId("composer-editor");
  // The send needs the project, which arrives with the shell snapshot.
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();
  await userEvent.click(editor);
  await userEvent.keyboard("hello{Enter}");
  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({
        type: "message.dispatch",
        modelSelection: expect.objectContaining({ instanceId: CLAUDE_PROVIDER.instanceId }),
      }),
    ),
  );
});

it("keeps Codex while it is still being checked", async () => {
  // The first status before a check reads as not installed, but is not known yet.
  await using _app = await openBootstrapThread({
    ...CODEX_PROVIDER,
    installed: false,
    version: null,
    status: "warning",
    auth: { status: "unknown" },
  });

  await expect.element(page.getByRole("button", { name: "GPT-5.4", exact: true })).toBeVisible();
});

it("folds large logs containing thread links in both focused and redirected pastes", async () => {
  const thread = threadWithHistory("paste-thread-link", 1);
  using _environment = installFakeEnvironment([thread]);
  using _uploads = acceptAttachmentUploads();
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  const log = "retrying build job\n".repeat(2_000);
  const pasteLog = (target: Element, environment: string) => {
    const clipboardData = new DataTransfer();
    clipboardData.setData(
      "text/plain",
      `see https://app.t3.codes/threads/${environment}/${thread.id}\n${log}`,
    );
    target.dispatchEvent(
      new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
    );
  };
  pasteLog(editor.element(), ENVIRONMENT_ID);
  await expect.element(editor.getByText("pasted-text.txt")).toBeVisible();
  (editor.element() as HTMLElement).blur();
  pasteLog(document.body, "unavailable");
  await expect.element(editor.getByText("pasted-text-2.txt")).toBeVisible();
  expect(editor.element().textContent).not.toContain("retrying build job");
});

// ChatView calls this once per render, so its calls count the screen's renders.
vi.mock(import("~/components/ChatView.logic"), async (original) => {
  const logic = await original();
  return { ...logic, deriveTimelineWorking: vi.fn(logic.deriveTimelineWorking) };
});

it("a tool call's start and finish reach the timeline without rendering the chat screen", async () => {
  const history = threadWithHistory("tools", 1);
  const run = { ...history.runs[0]!, status: "running" as const, completedAt: null };
  const thread = { ...history, runs: [run] };
  using _environment = installFakeEnvironment([thread]);
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await expect.element(page.getByRole("button", { name: "Stop generation" })).toBeVisible();
  const command = (id: string, ordinal: number, status: "running" | "completed") =>
    pushThreadEvent({
      id: EventId.make(`event-${id}-${status}`),
      type: "turn-item.updated",
      threadId: thread.id,
      occurredAt: thread.items[0]!.updatedAt,
      payload: {
        ...thread.items[0]!,
        id: TurnItemId.make(id),
        ordinal,
        status,
        completedAt: status === "completed" ? thread.items[0]!.updatedAt : null,
        type: "command_execution",
        input: id === "warm-up" ? "pwd" : `ls ${id}`,
        output: "",
        exitCode: status === "completed" ? 0 : null,
      } as never,
    } as never);

  const delivered = () =>
    appAtomRegistry
      .get(
        environmentThreadDetails.quietVisibleTurnItemsAtom(
          scopeThreadRef(ENVIRONMENT_ID, thread.id),
        ),
      )
      .map((row) => [row.item.id, row.item.status]);
  // The first tool row releases what the open thread still holds; the count starts after it.
  command("warm-up", 2, "running");
  command("warm-up", 2, "completed");
  await vi.waitFor(() => expect(delivered()).toContainEqual(["warm-up", "completed"]));
  const renders = vi.mocked(deriveTimelineWorking);
  renders.mockClear();

  for (const [index, id] of ["first", "second"].entries()) {
    command(id, index + 3, "running");
    command(id, index + 3, "completed");
  }
  await vi.waitFor(() => expect(delivered()).toContainEqual(["second", "completed"]));
  await expect.element(page.getByText("Ran ls")).toBeVisible();
  expect(renders, "ChatView rendered for a tool status change").not.toHaveBeenCalled();
});
it("resumes work, restores a settled thread, and sends the advertised DeepSeek route", async () => {
  const active = { ...threadWithHistory("work-home-active", 1), title: "Resume this work" };
  const settled = {
    ...threadWithHistory("work-home-settled", 0),
    title: "Recover this work",
    settled: true as const,
  };
  const deepseek = { instanceId: "opencode", model: "opencode/deepseek-v4.1-flash-free" };
  using _environment = installFakeEnvironment([active, settled], {
    acceptCommands: true,
    settings: {
      textGenerationModelSelection: deepseek,
      defaultThreadEnvMode: "local",
      providerInstances: { opencode: { driver: "opencode", enabled: true, config: {} } },
    },
    providers: [
      CODEX_PROVIDER,
      {
        ...CODEX_PROVIDER,
        instanceId: deepseek.instanceId,
        driver: "opencode",
        displayName: "OpenCode Free",
        models: [
          {
            slug: deepseek.model,
            name: "DeepSeek Flash Free",
            isCustom: false,
            capabilities: null,
          },
        ],
      },
    ],
  });
  using _layout = answerRpc(WS_METHODS.workspaceLayoutCommands, () =>
    Effect.succeed({ commands: [] }),
  );
  using _refs = answerRpc(WS_METHODS.vcsListRefs, () =>
    Effect.succeed({
      refs: [],
      isRepo: false,
      hasPrimaryRemote: false,
      nextCursor: null,
      totalCount: 0,
    }),
  );
  using launch = holdRpc<OrchestrationV2ThreadLaunchInput>(
    ORCHESTRATION_V2_WS_METHODS.launchThread,
    Effect.fail(new LaunchRefused()),
  );
  localStorage.removeItem("t3code:work-model:v1");
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(createMemoryHistory({ initialEntries: ["/"] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
  const main = page.getByRole("main");
  await expect
    .element(main.getByRole("link", { name: /Continue where you left off.*Resume this work/ }))
    .toBeVisible();
  await main.getByRole("button", { name: "Settled", exact: true }).click();
  await main.getByRole("button", { name: "Restore", exact: true }).click();
  await expect
    .element(main.getByRole("button", { name: "Active", exact: true }))
    .toHaveAttribute("aria-pressed", "true");
  await expect.element(main.getByRole("link", { name: /Recover this work/ }).first()).toBeVisible();
  expect(dispatchedCommands()).toContainEqual(
    expect.objectContaining({
      type: "thread.unsettle",
      threadId: settled.id,
      reason: "user",
    }),
  );

  await main.getByRole("combobox", { name: "Model", exact: true }).selectOptions("deepseek");
  await expect.element(main.getByText(/OpenCode Free.*DeepSeek Flash Free/)).toBeVisible();
  await main.getByRole("button", { name: "Open draft" }).click();
  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  await insertText("Check route");
  await page.getByRole("button", { name: "Submit message", exact: true }).click();
  await vi.waitFor(() => expect(launch.calls).toHaveLength(1));
  expect(launch.calls[0]?.modelSelection).toEqual(
    expect.objectContaining({ ...deepseek, pinned: true }),
  );
  launch.release();
  localStorage.removeItem("t3code:work-model:v1");
});
