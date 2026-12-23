import { createMemoryHistory } from "@tanstack/react-router";
import {
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationV2ThreadLaunchInput,
  WS_METHODS,
} from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { expect, it, vi } from "vite-plus/test";
import { cdp, page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
import "~/components/ChatView";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import {
  CODEX_PROVIDER,
  answerRpc,
  dispatchedCommands,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
} from "../../test/fakeEnvironment";
import { render } from "../../test/render";

vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

class LaunchRefused extends Schema.TaggedError<LaunchRefused>()("LaunchRefused", {}) {}

it("resumes work, restores a settled thread, and sends the advertised DeepSeek route", async () => {
  const active = { ...threadWithHistory("work-home-active", 1), title: "Resume this work" };
  const settled = {
    ...threadWithHistory("work-home-settled", 0),
    title: "Recover this work",
    lastVisitedAt: DateTime.makeUnsafe("2026-12-20T12:00:00.000Z"),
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
  const launchCalls: OrchestrationV2ThreadLaunchInput[] = [];
  using _launch = answerRpc(
    ORCHESTRATION_V2_WS_METHODS.launchThread,
    (input: OrchestrationV2ThreadLaunchInput) => {
      launchCalls.push(input);
      return Effect.fail(new LaunchRefused());
    },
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
    .element(main.getByRole("link", { name: /Continue where you left off.*Recover this work/ }))
    .toBeVisible();
  await main.getByRole("button", { name: "Restore", exact: true }).click();
  await expect
    .element(main.getByRole("button", { name: "Active", exact: true }))
    .toHaveAttribute("aria-pressed", "true");
  await expect.element(main.getByRole("link", { name: /^Recover this work/ })).toBeVisible();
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
  await cdp().send("Input.insertText", { text: "Check route" });
  await page.getByRole("button", { name: "Submit message", exact: true }).click();
  await vi.waitFor(() => expect(launchCalls).toHaveLength(1));
  expect(launchCalls[0]?.modelSelection).toEqual(
    expect.objectContaining({ ...deepseek, pinned: true }),
  );
  localStorage.removeItem("t3code:work-model:v1");
});
