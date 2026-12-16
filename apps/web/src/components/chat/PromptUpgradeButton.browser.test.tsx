import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { PromptUpgradeButton } from "./PromptUpgradeButton";
import { requestUpgrade } from "./upgradeClient";

vi.mock("./upgradeClient", () => ({ requestUpgrade: vi.fn() }));

it("undo restores the draft and another upgrade requests a fresh assignment", async () => {
  const draft = "Make field sorting faster.";
  const first = "Group the records by when collectors need to act.";
  const second = "Capture observations once and reuse them across stations.";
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
