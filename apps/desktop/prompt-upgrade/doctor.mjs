#!/usr/bin/env node
/**
 * t3-upgrade-doctor: End-to-end diagnostic and health gate for T3 Code's
 * local Prompt Upgrade button stack (LaunchAgent, warm Claude children,
 * customFrontend capability match, settings, CORS/HMAC handshake, and
 * privacy-safe rejection telemetry from ~/.local/state/t3-prompt-upgrade/).
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

const HOME = NodeOS.homedir();
const MOD_DIR = NodePath.join(HOME, ".local/share/t3-mods/prompt-upgrade");
const STATE_DIR = NodePath.join(HOME, ".local/state/t3-prompt-upgrade");
const EVENTS_FILE = NodePath.join(STATE_DIR, "events.jsonl");
const STATUS_FILE = NodePath.join(STATE_DIR, "status.json");

function parseArgs(argv) {
  return {
    live: argv.includes("--live"),
    json: argv.includes("--json"),
  };
}

function readJson(file) {
  try {
    return { ok: true, value: JSON.parse(NodeFS.readFileSync(file, "utf8")) };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
}

function checkServiceAndWarm() {
  const out = NodeChildProcess.spawnSync("ps", ["-eo", "pid,ppid,lstart,args"], {
    encoding: "utf8",
  });
  if (out.status !== 0) return { ok: false, error: "ps failed" };
  const lines = out.stdout.split("\n");
  let editorPid = null;
  for (const line of lines) {
    if (line.includes("/.local/share/t3-mods/prompt-upgrade/editor.mjs")) {
      const m = line.trim().match(/^(\d+)\s+/);
      if (m) editorPid = Number(m[1]);
    }
  }
  if (!editorPid) return { ok: false, error: "editor.mjs process not running" };
  let warmCount = 0;
  for (const line of lines) {
    const m = line.trim().match(/^(\d+)\s+(\d+)\s+/);
    if (m && Number(m[2]) === editorPid && line.includes("claude")) warmCount += 1;
  }
  return { ok: true, pid: editorPid, warmChildren: warmCount };
}

function checkSettingsAndFrontend() {
  const issues = [];
  const settings = readJson(NodePath.join(HOME, ".t3/userdata/settings.json"));
  const sel = settings.ok ? settings.value?.textGenerationModelSelection : null;
  const modelOk = sel?.instanceId === "claudeAgent" && sel?.model === "claude-sonnet-5-5";
  if (!modelOk) {
    issues.push(
      `settings.json textGenerationModelSelection is ${JSON.stringify(sel)} (expected claudeAgent/claude-sonnet-5-5)`,
    );
  }
  const editorCfg = readJson(NodePath.join(MOD_DIR, "upgrade-local.json"));
  if (!editorCfg.ok) issues.push(`missing editor upgrade-local.json: ${editorCfg.error}`);

  const desktop = readJson(NodePath.join(HOME, ".t3/userdata/desktop-settings.json"));
  const dir = desktop.ok ? desktop.value?.customFrontend?.directory : null;
  if (!dir) {
    issues.push("desktop-settings.json has no customFrontend.directory");
  } else {
    const feCfg = readJson(NodePath.join(dir, "upgrade-local.json"));
    if (!feCfg.ok) {
      issues.push(`customFrontend missing upgrade-local.json: ${feCfg.error}`);
    } else if (
      editorCfg.ok &&
      (feCfg.value.port !== editorCfg.value.port || feCfg.value.key !== editorCfg.value.key)
    ) {
      issues.push("customFrontend upgrade-local.json port/key does not match editor.mjs");
    }
  }
  return {
    ok: issues.length === 0,
    port: editorCfg.ok ? editorCfg.value.port : null,
    key: editorCfg.ok ? editorCfg.value.key : null,
    customFrontend: dir || null,
    issues,
  };
}

async function checkHandshake(port, key) {
  const issues = [];
  const url = `http://127.0.0.1:${port}/upgrade`;
  try {
    const opt = await fetch(url, {
      method: "OPTIONS",
      headers: {
        Origin: "t3code://app",
        "Access-Control-Request-Method": "POST",
        "Access-Control-Request-Headers": "content-type, x-t3-edit",
      },
    });
    if (opt.status !== 204) issues.push(`OPTIONS preflight returned ${opt.status} (expected 204)`);
  } catch (err) {
    return { ok: false, issues: [`OPTIONS preflight failed: ${err?.message || err}`] };
  }
  try {
    const challenge = NodeCrypto.randomUUID();
    const expected = NodeCrypto.createHmac("sha256", key).update("server:" + challenge).digest("hex");
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "t3code://app" },
      body: challenge,
    });
    const body = await res.text();
    if (res.status !== 200 || body !== expected) {
      issues.push(`HMAC challenge mismatch (status=${res.status})`);
    }
  } catch (err) {
    issues.push(`HMAC challenge failed: ${err?.message || err}`);
  }
  return { ok: issues.length === 0, issues };
}

async function runLiveCanary(port, key) {
  const url = `http://127.0.0.1:${port}/upgrade`;
  const payload = JSON.stringify({
    draft: "Compare SQLite vs DuckDB for local log queries.",
    history: [],
    time: Date.now(),
  });
  const sig = NodeCrypto.createHmac("sha256", key).update("draft:" + payload).digest("hex");
  const t0 = Date.now();
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "t3code://app",
        "X-T3-Edit": sig,
      },
      body: payload,
    });
    const text = await res.text();
    const ms = Date.now() - t0;
    const ok = res.status === 200 && text.trim().length > 40 && text.trim() !== "NO_CHANGE";
    return { ok, status: res.status, ms, outputChars: text.length };
  } catch (err) {
    return { ok: false, ms: Date.now() - t0, error: err?.message || String(err) };
  }
}

function summarizeTelemetry() {
  if (!NodeFS.existsSync(EVENTS_FILE)) {
    return { present: false, total: 0, recent: [], scopeRejectionsByRule: {} };
  }
  const lines = NodeFS.readFileSync(EVENTS_FILE, "utf8").trim().split("\n").filter(Boolean);
  const events = [];
  for (const line of lines.slice(-100)) {
    try {
      events.push(JSON.parse(line));
    } catch {
      /* skip malformed line */
    }
  }
  const byOutcome = {};
  const byRule = {};
  for (const ev of events) {
    byOutcome[ev.outcome] = (byOutcome[ev.outcome] || 0) + 1;
    if (ev.outcome === "scope_rejected" && ev.rule) {
      byRule[ev.rule] = (byRule[ev.rule] || 0) + 1;
    }
  }
  const status = NodeFS.existsSync(STATUS_FILE) ? readJson(STATUS_FILE).value : null;
  return {
    present: true,
    totalLogged: lines.length,
    windowSize: events.length,
    byOutcome,
    scopeRejectionsByRule: byRule,
    recent: events.slice(-5),
    editorPidFromStatus: status?.pid ?? null,
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const service = checkServiceAndWarm();
  const config = checkSettingsAndFrontend();
  const handshake =
    config.port && config.key
      ? await checkHandshake(config.port, config.key)
      : { ok: false, issues: ["skipped: missing port/key"] };
  const canary =
    args.live && handshake.ok ? await runLiveCanary(config.port, config.key) : null;
  const telemetry = summarizeTelemetry();

  const failed = [];
  if (!service.ok) failed.push("service");
  if (!config.ok) failed.push("config");
  if (!handshake.ok) failed.push("handshake");
  if (canary && !canary.ok) failed.push("live_canary");

  const report = {
    ok: failed.length === 0,
    checkedAt: new Date().toISOString(),
    failed,
    service,
    config: {
      ok: config.ok,
      port: config.port,
      customFrontend: config.customFrontend,
      issues: config.issues,
    },
    handshake,
    canary,
    telemetry,
  };

  if (args.json) {
    console.log(JSON.stringify(report, null, 2));
  } else if (report.ok) {
    const extra = canary ? ` | live canary ${canary.ms}ms (${canary.outputChars} chars)` : "";
    console.log(
      `OK: t3-upgrade-doctor passed (pid=${service.pid}, warm=${service.warmChildren}, port=${config.port}, logged=${telemetry.totalLogged})${extra}`,
    );
    if (Object.keys(telemetry.scopeRejectionsByRule).length) {
      console.log("  Recent scope rejections by rule:", JSON.stringify(telemetry.scopeRejectionsByRule));
    }
  } else {
    console.error(`T3 UPGRADE DOCTOR FAILED (${failed.join(", ")}):`);
    for (const issue of [...(service.error ? [service.error] : []), ...config.issues, ...handshake.issues]) {
      console.error(`  - ${issue}`);
    }
    if (canary && !canary.ok) console.error(`  - live_canary: ${JSON.stringify(canary)}`);
  }
  process.exit(report.ok ? 0 : 1);
}

main();
