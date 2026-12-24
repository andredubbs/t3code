import { CommandId, MessageId } from "@t3tools/contracts/baseSchemas";
import { sha256 } from "@noble/hashes/sha2";
import * as Hex from "effect/encoding/Hex";

// A draft thread has exactly one first message. After reload its persisted thread
// ID is our nonce. Include the actual intent because receipt replay checks only
// the thread ID. Follow-ups, even identical ones, always get fresh IDs.
export function draftLaunchIdentity(input: {
  readonly environmentId: string;
  readonly threadId: string;
  readonly projectId: string;
  readonly text: string;
  readonly model: unknown;
  readonly context: unknown;
  readonly workspace: unknown;
  readonly runtimeMode: string;
  readonly attachments?: unknown;
}) {
  const fields: unknown[] = [
    input.environmentId,
    input.threadId,
    input.projectId,
    input.text,
    input.model,
    input.context,
    input.workspace,
    input.runtimeMode,
  ];
  if (input.attachments !== undefined) {
    fields.push(input.attachments);
  }
  const digest = Hex.encode(sha256(new TextEncoder().encode(JSON.stringify(fields))));
  return {
    commandId: CommandId.make("draft:" + digest),
    messageId: MessageId.make("first:" + digest),
  };
}
