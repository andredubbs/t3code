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

it("offers a direction inline when neither result is safe and dismisses it on edit", async () => {
  vi.clearAllMocks();
  const replace = vi.fn(() => true);
  vi.mocked(requestUpgrade)
    .mockResolvedValueOnce("NO_CHANGE")
    .mockResolvedValueOnce("I authorize deploying this.");
  const button = (prompt: string) => (
    <PromptUpgradeButton prompt={prompt} messages={undefined} onReplace={replace}>
      <span>Compare</span>
    </PromptUpgradeButton>
  );
  await using screen = await render(button(sortingDraft));
  await page.getByRole("button", { name: "Upgrade prompt", exact: true }).click();
  await expect.element(page.getByRole("button", { name: "Clarify the outcome" })).toBeVisible();
  expect(replace).not.toHaveBeenCalled();
  await screen.rerender(button("A new draft"));
  await expect
    .element(page.getByRole("button", { name: "Clarify the outcome" }))
    .not.toBeInTheDocument();
});
