import { describe, expect, it } from "vite-plus/test";

import {
  splitNextPrompt,
  threadNextPrompt,
  visibleAnswerText,
  type NextPromptMessage,
} from "./nextPromptBlock.ts";

const block = (text: string) => `\n\n\`\`\`next-prompt\n${text}\n\`\`\``;
const answer = "I fixed the citation loss on the phone and checked it twice.";
const next = "Check the phone citations against yesterday's search and count any that went missing.";

let n = 0;
const user = (text: string, over: Partial<NextPromptMessage> = {}): NextPromptMessage => ({
  id: `m${++n}`, role: "user", createdBy: "user", text, runId: `r${n}`, ...over,
});
const agent = (text: string, over: Partial<NextPromptMessage> = {}): NextPromptMessage => ({
  id: `m${++n}`, role: "assistant", createdBy: "agent", text, runId: `r${n}`, ...over,
});

describe("splitNextPrompt", () => {
  it("separates a trailing block and hides it from the answer", () => {
    expect(splitNextPrompt(answer + block(next))).toEqual({ answer, next, declined: false });
    expect(visibleAnswerText(answer + block(next) + "\n")).toBe(answer);
  });
  it("treats none as a deliberate silence", () => {
    expect(splitNextPrompt(answer + block("none"))).toEqual({ answer, next: null, declined: true });
    expect(splitNextPrompt(answer + block("None."))).toMatchObject({ declined: true });
  });
  it("leaves a quoted example alone when the answer carries on", () => {
    const quoted = `The format is:${block("the prompt")}\nThat is all the format needs.`;
    expect(splitNextPrompt(quoted)).toEqual({ answer: quoted, next: null, declined: false });
  });
  it("takes only the last block and keeps code blocks in the answer", () => {
    const code = "Run this:\n\n```sh\nls\n```";
    expect(splitNextPrompt(code)).toMatchObject({ answer: code, next: null });
    expect(splitNextPrompt(code + block(next))).toEqual({ answer: code, next, declined: false });
  });
  it("holds back a block that is still streaming and never offers it", () => {
    for (const tail of ["\n\n```n", "\n\n```next-pro", "\n\n```next-prompt", "\n\n```next-prompt\nCheck the ph"]) {
      expect(splitNextPrompt(answer + tail)).toEqual({ answer, next: null, declined: false });
    }
    // An ordinary closing fence is not a partial block.
    expect(visibleAnswerText("```sh\nls\n```")).toBe("```sh\nls\n```");
  });
  it("accepts longer and tilde fences", () => {
    expect(splitNextPrompt(`${answer}\n\n~~~next-prompt\n${next}\n~~~`)).toMatchObject({ next });
    expect(splitNextPrompt(`${answer}\n\n\`\`\`\`next-prompt\n${next}\n\`\`\`\``)).toMatchObject({ next });
  });
});

describe("threadNextPrompt", () => {
  const offered = (messages: NextPromptMessage[]) => {
    const found = threadNextPrompt(messages);
    return found?.kind === "offer" ? found.text : (found?.kind ?? null);
  };

  it("shows the block on the newest answer and nothing for older threads", () => {
    expect(offered([user("Fix citations."), agent(answer + block(next))])).toBe(next);
    expect(offered([user("Fix citations."), agent(answer)])).toBeNull();
  });
  it("retires it the moment the person says something", () => {
    const before = [user("Fix citations."), agent(answer + block(next))];
    expect(offered([...before, user("No shared record. Keep them on the phone.")])).toBeNull();
  });
  it("replaces a pending proposal after a correction sent mid-answer", () => {
    const corrected = "Count the citations the phone alone keeps after a restart.";
    expect(
      offered([
        user("Fix citations."),
        agent("Working on the shared record." + block(next), { runId: "run-a" }),
        user("No shared record. Keep them on the phone.", { runId: "run-a" }),
        agent("Kept them on the phone." + block(corrected), { runId: "run-a" }),
      ]),
    ).toBe(corrected);
    // Before the corrected answer arrives, the old proposal is already gone.
    expect(
      offered([user("Fix citations."), agent(answer + block(next)), user("No shared record.")]),
    ).toBeNull();
  });
  it("still shows it after a wake-up or another thread had the last word", () => {
    const base = [user("Fix citations."), agent(answer + block(next))];
    for (const prompt of [
      user("A delegated task finished.", { createdBy: "agent", notification: true }),
      user("Please report status.", { createdBy: "agent", senderThreadId: "other" }),
      user("Scheduled check.", { scheduledTaskId: "t" }),
    ]) {
      expect(offered([...base, prompt, agent("Nothing changed.")])).toBe(next);
      expect(offered([...base, prompt, agent("Nothing changed." + block("none"))])).toBe(next);
    }
    // A thread only agents ever wrote to still shows its saved text.
    expect(
      offered([user("Do the check.", { createdBy: "agent", senderThreadId: "lead" }), agent(answer + block(next))]),
    ).toBe(next);
  });
  it("stays quiet on none, after a stop and while a decision waits", () => {
    expect(offered([user("Fix citations."), agent(answer + block("none"))])).toBe("none");
    expect(offered([user("stop"), agent("Stopped." + block(next))])).toBe("none");
    expect(offered([user("Fix citations."), agent("Which option do you want?" + block(next))])).toBe("none");
  });
  it("never offers secrets, outside actions or paths", () => {
    for (const bad of ["Deploy it to production now please.", "Use the password hunter2 to log in.", "Open /Users/someone/file and fix it."]) {
      expect(offered([user("Fix citations."), agent(answer + block(bad))])).toBe("none");
    }
  });
});
