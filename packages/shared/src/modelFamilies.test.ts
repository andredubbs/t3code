import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  checkFrontierReason,
  isAboveModelFamily,
  modelFamilyOf,
  setModelFamilyTokens,
} from "./modelFamilies.ts";

describe("modelFamilies", () => {
  afterEach(() => setModelFamilyTokens(null));

  it("classifies by pattern when no projection is installed, erring toward frontier", () => {
    expect(modelFamilyOf("claude-opus-5-5")).toBe("frontier");
    expect(modelFamilyOf("gpt-6.3-astra")).toBe("frontier");
    expect(modelFamilyOf("gemini-4-neon")).toBe("frontier");
    expect(modelFamilyOf("claude-sonnet-5-5")).toBe("workhorse");
    expect(modelFamilyOf("gemini-helium")).toBe("workhorse");
    expect(modelFamilyOf("gpt-6.2-sol")).toBe("workhorse");
    expect(modelFamilyOf("claude-haiku-5-5")).toBe("low-cost");
    expect(modelFamilyOf("opencode-go/deepseek-v4.1-flash")).toBe("low-cost");
  });

  it("uses the installed projection table, including suffixed aliases", () => {
    setModelFamilyTokens(
      new Map([
        ["claude-opus-5-5", "frontier"],
        ["opus", "frontier"],
        ["gemini-helium", "workhorse"],
        ["helium", "workhorse"],
        ["muse-ember", "low-cost"],
      ]),
    );
    expect(modelFamilyOf("gemini-helium-high")).toBe("workhorse");
    expect(modelFamilyOf("muse/muse-ember-1.1")).toBe("low-cost");
    expect(modelFamilyOf("claude-opus-latest")).toBe("frontier");
  });

  it("ceilings and frontier reasons", () => {
    expect(isAboveModelFamily("claude-opus-5-5", "workhorse")).toBe(true);
    expect(isAboveModelFamily("claude-sonnet-5-5", "workhorse")).toBe(false);
    expect(isAboveModelFamily("claude-sonnet-5-5", "low-cost")).toBe(true);
    expect(checkFrontierReason("workhorse", undefined).ok).toBe(true);
    expect(checkFrontierReason("frontier", "x").ok).toBe(false);
    expect(checkFrontierReason("frontier", "cross-repo architecture decision").ok).toBe(true);
  });
});
