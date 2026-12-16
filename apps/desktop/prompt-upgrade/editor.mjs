import { followFrontend } from "./frontend.mjs";
import { withinScope } from "./scope.mjs";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHTTP from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { generate } from "./generate.mjs";

// Desktop-only. The selected local frontend and this job share a per-install
// capability. Authenticate the helper before releasing any draft content.
const { key, port } = JSON.parse(
  NodeFS.readFileSync(new URL("./upgrade-local.json", import.meta.url), "utf8"),
);
const mac = (data) => NodeCrypto.createHmac("sha256", key).update(data).digest("hex");
const host = "127.0.0.1";
let busy = false;
const server = NodeHTTP.createServer(async (req, res) => {
  const end = (status, text = "") => {
    res.writeHead(status);
    res.end(text);
  };
  if (
    req.headers.host !== host + ":" + port ||
    req.url !== "/upgrade" ||
    (req.headers.origin && req.headers.origin !== "t3code://app")
  )
    return end(403);
  res.setHeader("Access-Control-Allow-Origin", "t3code://app");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Content-Type", "text/plain; charset=utf-8");
  if (req.method === "OPTIONS") {
    res.setHeader("Access-Control-Allow-Methods", "POST");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, X-T3-Edit");
    return end(204);
  }
  if (
    req.method !== "POST" ||
    req.headers["content-type"] !== "application/json" ||
    !(Number(req.headers["content-length"]) <= 64000)
  )
    return end(400);
  const controller = new AbortController();
  res.on("close", () => controller.abort());
  let owns = false;
  try {
    let body = "";
    req.setEncoding("utf8");
    for await (const part of req) {
      body += part;
      if (body.length > 64000) return end(413);
    }
    if (/^[0-9a-f-]{36}$/.test(body)) return end(200, mac("server:" + body));
    const proof = String(req.headers["x-t3-edit"] ?? "");
    if (
      !/^[a-f0-9]{64}$/.test(proof) ||
      !NodeCrypto.timingSafeEqual(Buffer.from(proof), Buffer.from(mac("draft:" + body)))
    )
      return end(403);
    const { draft, history, time, repair = false } = JSON.parse(body);
    if (
      typeof repair !== "boolean" ||
      !Number.isSafeInteger(time) ||
      Math.abs(time - Date.now()) > 15000 ||
      typeof draft !== "string" ||
      draft.length > 8000 ||
      !Array.isArray(history) ||
      history.length > 60 ||
      !history.every((m) => ["user", "assistant"].includes(m.role) && typeof m.text === "string") ||
      history.reduce((n, m) => n + m.text.length, 0) > 3500 ||
      (!draft.trim() && !history.length)
    )
      return end(400);
    if (busy) return end(429);
    const settings = JSON.parse(
      NodeFS.readFileSync(NodePath.join(NodeOS.homedir(), ".t3/userdata/settings.json"), "utf8"),
    );
    const selection = settings.textGenerationModelSelection;
    if (selection?.instanceId !== "claudeAgent" || selection.model !== "claude-sonnet-5-5")
      return end(409);
    busy = owns = true;
    const text = await generate(
      { draft, history },
      repair ? "repair" : "rewrite",
      controller.signal,
    );
    if (!withinScope(draft, text)) return end(200, "NO_CHANGE");
    end(200, text);
  } catch {
    if (!res.headersSent) end(503);
  } finally {
    if (owns) busy = false;
  }
});
server.requestTimeout = 10000;
server.listen(port, host, () => followFrontend(NodeOS.homedir(), JSON.stringify({ port, key })));
