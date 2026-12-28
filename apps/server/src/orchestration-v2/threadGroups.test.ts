import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { assert, it } from "vite-plus/test";
import { newGroupFor } from "./threadGroups.ts";

it("never makes a group for a launch or a fork", () => {
  assert.isUndefined(
    newGroupFor({
      title: "Ship the importer",
      lineage: {
        parentThreadId: null,
        relationshipToParent: null,
        rootThreadId: ThreadId.make("thread-1"),
      },
    }),
  );
});
