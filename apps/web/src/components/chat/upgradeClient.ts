export const desktopEditor =
  typeof location !== "undefined" &&
  location.protocol === "t3code:" &&
  location.hostname === "app";
export function isDesktopEditor(): boolean {
  return desktopEditor;
}
export type UpgradeInput = { draft: string; history: readonly { role: string; text: string }[] };
export type SuggestInput = {
  runKey: string;
  threadArc: readonly { role: "user" | "assistant"; text: string }[];
  goal: string;
  originalGoal?: string;
  result: string;
  advisory: boolean;
  turnKind?: string;
  unfinished?: boolean;
  produced?: {
    readonly outcomeKind: string;
    readonly artifacts: readonly string[];
    readonly routes: readonly string[];
    readonly workflows: readonly string[];
    readonly verifiedClaims: readonly string[];
    readonly failureReason?: string;
  };
  priorProduced?: readonly string[];
  priorCapabilities: readonly string[];
  priorSuggestions?: readonly string[];
  format?: "text" | "set";
};

async function callLocalEditor(
  endpoint: "/upgrade" | "/suggest" | "/client-event",
  proofPrefix: "draft:" | "suggest:" | "event:",
  payload: Record<string, unknown>,
  signal: AbortSignal,
): Promise<string> {
  if (location.protocol !== "t3code:" || location.hostname !== "app")
    throw new Error("Desktop required");
  const config = await fetch("/upgrade-local.json", { cache: "no-store", signal });
  const { port, key } = (await config.json()) as { port: number; key: string };
  if (!Number.isInteger(port) || port < 1024 || port > 65535 || !/^[a-f0-9]{64}$/.test(key))
    throw new Error("Unavailable");
  const bytes = new TextEncoder();
  const signing = await crypto.subtle.importKey(
    "raw",
    bytes.encode(key),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  async function sign(value: string) {
    const hash = await crypto.subtle.sign("HMAC", signing, bytes.encode(value));
    return Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, "0")).join("");
  }
  const post = async (body: string, proof?: string) => {
    const response = await fetch("http://127.0.0.1:" + port + endpoint, {
      method: "POST",
      redirect: "error",
      credentials: "omit",
      signal,
      headers: { "Content-Type": "application/json", ...(proof ? { "X-T3-Edit": proof } : {}) },
      body,
    });
    if (!response.ok) throw new Error("Editor unavailable");
    return response.text();
  };
  const nonce = Array.from(crypto.getRandomValues(new Uint8Array(18)), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
  if ((await post(nonce)) !== (await sign("server:" + nonce)))
    throw new Error("Unrecognized editor");
  const body = JSON.stringify({ ...payload, time: Date.now() });
  return post(body, await sign(proofPrefix + body));
}

export async function requestUpgrade(
  input: UpgradeInput,
  signal: AbortSignal,
  repair = false,
): Promise<string> {
  return callLocalEditor("/upgrade", "draft:", { ...input, repair }, signal);
}

export async function requestSuggestion(
  input: SuggestInput,
  signal: AbortSignal,
): Promise<string> {
  return callLocalEditor("/suggest", "suggest:", { ...input, format: input.format ?? "set" }, signal);
}

export function reportUpgradeEvent(event: {
  outcome: string;
  rule?: string | null;
  lensId?: string;
  editRatio?: number;
  heavilyEdited?: boolean;
  paired?: boolean;
  deJargoned?: boolean;
  draftChars?: number;
  historyCount?: number;
}): void {
  if (!desktopEditor) return;
  void callLocalEditor("/client-event", "event:", event, AbortSignal.timeout(3000)).catch(() => {});
}
