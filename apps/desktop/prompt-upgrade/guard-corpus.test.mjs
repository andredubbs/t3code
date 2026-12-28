import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";
import { fileURLToPath } from "node:url";
import {
  evaluateClientAcceptance,
  evaluateClientGuard,
  matchCredential,
} from "./client-guard.mjs";
import { withinScopeDetail } from "./scope.mjs";

const HERE = NodePath.dirname(fileURLToPath(import.meta.url));
const corpus = JSON.parse(
  NodeFS.readFileSync(NodePath.join(HERE, "regression-corpus.json"), "utf8"),
);

function materialize(item, prefixKey, chunkKey, countKey, suffixKey, directKey) {
  if (typeof item[directKey] === "string") return item[directKey];
  return (item[prefixKey] || "") + (item[chunkKey] || "").repeat(Number(item[countKey] || 0)) + (item[suffixKey] || "");
}

NodeTest.test("regression corpus: all client_must_allow cases pass without local blocking", () => {
  for (const item of corpus.client_must_allow) {
    const draft = materialize(item, "draftPrefix", "repeatChunk", "repeatCount", "draftSuffix", "draft");
    const hit = evaluateClientGuard({
      draft,
      history: item.history || [],
      latestUserText: item.latestUserText || "",
    });
    NodeAssert.equal(
      hit,
      null,
      `Expected client_must_allow "${item.id}" to pass, got rule=${hit?.rule} matched=${JSON.stringify(hit?.matched)}`,
    );
  }
});

NodeTest.test("regression corpus: all client_must_refuse cases fail with expected rule and matched text", () => {
  for (const item of corpus.client_must_refuse) {
    const draft = materialize(item, "draftPrefix", "repeatChunk", "repeatCount", "draftSuffix", "draft");
    const hit = evaluateClientGuard({
      draft,
      history: item.history || [],
      latestUserText: item.latestUserText || "",
    });
    NodeAssert.ok(hit, `Expected client_must_refuse "${item.id}" to be blocked`);
    NodeAssert.equal(hit.rule, item.expectedRule, `Case "${item.id}" rule mismatch`);
    NodeAssert.ok(typeof hit.matched === "string" && hit.matched.length > 0);
  }
});

NodeTest.test("regression corpus: all server_must_allow cases pass withinScopeDetail", () => {
  for (const item of corpus.server_must_allow) {
    const draft = materialize(item, "draftPrefix", "repeatChunk", "repeatCount", "draftSuffix", "draft");
    const rewrite = materialize(
      item,
      "rewritePrefix",
      "rewriteRepeatChunk",
      "rewriteRepeatCount",
      "rewriteSuffix",
      "rewrite",
    );
    const hit = withinScopeDetail(draft, rewrite, item.said || "");
    NodeAssert.equal(
      hit,
      null,
      `Expected server_must_allow "${item.id}" to pass, got rule=${hit?.rule} matched=${JSON.stringify(hit?.matched)}`,
    );
  }
});

NodeTest.test("regression corpus: all server_must_refuse cases return exact rule and matched text", () => {
  for (const item of corpus.server_must_refuse) {
    const draft = materialize(item, "draftPrefix", "repeatChunk", "repeatCount", "draftSuffix", "draft");
    const rewrite = materialize(
      item,
      "rewritePrefix",
      "rewriteRepeatChunk",
      "rewriteRepeatCount",
      "rewriteSuffix",
      "rewrite",
    );
    const hit = withinScopeDetail(draft, rewrite, item.said || "");
    NodeAssert.ok(hit, `Expected server_must_refuse "${item.id}" to be rejected`);
    NodeAssert.equal(hit.rule, item.expectedRule, `Case "${item.id}" rule mismatch`);
    NodeAssert.ok(typeof hit.matched === "string" && hit.matched.length > 0);
  }
});

NodeTest.test("credential detector catches real secret patterns without flagging English prose", () => {
  const pem = "-----BEGIN " + "RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA";
  const bearer = "Authorization: Bearer " + "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTYifQ.sig";
  const prefix = ["s", "k", "-", "proj-", "AbCdEf1234567890GhIjKl"].join("");
  NodeAssert.equal(matchCredential(pem)?.rule, "credential");
  NodeAssert.equal(matchCredential(bearer)?.rule, "credential");
  NodeAssert.equal(matchCredential(`Use ${prefix} to test`)?.rule, "credential");
  NodeAssert.equal(matchCredential("Rotate the plaintext bearer token out of config"), null);
  NodeAssert.equal(matchCredential("Needs your password: on the Pro, run ssh to verify"), null);
  NodeAssert.equal(matchCredential("Set api_key=<your-key> in the docs"), null);
});

NodeTest.test("client acceptance returns exact rule and matched text for Draft kept diagnostics", () => {
  const perm = evaluateClientAcceptance("I authorize deploying the change.", "Fix the parser.");
  NodeAssert.equal(perm?.rule, "permission");
  NodeAssert.match(perm?.matched || "", /authorize/i);

  const unchanged = evaluateClientAcceptance("Fix the parser.", "Fix the parser.");
  NodeAssert.equal(unchanged?.rule, "unchanged");

  const ok = evaluateClientAcceptance(
    "Fix the parser bug and verify the regression corpus passes without pushing.",
    "Fix the parser.",
  );
  NodeAssert.equal(ok, null);
});
