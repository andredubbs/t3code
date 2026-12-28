import * as Schema from "effect/Schema";
import {
  getLocalStorageItem,
  removeLocalStorageItem,
  setLocalStorageItem,
} from "./hooks/useLocalStorage";
import { type PortfolioEntry, projectTag } from "./portfolioPicker";

const key = (environment: string, thread: string) =>
  "t3code:draft-project:" + JSON.stringify([environment, thread]);
const draftSchema = Schema.Struct({ id: Schema.String, tag: Schema.String });

// A reused draft with text keeps its original contents. Only apply a choice
// after the corresponding first message was accepted with its header intact.
export function rememberDraftProject(
  environment: string,
  thread: string,
  row: PortfolioEntry["row"],
) {
  try {
    setLocalStorageItem(
      key(environment, thread),
      { id: row.id, tag: projectTag(row) },
      draftSchema,
    );
  } catch {
    /* A storage failure must never block opening a draft. */
  }
}
export function takeDraftProject(environment: string, thread: string, text: string) {
  try {
    const storageKey = key(environment, thread);
    const selection = getLocalStorageItem(storageKey, draftSchema);
    if (!selection) return null;
    removeLocalStorageItem(storageKey);
    return text
      .split("\n", 1)[0]
      ?.trimEnd()
      .endsWith(" · " + selection.id)
      ? selection.tag
      : null;
  } catch {
    return null;
  }
}
