import assert from "node:assert/strict";
import test from "node:test";
import { base, createRewriteSession, methods } from "./generate.mjs";

test("a retry explores a different mechanism without remembering any draft in the instruction", () => {
  const start = createRewriteSession();
  const input = { draft: "unpublished title", history: [{ role: "user", text: "private words" }] };
  const first = start(input, 0);
  assert.equal(first.instruction, methods.rewrite);
  assert.equal(start(input, 1).instruction, first.instruction);
  first.complete();
  const second = start(structuredClone(input), 2);
  assert.notEqual(second.instruction, first.instruction);
  assert.doesNotMatch(second.instruction, /unpublished title|private words/);
  second.complete();
  assert.equal(
    new Set([first.instruction, second.instruction, start(input, 3).instruction]).size,
    3,
  );
  assert.equal(start({ ...input, history: [] }, 4).instruction, first.instruction);
  assert.equal(start(input, 600_002).instruction, first.instruction);
});

test("recent retries are bounded and die with the editor", () => {
  const start = createRewriteSession();
  const input = { draft: "original", history: [] };
  start(input).complete();
  assert.equal(createRewriteSession()(input).instruction, methods.rewrite);
  for (let i = 0; i < 32; i++) start({ draft: String(i), history: [] }).complete();
  assert.equal(start(input).instruction, methods.rewrite);
});

test("open work can pursue multiple causes while exact edits remain bounded", () => {
  assert.doesNotMatch(
    base + methods.rewrite,
    /50–115|Include one useful|faithful to the stated premise/,
  );
  assert.match(methods.rewrite, /exact edit/);
  assert.match(methods.rewrite, /competing assignments/);
  assert.match(methods.rewrite, /independently limit/);
});
