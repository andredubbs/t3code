import { assert, describe, it } from "@effect/vitest";
import { recoveryContext, recoveryPacing } from "./RecoveryPacing.ts";

describe("quota recovery", () => {
  it("paces the entire seat across models without blocking other seats or losing the next tick", () => {
    const begin = recoveryPacing();
    const pass = begin(0);
    assert.equal(
      pass.check("a", "m", () => false),
      "admit",
    );
    assert.equal(
      pass.check("a", "other", () => false),
      "paced",
    );
    assert.equal(
      pass.check("b", "m", () => false),
      "admit",
    );
    assert.equal(
      begin(5000).check("a", "other", () => false),
      "admit",
    );
    assert.equal(pass.wakeAt, Infinity);
  });
  it("coalesces a denial, wakes without an external event and rechecks capacity", () => {
    const begin = recoveryPacing();
    const pass = begin(7);
    assert.equal(
      pass.check("a", "m", () => true),
      "blocked",
    );
    assert.equal(
      pass.check("a", "m", () => false),
      "cooldown",
    );
    assert.equal(
      begin(5000).check("a", "m", () => false),
      "cooldown",
    );
    assert.equal(pass.wakeAt, 60007);
    assert.equal(
      begin(60007).check("a", "m", () => false),
      "admit",
    );
    assert.equal(pass.wakeAt, Infinity);
  });
  it("only instructs quota continuations to reconcile earlier effects", () => {
    assert.equal(recoveryContext(false, false), "");
    for (const text of [recoveryContext(true, false), recoveryContext(false, true)]) {
      assert.include(text, "actual destination");
      assert.include(text, "holds and stops");
    }
  });
});
