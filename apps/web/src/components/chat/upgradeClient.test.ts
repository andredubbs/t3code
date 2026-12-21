import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { requestUpgrade, UpgradeClientError } from "./upgradeClient";

const validKey = "a".repeat(64);
const validConfig = { port: 43210, key: validKey };

async function signValue(key: string, value: string): Promise<string> {
  const bytes = new TextEncoder();
  const signing = await crypto.subtle.importKey(
    "raw",
    bytes.encode(key),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const hash = await crypto.subtle.sign("HMAC", signing, bytes.encode(value));
  return Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, "0")).join("");
}

function mockDesktopLocation() {
  vi.stubGlobal("location", { protocol: "t3code:", hostname: "app" });
}

function legacyProbe(init?: RequestInit) {
  expect(init?.method).toBe("HEAD");
  expect(init?.body).toBeUndefined();
  return new Response(null, { status: 404 });
}

function mockFetchWithUpgradeStatus(status: number, body: unknown) {
  let call = 0;
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
    if (url === "/_prompt-editor/available") return legacyProbe(init);
    call += 1;
    if (call === 1) {
      return new Response(JSON.stringify(validConfig), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (call === 2) {
      const nonce = String(init?.body ?? "");
      return new Response(await signValue(validKey, "server:" + nonce), { status: 200 });
    }
    return new Response(typeof body === "string" ? body : JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json" },
    });
  });
}

describe("upgradeClient error classification", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("delivers a deliberate edit through the on-demand desktop bridge without a listener", async () => {
    mockDesktopLocation();
    const calls: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      calls.push(String(url));
      if (url === "/upgrade-local.json") return Response.json(validConfig);
      if (url === "/_prompt-editor/available") {
        expect(init?.method).toBe("HEAD");
        expect(init?.body).toBeUndefined();
        return new Response(null, { status: 204, headers: { "x-t3-prompt-editor": "once" } });
      }
      expect(url).toBe("/_prompt-editor/upgrade");
      const sent = JSON.parse(String(init?.body));
      expect(sent.draft).toBe("continue the work here");
      expect(sent.threadId).toBe("thread-abc");
      expect(sent.runKey).toBe("thread-abc:run-1:1");
      return new Response("Continue the work here.");
    });
    const draft = "continue the work here";
    expect(
      await requestUpgrade(
        { draft, history: [], threadId: "thread-abc", runKey: "thread-abc:run-1:1" },
        new AbortController().signal,
      ),
    ).toBe("Continue the work here.");
    expect(calls).toEqual([
      "/upgrade-local.json",
      "/_prompt-editor/available",
      "/_prompt-editor/upgrade",
    ]);
  });

  it("renews the proof after a dropped connection and never sends an unverified draft", async () => {
    mockDesktopLocation();
    let attempts = 0;
    const nonces: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      if (url === "/_prompt-editor/available") return legacyProbe(init);
      if (url === "/upgrade-local.json") return Response.json(validConfig);
      const body = String(init?.body);
      if (!body.startsWith("{")) {
        nonces.push(body);
        return new Response(await signValue(validKey, "server:" + body));
      }
      if (++attempts === 1) throw new TypeError("Connection lost");
      return new Response("Restored");
    });
    expect(await requestUpgrade({ draft: "Test", history: [] }, new AbortController().signal)).toBe(
      "Restored",
    );
    expect(new Set(nonces).size).toBe(2);
  });

  it("classifies 429 busy responses with structured detail", async () => {
    mockDesktopLocation();
    mockFetchWithUpgradeStatus(429, {
      code: "busy",
      detail: "All 3 local upgrade slots are busy.",
    });
    const controller = new AbortController();
    await expect(
      requestUpgrade({ draft: "Check this.", history: [] }, controller.signal),
    ).rejects.toMatchObject({
      name: "UpgradeClientError",
      code: "busy",
      status: 429,
      detail: "All 3 local upgrade slots are busy.",
    });
  });

  it("classifies 409 unconfigured and 503 backend_error responses", async () => {
    mockDesktopLocation();
    mockFetchWithUpgradeStatus(409, {
      code: "unconfigured",
      detail: "No text-generation model is selected in T3 Settings.",
    });
    const controller = new AbortController();
    await expect(
      requestUpgrade({ draft: "Check this.", history: [] }, controller.signal),
    ).rejects.toMatchObject({
      code: "unconfigured",
      status: 409,
    });

    vi.restoreAllMocks();
    mockFetchWithUpgradeStatus(503, {
      code: "quota_exhausted",
      detail: "All enabled seats rate-limited.",
    });
    await expect(
      requestUpgrade({ draft: "Check this.", history: [] }, controller.signal),
    ).rejects.toMatchObject({
      code: "quota_exhausted",
      status: 503,
      detail: "All enabled seats rate-limited.",
    });

    vi.restoreAllMocks();
    mockFetchWithUpgradeStatus(503, { code: "backend_error", detail: "spawn EPIPE" });
    await expect(
      requestUpgrade({ draft: "Check this.", history: [] }, controller.signal),
    ).rejects.toMatchObject({
      code: "backend_error",
      status: 503,
      detail: "spawn EPIPE",
    });
  });

  it("classifies TimeoutError and refused connections distinctly", async () => {
    mockDesktopLocation();
    let call = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      if (url === "/_prompt-editor/available") return legacyProbe(init);
      call += 1;
      if (call === 1) return new Response(JSON.stringify(validConfig), { status: 200 });
      throw new DOMException("The operation timed out.", "TimeoutError");
    });
    await expect(
      requestUpgrade({ draft: "Check this.", history: [] }, new AbortController().signal),
    ).rejects.toBeInstanceOf(UpgradeClientError);
    await expect(
      requestUpgrade({ draft: "Check this.", history: [] }, new AbortController().signal),
    ).rejects.toMatchObject({ code: "timeout" });

    vi.restoreAllMocks();
    call = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      if (url === "/_prompt-editor/available") return legacyProbe(init);
      call += 1;
      if (call % 2 === 1) return new Response(JSON.stringify(validConfig), { status: 200 });
      throw new TypeError("Failed to fetch");
    });
    await expect(
      requestUpgrade({ draft: "Check this.", history: [] }, new AbortController().signal),
    ).rejects.toMatchObject({ code: "service_unreachable" });
  });
});
