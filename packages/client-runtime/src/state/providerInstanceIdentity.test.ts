import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { describe, expect, it } from "vite-plus/test";

import {
  formatProviderInstanceLabel,
  isProviderInstanceLabelBlockingIssue,
  providerInstanceLabelIssues,
} from "./providerInstanceIdentity.ts";

const codex = ProviderDriverKind.make("codex");
const claude = ProviderDriverKind.make("claudeAgent");
const antigravity = ProviderDriverKind.make("antigravity");
const acpRegistry = ProviderDriverKind.make("acpRegistry");

const codes = (input: Parameters<typeof providerInstanceLabelIssues>[0]) =>
  providerInstanceLabelIssues(input).map((issue) => issue.code);

describe("providerInstanceLabelIssues", () => {
  it("rejects a plan or harness word standing in for the account", () => {
    expect(
      codes({
        label: "Codex — Freed (Lab)",
        driver: codex,
        siblingLabels: ["Codex — gmail", "Codex — cornell"],
      }),
    ).toEqual(["plan-or-harness-as-identity", "missing-account"]);
  });

  it("accepts an account with the harness qualifier moved into parentheses", () => {
    expect(
      codes({
        label: "Codex — gmail (Freed lab)",
        driver: codex,
        siblingLabels: ["Codex — cornell", "Codex — iCloud"],
      }),
    ).toEqual([]);
  });

  it("needs an account when another instance shares the driver", () => {
    expect(codes({ label: "Codex", driver: codex, siblingLabels: ["Codex — gmail"] })).toEqual([
      "missing-account",
    ]);
    expect(
      codes({ label: "Codex — Work", driver: codex, siblingLabels: ["Codex — gmail"] }),
    ).toEqual([]);
  });

  it("keeps a model out of the provider label", () => {
    expect(codes({ label: "Codex — gpt-5.4", driver: codex })).toEqual(["model-in-label"]);
    expect(codes({ label: "Claude — Sonnet", driver: claude })).toEqual(["model-in-label"]);
    expect(codes({ label: "Claude — iCloud (Sonnet)", driver: claude })).toEqual([
      "model-in-label",
    ]);
  });

  it("names the provider before anything else", () => {
    expect(codes({ label: "Gmail", driver: codex })).toEqual(["provider-mismatch"]);
    // Gemini is a model family; the provider is Antigravity.
    expect(codes({ label: "Gemini Gmail", driver: antigravity })).toEqual(["provider-mismatch"]);
    expect(codes({ label: "(Freed lab)", driver: codex })).toEqual(["provider-mismatch"]);
  });

  it("treats a harness word as a qualifier, not an account", () => {
    expect(codes({ label: "Claude — lab", driver: claude })).toEqual([
      "plan-or-harness-as-identity",
    ]);
  });

  it("rejects another provider's product name and a different provider", () => {
    expect(codes({ label: "ChatGPT — Personal", driver: codex })).toEqual(["provider-alias"]);
    expect(codes({ label: "Claude — Personal", driver: codex })).toEqual(["provider-mismatch"]);
  });

  it("rejects two instances presenting the same identity", () => {
    expect(
      codes({ label: "Codex — gmail", driver: codex, siblingLabels: ["Codex - Gmail"] }),
    ).toEqual(["duplicate-label"]);
  });

  it("does not call two unlabeled instances duplicates", () => {
    const issues = providerInstanceLabelIssues({
      label: "Codex",
      driver: codex,
      siblingLabels: ["Codex"],
    });
    expect(issues.map((issue) => issue.code)).toEqual(["missing-account"]);
    expect(issues.every((issue) => !isProviderInstanceLabelBlockingIssue(issue))).toBe(true);
  });

  it("leaves ACP harness names alone", () => {
    expect(
      codes({
        label: "Astra team — OMP on Pro",
        driver: acpRegistry,
        siblingLabels: ["OMP harness"],
      }),
    ).toEqual([]);
  });

  it("still flags duplicate ACP harness names", () => {
    expect(
      codes({ label: "OMP harness", driver: acpRegistry, siblingLabels: ["OMP Harness"] }),
    ).toEqual(["duplicate-label"]);
  });
});

describe("formatProviderInstanceLabel", () => {
  it("writes provider, account and optional qualifier in that order", () => {
    expect(formatProviderInstanceLabel({ driver: codex, account: " gmail " })).toBe(
      "Codex — gmail",
    );
    expect(
      formatProviderInstanceLabel({ driver: claude, account: "iCloud", qualifier: "lab" }),
    ).toBe("Claude — iCloud (lab)");
  });

  it("falls back to the provider name without an account", () => {
    expect(formatProviderInstanceLabel({ driver: codex, account: "  " })).toBe("Codex");
  });
});
