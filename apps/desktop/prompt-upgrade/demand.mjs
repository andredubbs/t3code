import { getPriority, setPriority } from "node:os";

// Lower only this short-lived helper and its children, before loading the
// editor. A deliberate Upgrade stays at the application's normal priority.
if (process.argv[3] === "/suggest" || process.argv[3] === "/client-event") {
  try {
    setPriority(0, Math.max(getPriority(0), 10));
  } catch {
    // Some platforms leave process priority under host control.
  }
}
const { editOnce } = await import("./editor.mjs");
await editOnce();
