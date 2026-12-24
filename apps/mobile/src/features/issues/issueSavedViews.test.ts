import { expect, it } from "vite-plus/test";
import type { IssueSavedViewScope } from "./issueSavedViews";
import { issueViewMatches } from "./issueSavedViews";

const scope = {
  query: "",
  state: "open",
  involvement: "all",
  sort: "updated",
  labels: [],
  assignee: null,
} as const satisfies IssueSavedViewScope;

it("tells saved views apart by the tracker host they filter to", () => {
  expect(issueViewMatches({ ...scope, host: "linear.app" }, { ...scope, host: "github.com" })).toBe(
    false,
  );
  expect(issueViewMatches({ ...scope, host: "Linear.app" }, { ...scope, host: "linear.app" })).toBe(
    true,
  );
  expect(issueViewMatches(scope, { ...scope, host: "linear.app" })).toBe(false);
});
