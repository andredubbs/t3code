export function inlineCodeDelimiters(code: string) {
  let width = 1;
  for (const [run] of code.matchAll(/`+/g)) width = Math.max(width, run.length + 1);
  const fence = "`".repeat(width);
  // CommonMark strips one edge space from content that has both and isn't all spaces.
  const spaceEdges = code.startsWith(" ") && code.endsWith(" ") && /[^ ]/.test(code);
  const pad = spaceEdges || code.startsWith("`") || code.endsWith("`") ? " " : "";
  return { open: fence + pad, close: pad + fence };
}
