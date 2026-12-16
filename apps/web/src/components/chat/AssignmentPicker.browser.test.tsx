import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { AssignmentPicker } from "./AssignmentPicker";

it("expires a stale assignment preview but retains undo when another run starts", async () => {
  const replace = vi.fn((..._args: [string, number, number, string]) => true);
  const draft = "Make this work offline.";
  const picker = (runKey: string, prompt: string) => (
    <AssignmentPicker
      runKey={runKey}
      prompt={prompt}
      messages={undefined}
      options={[]}
      onReplace={replace}
    />
  );
  await using screen = await render(picker("first", draft));
  const open = page.getByRole("button", { name: "Upgrade prompt", exact: true });
  const accept = page.getByRole("button", { name: "Use assignment" });
  await open.click();
  await expect.element(accept).toBeVisible();
  await screen.rerender(picker("second", draft));
  await expect.element(accept).not.toBeInTheDocument();
  expect(replace).not.toHaveBeenCalled();
  await open.click();
  await accept.click();
  const added = String(replace.mock.calls[0]?.at(3));
  expect(added).toContain("local record of changes");
  const edited = draft + added + " Keep this private.";
  await screen.rerender(picker("third", edited));
  await page.getByRole("button", { name: "Undo prompt upgrade" }).click();
  expect(replace).toHaveBeenLastCalledWith(edited, draft.length, draft.length + added.length, "");
});
