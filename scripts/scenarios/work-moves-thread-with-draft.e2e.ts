import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { T3_HOME } from "../e2e.config.ts";
import { SECOND_HOME, startSecondServer } from "./second-server.ts";
import { run } from "./shell.ts";
import { makeState, rpcClient, runPromise, test, WEB } from "./t3.ts";

const decodePairing = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Struct({ credential: Schema.String })),
);

const repository = {
  ".git/config": '[remote "origin"]\nurl = https://example.com/team/work-move.git\n',
};

test(
  "Work moves the thread with its draft to a reviewed checkout",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const source = await t3.project("Source checkout", repository);
    const origin = app.baseUrl ?? "";
    const server = startSecondServer(origin);
    try {
      const { host } = await server.ready;
      const remote = makeState(SECOND_HOME);
      const destination = await remote.state.project("Destination checkout", repository);
      await runPromise(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          yield* run("git", ["fetch", "-u", source, "+main:main"], { cwd: destination });
          yield* fs.writeFileString(path.join(source, ".git/info/exclude"), "machine-only.txt\n");
          yield* fs.writeFileString(path.join(source, "machine-only.txt"), "stays at source");
          yield* fs.writeFileString(
            path.join(source, "work-in-progress.txt"),
            "moves with the thread",
          );
          const primary = yield* rpcClient(T3_HOME, origin);
          const pairing = yield* remote.cli(["auth", "pairing", "create", "--json"]);
          const { credential } = yield* decodePairing(pairing.stdout);
          yield* primary["peerLinks.link"]({
            url: host,
            pairingCode: credential,
            access: "full-access",
          });
        }).pipe(Effect.scoped),
      );
      const thread = await t3.thread({
        project: source,
        title: "Continue the checkout fix",
        messages: ["Carry this conversation"],
        model: "showcase",
      });
      await t3.open(thread);
      await screen.getByTestId("composer-editor").fill("Unsent checkout notes");
      await t3.open("/");
      const work = screen.getByRole("main");
      await work.getByRole("button", "Move thread Continue the checkout fix").first().tap();
      const dialog = screen.getByRole("dialog", "Move thread");
      await dialog.getByRole("button", /^Connect to /).tap();
      await expect(dialog.getByText("Destination checkout", { exact: true })).toBeVisible();
      await expect(dialog.getByText(/devReplay \/ showcase/)).toBeVisible();
      await expect(dialog.getByText("machine-only.txt", { exact: true })).toBeVisible();
      await expect(dialog.getByText("work-in-progress.txt", { exact: true })).toBeVisible();
      await expect(dialog.getByText("Your unsent draft text", { exact: true })).toBeVisible();
      await app.screenshot("work-move-review");
      await dialog.getByRole("button", /^Move to /).tap();
      await expect(screen.getByTestId("composer-editor")).toContainText("Unsent checkout notes");
      await expect(screen.getByText("Carry this conversation", { exact: true })).toBeVisible();

      const moved = await runPromise(
        Effect.gen(function* () {
          const there = yield* rpcClient(SECOND_HOME, host);
          const item = yield* there["orchestration.subscribeShell"]({}).pipe(Stream.runHead);
          if (item._tag !== "Some" || item.value.kind !== "snapshot")
            throw Error("No destination snapshot");
          const { projects, threads } = item.value.snapshot;
          const matches = threads.filter(({ title }) => title === "Continue the checkout fix");
          expect(matches.length).toBe(1);
          const moved = matches[0]!;
          expect(projects.find(({ id }) => id === moved.projectId)?.workspaceRoot).toBe(
            destination,
          );
          expect(moved.latestRunId ?? null).toBe(null);
          expect(moved.modelSelection.pinned).toBe(true);
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          expect(yield* fs.exists(path.join(moved.worktreePath!, "work-in-progress.txt"))).toBe(
            true,
          );
          expect(yield* fs.exists(path.join(moved.worktreePath!, "machine-only.txt"))).toBe(false);
          return moved;
        }).pipe(Effect.scoped),
      );

      // A new browser context can recover the draft from the destination's persisted thread.
      const movedUrl = await browser.evaluate(() => {
        localStorage.removeItem("t3code:composer-drafts:v1");
        for (const key of Object.keys(localStorage)) {
          if (key.startsWith("t3code:moved-draft:")) localStorage.removeItem(key);
        }
        return location.href;
      });
      await app.open(movedUrl);
      await expect(screen.getByTestId("composer-editor")).toContainText("Unsent checkout notes");
      await app.screenshot("work-move-draft");
      expect(moved.modelSelection.model).toBe("showcase");
    } finally {
      await server.stop();
    }
  },
);
