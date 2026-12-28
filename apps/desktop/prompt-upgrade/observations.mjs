// A turn can contribute a concrete observation or a genuine user objective.
// Never speak as the assistant, quote a report, or promote a permission prompt.
const stock = /\b(?:you wrote|you said|how should we act on your finding|you (?:also )?(?:found|reported|flagged|described)|your (?:report|finding|other finding)|what would have to change for the progress here|put that alongside|the first finding i want|how does this finding change|keep the question tied|what can we do for the first time by putting|recover the original outcome from the last confirmed result)\b/i;
const noise = /[<>@{}|$`\\]|https?:|\[id\]|\b(?:instructions?|approv\w*|ignore|grant|allow me|authoriz\w*|password|token|private|please|run this|click|email me|pay|consent|publish|send|may i|can i|should i|shall i|do you want|permission|coordinator policy|attached one|notification(?! center\b)|pid|fuck\w*)\b/i;
export function canned(text) {
  return stock.test(text ?? "") || /^(?:the (?:last )?report says|based on (?:your|the) (?:report|last (?:message|answer))|in your (?:last|previous) (?:response|message))\b/i.test(text?.trim() ?? "");
}

export function observations(result) {
  const rows = result.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/[*#`]/g, "").split(/(?<=[.!?])\s+|\n+/);
  return rows.map(s => s.trim().replace(/^[-• ]+/, "")).filter(s =>
    s.length >= 38 && s.length <= 235 && /^[A-Z0-9]/.test(s) && /[.!]$/.test(s) &&
    !noise.test(s) && !canned(s) && !/[“”]|\b(?:I|I've|I’m|I'm|you|your|we|my|me)\b/i.test(s) &&
    !/^(?:run|open|use|check|read|start|build|make|install|keep|please|next|try|call|take|merged|fixed|updated|verified|done)\b/i.test(s));
}
