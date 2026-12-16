export const desktopEditor = location.protocol === "t3code:" && location.hostname === "app";
export type UpgradeInput = { draft: string; history: readonly { role: string; text: string }[] };
export async function requestUpgrade(
  input: UpgradeInput,
  signal: AbortSignal,
  repair = false,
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
    const response = await fetch("http://127.0.0.1:" + port + "/upgrade", {
      method: "POST",
      redirect: "error",
      credentials: "omit",
      signal,
      headers: { "Content-Type": "application/json", ...(proof ? { "X-T3-Edit": proof } : {}) },
      body,
    });
    if (!response.ok) throw new Error("Upgrade unavailable");
    return response.text();
  };
  const nonce = Array.from(crypto.getRandomValues(new Uint8Array(18)), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
  if ((await post(nonce)) !== (await sign("server:" + nonce)))
    throw new Error("Unrecognized editor");
  const body = JSON.stringify({ ...input, repair, time: Date.now() });
  return post(body, await sign("draft:" + body));
}
