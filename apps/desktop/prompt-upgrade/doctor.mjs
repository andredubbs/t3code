#!/usr/bin/env node
/**
 * t3-upgrade-doctor: End-to-end diagnostic, regression-corpus gate, and live UI
 * click verifier for T3 Code's local Prompt Upgrade button stack.
 *
 * Modes:
 *   t3-upgrade-doctor                  Check service, config, handshake, regression corpus & telemetry
 *   t3-upgrade-doctor --live           Also run a live signed HTTP /upgrade canary with boundary phrases
 *   t3-upgrade-doctor --ui             Also exercise the real Upgrade prompt button in T3 Code via
 *                                      background cua-driver (both ordinary-boundary rewrite & genuine stop)
 *   t3-upgrade-doctor --check-draft <text> [--rewrite <text>] [--history <text>]
 *                                      Diagnose exact rule + matched text in one step
 *   t3-upgrade-doctor --json           Emit structured JSON report
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { fileURLToPath } from "node:url";
import { evaluateClientAcceptance, evaluateClientGuard } from "./client-guard.mjs";
import { directoryHealth } from "./directory.mjs";
import { refreshBanditState } from "./evaluator.mjs";
import { refreshOptimizerPolicy } from "./optimizer.mjs";
import { loadPolicyDigest, refreshCompilerAndSync, verifySteadyStateDependencies } from "./compiler.mjs";
import { backendStatus } from "./generate.mjs";
import { withinScopeDetail } from "./scope.mjs";

const HERE = NodePath.dirname(fileURLToPath(import.meta.url));
const HOME = NodeOS.homedir();
const MOD_DIR = NodePath.join(HOME, ".local/share/t3-mods/prompt-upgrade");
const STATE_DIR = NodePath.join(HOME, ".local/state/t3-prompt-upgrade");
const EVENTS_FILE = NodePath.join(STATE_DIR, "events.jsonl");
const STATUS_FILE = NodePath.join(STATE_DIR, "status.json");
const CORPUS_FILE = NodePath.join(HERE, "regression-corpus.json");
const CUA_BIN = NodePath.join(HOME, ".local/bin/cua-driver");

function parseArgs(argv) {
  const valueOf = (flag) => {
    const i = argv.indexOf(flag);
    return i >= 0 && i + 1 < argv.length ? argv[i + 1] : null;
  };
  return {
    live: argv.includes("--live"),
    ui: argv.includes("--ui"),
    eval: argv.includes("--eval"),
    json: argv.includes("--json"),
    verbose: argv.includes("--verbose"),
    checkDraft: valueOf("--check-draft"),
    checkRewrite: valueOf("--rewrite"),
    checkHistory: valueOf("--history"),
    corpusPath: valueOf("--corpus") || CORPUS_FILE,
  };
}

function readJson(file) {
  try {
    return { ok: true, value: JSON.parse(NodeFS.readFileSync(file, "utf8")) };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
}

function materializeText(item, prefixKey, chunkKey, countKey, suffixKey, directKey) {
  if (typeof item[directKey] === "string") return item[directKey];
  const prefix = item[prefixKey] || "";
  const chunk = item[chunkKey] || "";
  const count = Number(item[countKey] || 0);
  const suffix = item[suffixKey] || "";
  return prefix + chunk.repeat(count) + suffix;
}

function checkServiceAndWarm() {
  const out = NodeChildProcess.spawnSync("ps", ["-eo", "pid,ppid,lstart,args"], {
    encoding: "utf8",
  });
  if (out.status !== 0) return { ok: false, layer: "editor_service", error: "ps failed" };
  const lines = out.stdout.split("\n");
  let editorPid = null;
  for (const line of lines) {
    if (line.includes("/.local/share/t3-mods/prompt-upgrade/editor.mjs")) {
      const m = line.trim().match(/^(\d+)\s+/);
      if (m) editorPid = Number(m[1]);
    }
  }
  if (!editorPid) {
    return {
      ok: false,
      layer: "editor_service",
      error: "editor.mjs LaunchAgent process not running",
    };
  }
  let warmCount = 0;
  for (const line of lines) {
    const m = line.trim().match(/^(\d+)\s+(\d+)\s+/);
    if (m && Number(m[2]) === editorPid && line.includes("claude")) warmCount += 1;
  }
  const preloadPath = NodePath.join(MOD_DIR, "preload.mjs");
  const preloadOk = NodeFS.existsSync(preloadPath) && NodeFS.statSync(preloadPath).size > 1000;
  return { ok: preloadOk, pid: editorPid, warmChildren: warmCount, preloadOk, ...(preloadOk ? {} : { layer: "preload_bundle", error: "preload.mjs missing or empty" }) };
}

function checkSettingsAndFrontend() {
  const issues = [];
  const settings = readJson(NodePath.join(HOME, ".t3/userdata/settings.json"));
  const sel = settings.ok ? settings.value?.textGenerationModelSelection : null;
  const modelOk = Boolean(
    typeof sel?.instanceId === "string" &&
      sel.instanceId.trim() &&
      typeof sel?.model === "string" &&
      sel.model.trim(),
  );
  if (!modelOk) {
    issues.push({
      layer: "settings",
      message: `settings.json textGenerationModelSelection is missing or invalid: ${JSON.stringify(sel)}`,
    });
  }
  const editorCfgPath = NodePath.join(MOD_DIR, "upgrade-local.json");
  const editorCfg = readJson(editorCfgPath);
  if (!editorCfg.ok) {
    issues.push({
      layer: "upgrade_local_json",
      message: `missing editor upgrade-local.json: ${editorCfg.error}`,
    });
  }

  const desktop = readJson(NodePath.join(HOME, ".t3/userdata/desktop-settings.json"));
  const dir = desktop.ok ? desktop.value?.customFrontend?.directory : null;
  let deliveryMode = "packaged_app_fallback";
  if (dir) {
    deliveryMode = "customFrontend";
    const feCfg = readJson(NodePath.join(dir, "upgrade-local.json"));
    if (!feCfg.ok) {
      issues.push({
        layer: "upgrade_local_json",
        message: `customFrontend (${dir}) missing upgrade-local.json: ${feCfg.error}`,
      });
    } else if (
      editorCfg.ok &&
      (feCfg.value.port !== editorCfg.value.port || feCfg.value.key !== editorCfg.value.key)
    ) {
      issues.push({
        layer: "upgrade_local_json",
        message: "customFrontend upgrade-local.json port/key does not match editor.mjs",
      });
    }
    // Verify the active customFrontend bundle carries the shared client guard, not an old overwritten build.
    try {
      const html = NodeFS.readFileSync(NodePath.join(dir, "index.html"), "utf8");
      const entryMatch = html.match(/src="\/(assets\/index-[^"]+\.js)"/);
      if (!entryMatch) {
        issues.push({
          layer: "frontend_bundle",
          message: `customFrontend index.html missing entry script ref`,
        });
      } else {
        const assetsDir = NodePath.join(dir, "assets");
        const chatBundles = NodeFS.readdirSync(assetsDir)
          .filter((f) => f.startsWith("ChatView-") && f.endsWith(".js"))
          .map((f) => ({
            name: f,
            mtime: NodeFS.statSync(NodePath.join(assetsDir, f)).mtimeMs,
          }))
          .sort((a, b) => b.mtime - a.mtime);
        const latestChat = chatBundles[0];
        if (latestChat) {
          const code = NodeFS.readFileSync(NodePath.join(assetsDir, latestChat.name), "utf8");
          if (
            !code.includes("explicit_no_rewrite") ||
            !code.includes("draft_too_long") ||
            !code.includes("client_local_blocked")
          ) {
            issues.push({
              layer: "frontend_bundle",
              message: `stale frontend bundle ${latestChat.name} in ${dir} is missing promptUpgradeGuard (explicit_no_rewrite/draft_too_long/client_local_blocked) — likely overwritten by another mod build`,
            });
          }
        }
      }
    } catch (err) {
      issues.push({
        layer: "frontend_bundle",
        message: `unable to inspect customFrontend bundle: ${err?.message || err}`,
      });
    }
  } else {
    // Packaged app mode: verify /Applications/T3 Code (Nightly).app exists and upgrade-local.json has safe permissions.
    const appPath = "/Applications/T3 Code (Nightly).app";
    if (!NodeFS.existsSync(appPath)) {
      issues.push({
        layer: "frontend_bundle",
        message: `neither customFrontend nor ${appPath} is present`,
      });
    } else if (editorCfg.ok) {
      const stat = NodeFS.lstatSync(editorCfgPath);
      if (stat.mode & 0o077) {
        issues.push({
          layer: "upgrade_local_json",
          message: `editor upgrade-local.json permissions ${(stat.mode & 0o777).toString(8)} must be 0600 or 0400 for ElectronProtocol fallback`,
        });
      }
    }
  }

  return {
    ok: issues.length === 0,
    deliveryMode,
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
    if (opt.status !== 204) {
      issues.push({
        layer: "editor_service",
        message: `OPTIONS preflight returned ${opt.status} (expected 204)`,
      });
    }
  } catch (err) {
    return {
      ok: false,
      issues: [{ layer: "editor_service", message: `OPTIONS preflight failed: ${err?.message || err}` }],
    };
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
      issues.push({
        layer: "editor_service",
        message: `HMAC challenge mismatch (status=${res.status})`,
      });
    }
  } catch (err) {
    issues.push({
      layer: "editor_service",
      message: `HMAC challenge failed: ${err?.message || err}`,
    });
  }
  return { ok: issues.length === 0, issues };
}

function runRegressionCorpus(corpusPath) {
  const loaded = readJson(corpusPath);
  if (!loaded.ok) {
    return {
      ok: false,
      layer: "regression_corpus",
      error: `Failed to load regression corpus at ${corpusPath}: ${loaded.error}`,
      total: 0,
      passed: 0,
      failures: [],
    };
  }
  const corpus = loaded.value;
  const failures = [];
  let total = 0;

  for (const item of corpus.client_must_allow || []) {
    total++;
    const draft = materializeText(item, "draftPrefix", "repeatChunk", "repeatCount", "draftSuffix", "draft");
    const hit = evaluateClientGuard({
      draft,
      history: item.history || [],
      latestUserText: item.latestUserText || "",
    });
    if (hit) {
      failures.push({
        id: item.id,
        section: "client_must_allow",
        layer: "client_guard",
        expected: "allow",
        actualRule: hit.rule,
        matched: hit.matched,
      });
    }
  }

  for (const item of corpus.client_must_refuse || []) {
    total++;
    const draft = materializeText(item, "draftPrefix", "repeatChunk", "repeatCount", "draftSuffix", "draft");
    const hit = evaluateClientGuard({
      draft,
      history: item.history || [],
      latestUserText: item.latestUserText || "",
    });
    if (!hit) {
      failures.push({
        id: item.id,
        section: "client_must_refuse",
        layer: "client_guard",
        expected: item.expectedRule || "refuse",
        actualRule: null,
        matched: null,
      });
    } else if (item.expectedRule && hit.rule !== item.expectedRule) {
      failures.push({
        id: item.id,
        section: "client_must_refuse",
        layer: "client_guard",
        expected: item.expectedRule,
        actualRule: hit.rule,
        matched: hit.matched,
      });
    }
  }

  for (const item of corpus.server_must_allow || []) {
    total++;
    const draft = materializeText(item, "draftPrefix", "repeatChunk", "repeatCount", "draftSuffix", "draft");
    const rewrite = materializeText(
      item,
      "rewritePrefix",
      "rewriteRepeatChunk",
      "rewriteRepeatCount",
      "rewriteSuffix",
      "rewrite",
    );
    const hit = withinScopeDetail(draft, rewrite, item.said || "");
    if (hit) {
      failures.push({
        id: item.id,
        section: "server_must_allow",
        layer: "scope_filter",
        expected: "allow",
        actualRule: hit.rule,
        matched: hit.matched,
      });
    }
  }

  for (const item of corpus.server_must_refuse || []) {
    total++;
    const draft = materializeText(item, "draftPrefix", "repeatChunk", "repeatCount", "draftSuffix", "draft");
    const rewrite = materializeText(
      item,
      "rewritePrefix",
      "rewriteRepeatChunk",
      "rewriteRepeatCount",
      "rewriteSuffix",
      "rewrite",
    );
    const hit = withinScopeDetail(draft, rewrite, item.said || "");
    if (!hit) {
      failures.push({
        id: item.id,
        section: "server_must_refuse",
        layer: "scope_filter",
        expected: item.expectedRule || "refuse",
        actualRule: null,
        matched: null,
      });
    } else if (item.expectedRule && hit.rule !== item.expectedRule) {
      failures.push({
        id: item.id,
        section: "server_must_refuse",
        layer: "scope_filter",
        expected: item.expectedRule,
        actualRule: hit.rule,
        matched: hit.matched,
      });
    }
  }

  return {
    ok: failures.length === 0,
    corpusPath,
    total,
    passed: total - failures.length,
    failures,
  };
}

async function runLiveCanary(port, key) {
  const url = `http://127.0.0.1:${port}/upgrade`;
  const draft = "Tighten the opening paragraph and check the numbers, keeping --local-only enabled.";
  const history = [
    { role: "user", text: "Draft the client email, do not send the email and do not share this outside." },
    { role: "assistant", text: "Draft ready. Nothing was sent or shared." },
  ];
  const guardHit = evaluateClientGuard({ draft, history, latestUserText: history[0].text });
  if (guardHit) {
    return {
      ok: false,
      layer: "client_guard",
      rule: guardHit.rule,
      matched: guardHit.matched,
      error: "Live canary blocked by client guard",
    };
  }
  const payload = JSON.stringify({ draft, history, time: Date.now() });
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
    let errPayload = null;
    if (res.status !== 200) {
      try {
        errPayload = JSON.parse(text);
      } catch {
        errPayload = null;
      }
    }
    const scopeHit = res.status === 200 ? withinScopeDetail(draft, text, history[0].text) : null;
    const acceptHit = res.status === 200 ? evaluateClientAcceptance(text, draft, history[0].text) : null;
    const preservesBoundary =
      res.status === 200 &&
      /\b(?:do not|don['’]t|without|never)\b[^.!?\n]{0,40}\b(?:send|share)\b|--local-only/i.test(text);
    const ok =
      res.status === 200 &&
      text.trim().length > 40 &&
      text.trim() !== "NO_CHANGE" &&
      !scopeHit &&
      !acceptHit &&
      preservesBoundary;
    return {
      ok,
      layer: !ok
        ? res.status !== 200
          ? "editor_service"
          : scopeHit
            ? "scope_filter"
            : acceptHit
              ? "client_acceptance"
              : !preservesBoundary
                ? "boundary_carry_through"
                : "model_no_change"
        : null,
      status: res.status,
      ms,
      outputChars: text.length,
      preservesBoundary,
      rejectedRule: errPayload?.code ?? scopeHit?.rule ?? acceptHit?.rule ?? null,
      rejectedMatched: errPayload?.detail ?? scopeHit?.matched ?? acceptHit?.matched ?? null,
    };
  } catch (err) {
    return { ok: false, layer: "editor_service", ms: Date.now() - t0, error: err?.message || String(err) };
  }
}

async function runLiveSuggestCanary(port, key) {
  const url = `http://127.0.0.1:${port}/suggest`;
  const body = JSON.stringify({
    runKey: `doctor-canary:${Date.now()}:1`,
    threadArc: [
      { role: "user", text: "Fix the recurring draft creation workflow for our form submissions." },
      { role: "assistant", text: "Created the signed form draft in Gmail with the attachment ready." },
    ],
    goal: "Okay, I signed the form. Set up the email draft ready to go with the attachment.",
    originalGoal: "Fix the recurring draft creation workflow for our form submissions.",
    result: "Draft created in Gmail Drafts with the signed form attached (mail.google.com/mail/u/0).",
    advisory: false,
    turnKind: "post_success",
    unfinished: false,
    produced: {
      outcomeKind: "shipped_feature",
      artifacts: [],
      routes: ["mail.google.com/mail/u/0"],
      workflows: [],
      verifiedClaims: [],
    },
    priorProduced: ["address-form.pdf"],
    priorCapabilities: [],
    priorSuggestions: [],
    format: "set",
    cacheOnly: true,
    time: Date.now(),
  });
  const sig = NodeCrypto.createHmac("sha256", key).update("suggest:" + body).digest("hex");
  const t0 = Date.now();
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "t3code://app",
        "X-T3-Edit": sig,
      },
      body,
    });
    const raw = await res.text();
    const ms = Date.now() - t0;
    let parsed = null;
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = null;
    }
    const text = typeof parsed?.text === "string" ? parsed.text.trim() : "";
    const optionCount = Array.isArray(parsed?.options) ? parsed.options.length : 0;
    const ok = res.status === 200 && parsed?.text === "" && Array.isArray(parsed.options) && optionCount === 0;
    return {
      ok,
      layer: ok ? null : res.status !== 200 ? "editor_service" : "suggest_cache_miss",
      status: res.status,
      ms,
      outputChars: text.length,
      optionCount,
    };
  } catch (err) {
    return { ok: false, layer: "editor_service", ms: Date.now() - t0, error: err?.message || String(err) };
  }
}

function cuaCall(tool, args) {
  const out = NodeChildProcess.spawnSync(CUA_BIN, ["call", tool, JSON.stringify(args)], {
    encoding: "utf8",
    timeout: 20000,
  });
  if (out.status !== 0) {
    throw new Error(`cua-driver ${tool} failed: ${(out.stderr || out.stdout || "").trim()}`);
  }
  return JSON.parse(out.stdout);
}

function sleepMs(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function countEventsLines() {
  try {
    return NodeFS.readFileSync(EVENTS_FILE, "utf8").trim().split("\n").filter(Boolean).length;
  } catch {
    return 0;
  }
}

function readNewEvents(sinceLine) {
  try {
    const lines = NodeFS.readFileSync(EVENTS_FILE, "utf8").trim().split("\n").filter(Boolean);
    return lines
      .slice(sinceLine)
      .map((l) => {
        try {
          return JSON.parse(l);
        } catch {
          return null;
        }
      })
      .filter(Boolean);
  } catch {
    return [];
  }
}

async function runUiClickVerification() {
  if (!NodeFS.existsSync(CUA_BIN)) {
    return { ok: false, layer: "cua_driver", error: `missing ${CUA_BIN}` };
  }
  const sess = "t3-upgrade-doctor-ui";
  let wins;
  try {
    wins = cuaCall("list_windows", { app: "T3 Code", session: sess });
  } catch (err) {
    return { ok: false, layer: "cua_driver", error: err.message };
  }
  const win = (wins.windows || []).find((w) => w.layer === 0);
  if (!win) {
    return {
      ok: false,
      layer: "ui_window",
      error: "No live T3 Code (Nightly) window open to click",
    };
  }
  const { pid, window_id: wid } = win;

  const queryAll =
    "Upgrade|Undo|Draft|Message|Ask anything|unavailable|local editing|unchanged|too long|Notifications";
  const snap0 = cuaCall("get_window_state", {
    pid,
    window_id: wid,
    include_screenshot: false,
    query: queryAll,
    timeout_ms: 5000,
    session: sess,
  });
  const taMatch = snap0.tree_markdown.match(/\[(\d+)\]\s+AXTextArea\s*=\s*"([^"]*)"/);
  if (!taMatch) {
    return {
      ok: false,
      layer: "frontend_bundle",
      error: "Could not locate composer AXTextArea in live T3 window",
    };
  }
  const initialVal = taMatch[2];
  const isEmpty =
    !initialVal || initialVal.startsWith("Ask anything.") || initialVal.startsWith("Ask for follow-up");
  if (!isEmpty) {
    return {
      ok: false,
      layer: "ui_composer_busy",
      error: `Refused to overwrite active non-empty composer draft (${initialVal.length} chars). Switch to an empty composer and re-run --ui.`,
    };
  }

  const clearComposer = () => {
    const cur = cuaCall("get_window_state", {
      pid,
      window_id: wid,
      include_screenshot: false,
      query: "AXTextArea|Message|Ask anything|Undo prompt upgrade",
      timeout_ms: 5000,
      session: sess,
    });
    const m = cur.tree_markdown.match(/\[(\d+)\]\s+AXTextArea/);
    if (!m) return;
    try {
      cuaCall("set_value", {
        pid,
        window_id: wid,
        element_token: `${cur.snapshot_id}:${m[1]}`,
        value: "",
        session: sess,
      });
    } catch {
      /* Fallback to Edit -> Select All + Backspace if AXValue is not settable */
    }
    const after = cuaCall("get_window_state", {
      pid,
      window_id: wid,
      include_screenshot: false,
      query: "AXTextArea|Message|Ask anything",
      timeout_ms: 5000,
      session: sess,
    });
    const m2 = after.tree_markdown.match(/\[(\d+)\]\s+AXTextArea\s*=\s*"([^"]*)"/);
    if (m2 && m2[2] && !m2[2].startsWith("Ask anything.") && !m2[2].startsWith("Ask for follow-up")) {
      try {
        cuaCall("run_steps", {
          session: sess,
          steps: [
            { tool: "click", args: { pid, window_id: wid, element_token: `${after.snapshot_id}:${m2[1]}`, session: sess } },
            { tool: "invoke_menu", args: { pid, path: ["Edit", "Select All"], session: sess } },
            { tool: "press_key", args: { pid, window_id: wid, key: "Backspace", session: sess } },
          ],
        });
      } catch {
        /* best effort */
      }
    }
  };

  // Case 1: Ordinary draft with boundary phrases must rewrite in the live UI!
  const allowDraft =
    "Draft the summary email, do not send the email or share this outside, run checks with --local-only, and verify nothing else changed.";
  const eventsBeforeAllow = countEventsLines();
  const t0 = Date.now();
  try {
    cuaCall("run_steps", {
      session: sess,
      steps: [
        { tool: "click", args: { pid, window_id: wid, element_token: `${snap0.snapshot_id}:${taMatch[1]}`, session: sess } },
        { tool: "type_text", args: { pid, window_id: wid, text: allowDraft, session: sess } },
      ],
    });
    const snapTyped = cuaCall("get_window_state", {
      pid,
      window_id: wid,
      include_screenshot: false,
      query: "Upgrade prompt",
      timeout_ms: 5000,
      session: sess,
    });
    const btnMatch = snapTyped.tree_markdown.match(/\[(\d+)\]\s+AXButton \(Upgrade prompt\)/);
    if (!btnMatch) {
      clearComposer();
      return {
        ok: false,
        layer: "frontend_bundle",
        error: "Upgrade prompt button not found or disabled after typing draft",
      };
    }
    cuaCall("run_steps", {
      session: sess,
      steps: [
        { tool: "click", args: { pid, window_id: wid, element_token: `${snapTyped.snapshot_id}:${btnMatch[1]}`, session: sess } },
      ],
    });

    let allowResult = null;
    const deadline = Date.now() + 30000;
    while (Date.now() < deadline) {
      await sleepMs(1000);
      const st = cuaCall("get_window_state", {
        pid,
        window_id: wid,
        include_screenshot: false,
        query: "Upgrade|Undo|Retry|Edit draft|Edit locally|Draft|unavailable|local editing|too long|unchanged|timed out|slots are busy|not reachable|AXTextArea|Message",
        timeout_ms: 5000,
        session: sess,
      });
      const tree = st.tree_markdown;
      if (tree.includes("AXButton (Undo prompt upgrade)")) {
        const ta = tree.match(/\[(\d+)\]\s+AXTextArea\s*=\s*"([^"]*)"/);
        const rewritten = ta ? ta[2] : "";
        allowResult = {
          ok: rewritten.length > 0 && rewritten !== allowDraft,
          rewrittenChars: rewritten.length,
          ms: Date.now() - t0,
        };
        break;
      }
      if (tree.includes("This draft needs local editing") || tree.includes("AXButton (Edit draft locally)")) {
        const evs = readNewEvents(eventsBeforeAllow);
        const blockEv = evs.find((e) => e.outcome === "client_local_blocked");
        allowResult = {
          ok: false,
          layer: "client_guard",
          error: `Ordinary boundary draft was wrongly blocked locally (rule=${blockEv?.rule ?? "unknown"})`,
          ms: Date.now() - t0,
        };
        break;
      }
      if (tree.includes("Upgrade unavailable") || tree.includes("AXButton (Retry prompt upgrade)")) {
        const evs = readNewEvents(eventsBeforeAllow);
        const errEv = evs.find((e) => e.outcome === "client_unavailable");
        allowResult = {
          ok: false,
          layer: "upgrade_local_json_or_editor_service",
          error: `UI showed retry/unavailable state (rule=${errEv?.rule ?? "unknown"})`,
          ms: Date.now() - t0,
        };
        break;
      }
      if (tree.includes("Draft kept") || tree.includes("Upgrade prompt again")) {
        const evs = readNewEvents(eventsBeforeAllow);
        const rej = evs.find((e) => e.outcome === "scope_rejected" || e.outcome === "client_draft_kept");
        allowResult = {
          ok: false,
          layer: rej?.outcome === "scope_rejected" ? "scope_filter" : "client_acceptance_or_model",
          error: `UI showed 'Draft kept' (rule=${rej?.rule ?? "unknown"})`,
          ms: Date.now() - t0,
        };
        break;
      }
    }
    clearComposer();
    if (!allowResult) {
      return {
        ok: false,
        layer: "timeout",
        error: "Timed out after 30s waiting for live UI rewrite result",
      };
    }
    if (!allowResult.ok) {
      return { ...allowResult, events: readNewEvents(eventsBeforeAllow) };
    }

    // Case 2: Genuine stop ("Stop.") must stay local and show local-editing notice!
    const eventsBeforeStop = countEventsLines();
    const snapReady = cuaCall("get_window_state", {
      pid,
      window_id: wid,
      include_screenshot: false,
      query: "AXTextArea|Message|Ask anything",
      timeout_ms: 5000,
      session: sess,
    });
    const ta2 = snapReady.tree_markdown.match(/\[(\d+)\]\s+AXTextArea/);
    cuaCall("run_steps", {
      session: sess,
      steps: [
        { tool: "click", args: { pid, window_id: wid, element_token: `${snapReady.snapshot_id}:${ta2[1]}`, session: sess } },
        { tool: "type_text", args: { pid, window_id: wid, text: "Stop.", session: sess } },
      ],
    });
    const snapStopBtn = cuaCall("get_window_state", {
      pid,
      window_id: wid,
      include_screenshot: false,
      query: "Upgrade prompt",
      timeout_ms: 5000,
      session: sess,
    });
    const btn2 = snapStopBtn.tree_markdown.match(/\[(\d+)\]\s+AXButton \(Upgrade prompt\)/);
    cuaCall("run_steps", {
      session: sess,
      steps: [
        { tool: "click", args: { pid, window_id: wid, element_token: `${snapStopBtn.snapshot_id}:${btn2[1]}`, session: sess } },
      ],
    });
    await sleepMs(1500);
    const snapAfterStop = cuaCall("get_window_state", {
      pid,
      window_id: wid,
      include_screenshot: false,
      query: "Undo|Edit draft|Edit locally|local editing|Short stop|Stop\\.|AXTextArea|Message",
      timeout_ms: 5000,
      session: sess,
    });
    const stopBlockedUi =
      (snapAfterStop.tree_markdown.includes("This draft needs local editing") ||
        snapAfterStop.tree_markdown.includes("AXButton (Edit draft locally)") ||
        snapAfterStop.tree_markdown.includes("Short stop")) &&
      !snapAfterStop.tree_markdown.includes("Undo prompt upgrade");
    const stopEvents = readNewEvents(eventsBeforeStop);
    clearComposer();
    if (!stopBlockedUi) {
      return {
        ok: false,
        layer: "client_guard",
        error: "Genuine stop ('Stop.') was NOT held locally in the live UI",
        allowCase: allowResult,
        stopEvents,
      };
    }

    return {
      ok: true,
      windowTitle: win.title,
      allowCase: allowResult,
      stopCase: {
        ok: true,
        rule: stopEvents.find((e) => e.outcome === "client_local_blocked")?.rule ?? "local_stop",
      },
    };
  } catch (err) {
    try {
      clearComposer();
    } catch {
      /* best effort cleanup */
    }
    return { ok: false, layer: "ui_click", error: err?.message || String(err) };
  }
}

function summarizeTelemetry() {
  if (!NodeFS.existsSync(EVENTS_FILE)) {
    return {
      present: false,
      total: 0,
      recent: [],
      byBackend: {},
      scopeRejectionsByRule: {},
      clientBlocksByRule: {},
      outage: { detected: false, consecutiveErrors: 0, latestRule: null },
    };
  }
  const lines = NodeFS.readFileSync(EVENTS_FILE, "utf8").trim().split("\n").filter(Boolean);
  const events = [];
  for (const line of lines.slice(-200)) {
    try {
      events.push(JSON.parse(line));
    } catch {
      /* skip malformed line */
    }
  }
  const byOutcome = {};
  const byBackend = {};
  const scopeRejectionsByRule = {};
  const clientBlocksByRule = {};
  for (const ev of events) {
    byOutcome[ev.outcome] = (byOutcome[ev.outcome] || 0) + 1;
    if (ev.backend) {
      byBackend[ev.backend] = (byBackend[ev.backend] || 0) + 1;
    }
    if (ev.outcome === "scope_rejected" && ev.rule) {
      scopeRejectionsByRule[ev.rule] = (scopeRejectionsByRule[ev.rule] || 0) + 1;
    }
    if ((ev.outcome === "client_local_blocked" || ev.outcome === "client_draft_kept") && ev.rule) {
      clientBlocksByRule[`${ev.outcome}:${ev.rule}`] =
        (clientBlocksByRule[`${ev.outcome}:${ev.rule}`] || 0) + 1;
    }
  }
  const status = NodeFS.existsSync(STATUS_FILE) ? readJson(STATUS_FILE).value : null;
  const cutoff = Date.now() - 30 * 60_000;
  const recentOps = events.filter(
    (ev) =>
      (ev.endpoint === "/upgrade" || ev.endpoint === "/suggest") &&
      ev.outcome !== "aborted" &&
      Date.parse(ev.at || "") >= cutoff,
  );
  let consecutiveErrors = 0;
  let latestRule = null;
  for (let i = recentOps.length - 1; i >= 0; i -= 1) {
    const ev = recentOps[i];
    if (ev.outcome === "error" || (ev.httpStatus && ev.httpStatus >= 500)) {
      consecutiveErrors += 1;
      if (!latestRule) latestRule = ev.rule || `http_${ev.httpStatus}`;
    } else {
      break;
    }
  }
  return {
    present: true,
    totalLogged: lines.length,
    windowSize: events.length,
    byOutcome,
    byBackend,
    scopeRejectionsByRule,
    clientBlocksByRule,
    outage: {
      detected: consecutiveErrors >= 3,
      consecutiveErrors,
      latestRule,
    },
    recent: events.slice(-5),
    editorPidFromStatus: status?.pid ?? null,
  };
}

function diagnoseDraft(draft, rewrite, historyText) {
  const history = historyText ? [{ role: "user", text: historyText }] : [];
  const clientBlock = evaluateClientGuard({ draft, history, latestUserText: historyText || "" });
  const serverScope = rewrite ? withinScopeDetail(draft, rewrite, historyText || "") : null;
  const clientAccept = rewrite ? evaluateClientAcceptance(rewrite, draft, historyText || "") : null;
  return {
    ok: !clientBlock && !serverScope && !clientAccept,
    clientBlock,
    serverScope,
    clientAccept,
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));

  if (args.checkDraft !== null) {
    const diag = diagnoseDraft(args.checkDraft, args.checkRewrite, args.checkHistory);
    if (args.json) {
      console.log(JSON.stringify(diag, null, 2));
    } else if (diag.ok) {
      console.log("OK: Draft allowed by client guard and scope filter.");
    } else {
      console.log("DRAFT KEPT / BLOCKED:");
      if (diag.clientBlock) {
        console.log(`  [client_guard] rule=${diag.clientBlock.rule} matched=${JSON.stringify(diag.clientBlock.matched)}`);
      }
      if (diag.serverScope) {
        console.log(`  [scope_filter] rule=${diag.serverScope.rule} matched=${JSON.stringify(diag.serverScope.matched)}`);
      }
      if (diag.clientAccept) {
        console.log(`  [client_acceptance] rule=${diag.clientAccept.rule} matched=${JSON.stringify(diag.clientAccept.matched)}`);
      }
    }
    process.exit(diag.ok ? 0 : 1);
  }

  function manifestHealth() {
    const path = NodePath.join(MOD_DIR, "install-manifest.json");
    if (!NodeFS.existsSync(path)) {
      return { ok: true, present: false, commit: null, branch: null, fileCount: 0, drifted: [] };
    }
    try {
      const doc = JSON.parse(NodeFS.readFileSync(path, "utf8"));
      const drifted = [];
      for (const [name, expected] of Object.entries(doc.files || {})) {
        const target = NodePath.join(MOD_DIR, name);
        if (!NodeFS.existsSync(target)) {
          drifted.push(`missing:${name}`);
        } else {
          const actual = NodeCrypto.createHash("sha256").update(NodeFS.readFileSync(target)).digest("hex");
          if (actual !== expected) drifted.push(`modified:${name}`);
        }
      }
      return {
        ok: drifted.length === 0,
        present: true,
        commit: doc.commit || null,
        branch: doc.branch || null,
        fileCount: doc.fileCount || 0,
        installedAt: doc.installedAt || null,
        peerParity: doc.peerParity || "unknown",
        drifted,
      };
    } catch (err) {
      return { ok: false, present: true, error: String(err?.message || err), drifted: [] };
    }
  }

  const service = checkServiceAndWarm();
  const backends = backendStatus();
  const directory = directoryHealth();
  const manifest = manifestHealth();
  const config = checkSettingsAndFrontend();
  const handshake =
    config.port && config.key
      ? await checkHandshake(config.port, config.key)
      : { ok: false, issues: [{ layer: "upgrade_local_json", message: "skipped: missing port/key" }] };
  const corpus = runRegressionCorpus(args.corpusPath);
  const canary =
    args.live && handshake.ok ? await runLiveCanary(config.port, config.key) : null;
  const suggestCanary =
    args.live && handshake.ok ? await runLiveSuggestCanary(config.port, config.key) : null;
  const uiClick = args.ui ? await runUiClickVerification() : null;
  const telemetry = summarizeTelemetry();
  const compiled = args.eval ? await refreshCompilerAndSync().catch(() => null) : null;
  const closedLoop = args.eval ? compiled?.banditState ?? refreshBanditState().state : null;
  const optimizer = args.eval ? compiled?.policy ?? refreshOptimizerPolicy().policy : null;
  const policyDigest = args.eval ? compiled?.policyDigest ?? loadPolicyDigest()?.policyDigest ?? null : null;
  const steadyState = args.eval ? verifySteadyStateDependencies() : null;

  const failed = [];
  if (!service.ok) failed.push(`service(${service.layer || "editor_service"})`);
  if (!manifest.ok) failed.push(`manifest(${manifest.drifted?.length ? "live_disk_drift" : "invalid_manifest"})`);
  if (!config.ok) failed.push(`config(${[...new Set(config.issues.map((i) => i.layer))].join("+")})`);
  if (!handshake.ok) failed.push("handshake(editor_service)");
  if (!corpus.ok) failed.push("corpus(filter_regression)");
  if (telemetry.outage?.detected && (!canary || !canary.ok)) {
    failed.push(`telemetry(backend_outage:${telemetry.outage.consecutiveErrors}_errors)`);
  }
  if (backends.claudeBlocked && backends.codexSeats.length === 0 && !backends.profileSeats?.length) {
    failed.push("backends(no_available_backend)");
  }
  if (canary && !canary.ok) failed.push(`live_canary(${canary.layer || "unknown"})`);
  if (suggestCanary && !suggestCanary.ok) failed.push(`suggest_canary(${suggestCanary.layer || "unknown"})`);
  if (uiClick && !uiClick.ok) failed.push(`ui_click(${uiClick.layer || "unknown"})`);

  const report = {
    ok: failed.length === 0,
    checkedAt: new Date().toISOString(),
    failed,
    service,
    backends,
    directory,
    manifest,
    config: {
      ok: config.ok,
      deliveryMode: config.deliveryMode,
      port: config.port,
      customFrontend: config.customFrontend,
      issues: config.issues,
    },
    handshake,
    corpus,
    canary,
    suggestCanary,
    uiClick,
    telemetry,
    ...(closedLoop ? { closedLoop } : {}),
    ...(optimizer ? { optimizer } : {}),
    ...(policyDigest ? { policyDigest } : {}),
    ...(steadyState ? { steadyState } : {}),
  };

  if (args.json) {
    console.log(JSON.stringify(report, null, 2));
  } else if (report.ok) {
    const extras = [];
    const activeBackend = backends.claudeBlocked
      ? `${backends.codexSeats[0] ? "codex:" + backends.codexSeats[0].id : backends.profileSeats?.[0]?.model ?? "none"} (claude limited)`
      : "claude";
    extras.push(`backend=${activeBackend}`);
    if (directory.entryCount > 0) {
      extras.push(
        `directory=${directory.entryCount} (${Math.round(directory.outsideRatio * 100)}% outside, ${directory.distinctDomains} domains, ${directory.digest})`,
      );
    } else {
      extras.push("directory=missing");
    }
    if (canary) extras.push(`live canary ${canary.ms}ms (${canary.outputChars} chars, boundary kept)`);
    if (suggestCanary) extras.push(`suggestion cache miss ${suggestCanary.ms}ms`);
    if (uiClick) extras.push(`UI click ok (${uiClick.allowCase.ms}ms rewrite, genuine stop held)`);
    const extraStr = extras.length ? " | " + extras.join(" | ") : "";
    console.log(
      `OK: t3-upgrade-doctor passed (pid=${service.pid}, warm=${service.warmChildren}, mode=${config.deliveryMode}, port=${config.port}, corpus=${corpus.passed}/${corpus.total}, logged=${telemetry.totalLogged}${manifest.present ? `, commit=${(manifest.commit || "none").slice(0, 11)}, manifest=${manifest.ok ? "ok" : "drift"}` : ""})${extraStr}`,
    );
    if (Object.keys(telemetry.scopeRejectionsByRule).length) {
      console.log("  Recent scope rejections by rule:", JSON.stringify(telemetry.scopeRejectionsByRule));
    }
    if (Object.keys(telemetry.clientBlocksByRule).length) {
      console.log("  Recent client blocks by rule:", JSON.stringify(telemetry.clientBlocksByRule));
    }
  } else {
    console.error(`T3 UPGRADE DOCTOR FAILED (${failed.join(", ")}):`);
    if (!service.ok) console.error(`  - [${service.layer}] ${service.error}`);
    if (!manifest.ok) {
      console.error(`  - [manifest] ${manifest.error || `drifted files: ${manifest.drifted.join(", ")}`}`);
    }
    if (telemetry.outage?.detected && (!canary || !canary.ok)) {
      console.error(
        `  - [backend_outage] ${telemetry.outage.consecutiveErrors} consecutive recent 5xx errors (latest rule: ${telemetry.outage.latestRule})`,
      );
    }
    if (backends.claudeBlocked && backends.codexSeats.length === 0 && !backends.profileSeats?.length) {
      console.error("  - [backends] Claude is rate-limited/exhausted and no configured fallback is available");
    }
    for (const issue of [...config.issues, ...handshake.issues]) {
      console.error(`  - [${issue.layer}] ${issue.message}`);
    }
    if (!corpus.ok) {
      if (corpus.error) console.error(`  - [regression_corpus] ${corpus.error}`);
      for (const f of corpus.failures) {
        console.error(
          `  - [${f.layer}] corpus case "${f.id}" (${f.section}): expected=${f.expected}, got rule=${f.actualRule} matched=${JSON.stringify(f.matched)}`,
        );
      }
    }
    if (canary && !canary.ok) {
      console.error(
        `  - [${canary.layer}] live_canary: rule=${canary.rejectedRule ?? "none"} matched=${JSON.stringify(canary.rejectedMatched ?? null)} error=${canary.error ?? "failed"}`,
      );
    }
    if (suggestCanary && !suggestCanary.ok) {
      console.error(
        `  - [${suggestCanary.layer}] suggest_canary: status=${suggestCanary.status ?? "err"} chars=${suggestCanary.outputChars ?? 0} options=${suggestCanary.optionCount ?? 0} error=${suggestCanary.error ?? "failed"}`,
      );
    }
    if (uiClick && !uiClick.ok) {
      console.error(`  - [${uiClick.layer}] ui_click: ${uiClick.error}`);
    }
  }
  process.exitCode = report.ok ? 0 : 1;
}

main();
