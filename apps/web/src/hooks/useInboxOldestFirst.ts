import * as Schema from "effect/Schema";
import { useLocalStorage } from "./useLocalStorage";

export function useInboxOldestFirst() {
  return useLocalStorage("t3code:sidebar:inbox-oldest-first", true, Schema.Boolean);
}
