/**
 * What a failure rules out follows its cause. In failures on both Macs, Dec 10 to 24, quota clustered
 * by account and rejected keys by the harness presets sharing them; none was upstream-wide.
 */
import type { ServerProvider } from "@t3tools/contracts/server";

export type FailureScope = "quota" | "credential" | "upstream" | "route";

export interface FailedRoute {
  readonly instanceId: string;
  readonly model: string;
  readonly scope: FailureScope;
}

type Harness = Pick<ServerProvider, "driver" | "instanceId">;

const CREDENTIAL =
  /api[ _-]?key|\b401\b|authentication|unauthenticated|unauthori[sz]ed|sign(?:ed)?[ -]?(?:in|out)\b|log(?:ged)? ?in\b|\/login|oauth/i;
/** Named overload and gateway errors. A dropped connection says nothing about who dropped it. */
const UPSTREAM =
  /\boverloaded(?:_error)?\b|\b(?:502|503|529)\b|bad gateway|service unavailable|upstream (?:error|unavailable|failure)|model is (?:currently )?(?:at capacity|unavailable|down)/i;
const POOL_REFUSAL = /no eligible capacity|provider pool/i;

export function failureScope(
  failure: { readonly class: string; readonly message: string } | null | undefined,
): FailureScope {
  if (failure == null) return "route";
  if (failure.class === "usage_limit" || POOL_REFUSAL.test(failure.message)) return "quota";
  if (CREDENTIAL.test(failure.message)) return "credential";
  if (UPSTREAM.test(failure.message)) return "upstream";
  return "route";
}

/** The model family a slug runs on, whichever harness or reseller carries it. */
export function upstreamFamily(model: string): string {
  const name = model.toLowerCase().split("/").at(-1) ?? model;
  return /^[a-z]+/.exec(name)?.[0] ?? name;
}

function harnessRoot({ driver, instanceId }: Harness): string {
  return /^omp(?:$|-)/.test(instanceId) ? "omp" : `${driver}:${instanceId}`;
}

/** The key or sign-in a route uses. Presets of one harness share a key per upstream prefix. */
export function credentialKey(harness: Harness, model: string): string {
  const root = harnessRoot(harness);
  return model.includes("/") ? `${root}:${model.slice(0, model.indexOf("/")).toLowerCase()}` : root;
}

/** The allowance a route draws on. Antigravity meters Gemini apart from Claude and GPT. */
export function quotaKey(harness: Harness, model: string): string {
  const key = credentialKey(harness, model);
  if (harness.driver !== "antigravity") return key;
  return `${key}:${/^gemini-/i.test(model) ? "gemini" : "3p"}`;
}

/** True when `candidate` would fail for a reason this turn has already met. */
export function sharesFailure(
  failed: FailedRoute,
  failedHarness: Harness | undefined,
  candidate: Harness,
  model: string,
): boolean {
  if (failed.scope === "upstream" && upstreamFamily(failed.model) === upstreamFamily(model)) {
    return true;
  }
  const from = failedHarness ?? { ...candidate, instanceId: failed.instanceId as never };
  if (failed.scope === "quota") return quotaKey(from, failed.model) === quotaKey(candidate, model);
  if (failed.scope === "credential") {
    return credentialKey(from, failed.model) === credentialKey(candidate, model);
  }
  return failed.instanceId === candidate.instanceId;
}
