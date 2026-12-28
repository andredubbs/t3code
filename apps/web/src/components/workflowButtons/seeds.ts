// The requests behind Finish it and Check it. One press fills the composer
// with a version written for the open thread; nothing posts until send.

export type WorkflowMode = "finish" | "check";

export const workflowSeeds: Record<WorkflowMode, string> = {
  finish:
    "Finish the job in this thread. Recover my original goal and every later correction, compare them with what has actually been done and proven where I will use it, and carry the remaining work through to that outcome within the authority I have already given. Don't end at a checkpoint, a plan or a question about whether to proceed. If something truly needs me, finish everything else first, then name exactly what you need.",
  check:
    "Check your last answer before I rely on it. For each claim my goal depends on, say in one plain line what it was checked against and where that expectation came from. Rebuild factual yardsticks from what the outcome actually needs, such as what really shipped, what the task really requires or the full list that should exist, not from limits or references you set yourself. Fix any self-set limit within the authority I have given and check again. Permission works the other way: quote my exact words for any send, submit, post, purchase or other outside action, and leave that action undone unless I named it explicitly.",
};

// Words already typed become the focus, ahead of the request.
export function workflowDraft(mode: WorkflowMode, typed: string): string {
  const focus = typed.trim();
  return focus ? `${focus}\n\n${workflowSeeds[mode]}` : workflowSeeds[mode];
}

// Recover fills a composer without clobbering what Andrew already wrote there.
export function fillComposer(existing: string, request: string): string | null {
  const current = existing;
  const next = request.trim();
  if (!next) return null;
  if (current.includes(next)) return null;
  return current.trim() ? `${current}\n\n${next}` : next;
}
