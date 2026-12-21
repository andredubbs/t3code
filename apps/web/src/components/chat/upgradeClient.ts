export const desktopEditor =
  typeof location !== "undefined" && location.protocol === "t3code:" && location.hostname === "app";
export function isDesktopEditor(): boolean {
  return desktopEditor;
}
export type UpgradeInput = {
  acceptedSuggestion?: boolean;
  draft: string;
  history: readonly { role: string; text: string }[];
  threadId?: string;
  runKey?: string;
};
export type SuggestInput = {
  runKey: string;
  threadId?: string;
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

export type UpgradeClientErrorCode =
  | "brief_refused"
  | "busy"
  | "quota_exhausted"
  | "unconfigured"
  | "timeout"
  | "service_unreachable"
  | "backend_error"
  | "invalid_payload"
  | "desktop_required"
  | "invalid_config"
  | "unrecognized_editor";

// oxlint-disable-next-line effecttsgo/extends-native-error -- This client reports promise rejections to the browser composer.
export class UpgradeClientError extends Error {
  readonly code: UpgradeClientErrorCode;
  readonly status?: number;
  readonly detail?: string;

  constructor(
    code: UpgradeClientErrorCode,
    message: string,
    options?: { status?: number | undefined; detail?: string | undefined },
  ) {
    super(message);
    this.name = "UpgradeClientError";
    this.code = code;
    if (options?.status !== undefined) this.status = options.status;
    if (options?.detail) this.detail = options.detail;
  }
}

async function parseErrorBody(
  response: Response,
): Promise<{ code?: string; detail?: string } | null> {
  try {
    const raw = await response.text();
    if (!raw.trim()) return null;
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== "object" || parsed === null) return null;
    const obj = parsed as { code?: unknown; detail?: unknown };
    return {
      ...(typeof obj.code === "string" ? { code: obj.code } : {}),
      ...(typeof obj.detail === "string" ? { detail: obj.detail } : {}),
    };
  } catch {
    return null;
  }
}

function classifyHttpError(
  status: number,
  body: { code?: string; detail?: string } | null,
): UpgradeClientError {
  const detail = body?.detail;
  if (status === 422 && body?.code === "brief_refused") {
    return new UpgradeClientError("brief_refused", "Local brief refused", { status, detail });
  }
  if (body?.code === "quota_exhausted") {
    return new UpgradeClientError("quota_exhausted", "Upgrade quota exhausted", { status, detail });
  }
  if (status === 429 || body?.code === "busy") {
    return new UpgradeClientError("busy", "Editor busy", { status, detail });
  }
  if (status === 409 || body?.code === "unconfigured") {
    return new UpgradeClientError("unconfigured", "Editor unconfigured", { status, detail });
  }
  if (status === 400 || status === 413 || body?.code === "invalid_payload") {
    return new UpgradeClientError("invalid_payload", "Invalid upgrade payload", { status, detail });
  }
  if (status === 403) {
    return new UpgradeClientError("unrecognized_editor", "Unrecognized editor", { status, detail });
  }
  return new UpgradeClientError("backend_error", "Editor unavailable", { status, detail });
}

function isTimeoutError(error: unknown): boolean {
  return (error instanceof DOMException || error instanceof Error) && error.name === "TimeoutError";
}

async function callLocalEditor(
  endpoint: "/upgrade" | "/suggest" | "/client-event",
  proofPrefix: "draft:" | "suggest:" | "event:",
  payload: Record<string, unknown>,
  signal: AbortSignal,
): Promise<string> {
  if (location.protocol !== "t3code:" || location.hostname !== "app")
    throw new UpgradeClientError("desktop_required", "Desktop required");
  let config: Response;
  try {
    config = await fetch("/upgrade-local.json", { cache: "no-store", signal });
  } catch (error) {
    if (isTimeoutError(error)) throw new UpgradeClientError("timeout", "Upgrade timed out");
    if (signal.aborted) throw error;
    throw new UpgradeClientError("invalid_config", "Local upgrade config is missing");
  }
  if (!config.ok) {
    throw new UpgradeClientError("invalid_config", "Local upgrade config is missing", {
      status: config.status,
    });
  }
  let port: number;
  let key: string;
  try {
    ({ port, key } = (await config.json()) as { port: number; key: string });
  } catch {
    throw new UpgradeClientError("invalid_config", "Unavailable");
  }
  if (!Number.isInteger(port) || port < 1024 || port > 65535 || !/^[a-f0-9]{64}$/.test(key))
    throw new UpgradeClientError("invalid_config", "Unavailable");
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
  const post = async (url: string, body: string, proof?: string) => {
    let response: Response;
    try {
      response = await fetch(url, {
        method: "POST",
        redirect: "error",
        credentials: "omit",
        signal,
        headers: { "Content-Type": "application/json", ...(proof ? { "X-T3-Edit": proof } : {}) },
        body,
      });
    } catch (error) {
      if (isTimeoutError(error)) throw new UpgradeClientError("timeout", "Upgrade timed out");
      if (signal.aborted) throw error;
      throw new UpgradeClientError("service_unreachable", "Local upgrade service is not reachable");
    }
    if (!response.ok) {
      throw classifyHttpError(response.status, await parseErrorBody(response));
    }
    return response.text();
  };
  // Probe without a body. An older packaged protocol or custom frontend
  // must never receive draft bytes at a route it does not implement.
  const bridge = await fetch("/_prompt-editor/available", {
    method: "HEAD",
    cache: "no-store",
    signal,
    redirect: "error",
  }).catch(() => null);
  signal.throwIfAborted();
  if (bridge?.status === 204 && bridge.headers.get("x-t3-prompt-editor") === "once") {
    const body = JSON.stringify({ ...payload, time: Date.now() });
    return post("/_prompt-editor" + endpoint, body, await sign(proofPrefix + body));
  }
  const legacy = "http://127.0.0.1:" + port + endpoint;
  const nonce = Array.from(crypto.getRandomValues(new Uint8Array(18)), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
  if ((await post(legacy, nonce)) !== (await sign("server:" + nonce)))
    throw new UpgradeClientError("unrecognized_editor", "Unrecognized editor");
  const body = JSON.stringify({ ...payload, time: Date.now() });
  return post(legacy, body, await sign(proofPrefix + body));
}

export async function requestUpgrade(
  input: UpgradeInput,
  signal: AbortSignal,
  repair = false,
): Promise<string> {
  // An editor update may close the loopback socket between challenge and
  // rewrite. Authenticate the new listener before retrying the same draft.
  for (const delay of [150, 450, 1000, 0]) {
    signal.throwIfAborted();
    try {
      return await callLocalEditor("/upgrade", "draft:", { ...input, repair }, signal);
    } catch (error) {
      if (!delay || !(error instanceof UpgradeClientError) || error.code !== "service_unreachable")
        throw error;
      await new Promise<void>((resolve) => setTimeout(resolve, delay));
    }
  }
  throw new UpgradeClientError("service_unreachable", "Editor unavailable");
}

export async function requestSuggestion(
  input: SuggestInput | { byRun: true; runKey: string; threadId: string; format?: "set" },
  signal: AbortSignal,
): Promise<string> {
  return callLocalEditor(
    "/suggest",
    "suggest:",
    { ...input, fullBrief: true, format: input.format ?? "set", lookupComplete: true },
    signal,
  );
}

export function reportUpgradeEvent(event: {
  runKey?: string;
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
  if (!desktopEditor || event.outcome === "suggestion_visible") return;
  void callLocalEditor("/client-event", "event:", event, AbortSignal.timeout(3000)).catch(() => {});
}
