/**
 * Model families (tiers) for routing: low-cost < workhorse < frontier.
 *
 * The estate's single source is agent-env-audit `config/model-families.json`. The server
 * installs its resolved token table (from `~/.local/state/model-families/projection.json`)
 * with `setModelFamilyTokens`; this module only falls back to name patterns when no table is
 * installed, and errs toward "frontier" so an unknown premium model is never treated as cheap.
 *
 * Andrew, 2026-12-19: "Opus should be the exception… routing to Opus needs a short written
 * reason that gets logged." Fallbacks and delegated children must stay at or below a tier.
 */

export type ModelFamily = "low-cost" | "workhorse" | "frontier";

export const MODEL_FAMILIES: readonly ModelFamily[] = ["low-cost", "workhorse", "frontier"];
export const MIN_FRONTIER_REASON_LENGTH = 12;

const FRONTIER_PATTERN = /opus|fable|astra|neon|carbon|argon|grok|muse-wonder/i;
const WORKHORSE_PATTERN = /sonnet|(^|[-/_.])sol($|[-/_.])|terra|helium|hydrogen|muse-spark|mistral-large/i;

let tokenTable: ReadonlyMap<string, ModelFamily> | null = null;

export function isModelFamily(value: unknown): value is ModelFamily {
  return value === "low-cost" || value === "workhorse" || value === "frontier";
}

/** Install the projection's token -> family table (lower-cased tokens). */
export function setModelFamilyTokens(table: ReadonlyMap<string, ModelFamily> | null): void {
  tokenTable = table;
}

export function modelFamilyTokensInstalled(): boolean {
  return tokenTable !== null && tokenTable.size > 0;
}

function normalize(model: string): string {
  return model.trim().toLowerCase().split("#")[0] ?? "";
}

export function modelFamilyOf(model: string | null | undefined): ModelFamily {
  if (!model) return "low-cost";
  const name = normalize(model);
  const table = tokenTable;
  if (table !== null) {
    const tail = name.split("/").at(-1) ?? name;
    const direct = table.get(name) ?? table.get(tail);
    if (direct !== undefined) return direct;
    // Aliases such as "claude-sonnet-latest" or Antigravity suffixes ("gemini-helium-high").
    let best: { readonly length: number; readonly family: ModelFamily } | null = null;
    for (const [token, family] of table) {
      if (token.length < 4) continue;
      const at = name.indexOf(token);
      if (at < 0) continue;
      const before = at === 0 ? "" : (name[at - 1] ?? "");
      const after = name[at + token.length] ?? "";
      const bounded = (before === "" || /[-/_.]/.test(before)) && (after === "" || /[-/_.]/.test(after));
      if (bounded && (best === null || token.length > best.length)) {
        best = { length: token.length, family };
      }
    }
    if (best !== null) return best.family;
  }
  if (FRONTIER_PATTERN.test(name)) return "frontier";
  if (WORKHORSE_PATTERN.test(name)) return "workhorse";
  return "low-cost";
}

export function modelFamilyRank(family: ModelFamily): number {
  return MODEL_FAMILIES.indexOf(family);
}

/** True when `candidate` would climb above the family of `current` (or above `ceiling`). */
export function isAboveModelFamily(candidate: string, ceiling: ModelFamily): boolean {
  return modelFamilyRank(modelFamilyOf(candidate)) > modelFamilyRank(ceiling);
}

/** Frontier needs a short written reason; other tiers need none. Returns the reason or an error. */
export function checkFrontierReason(
  tier: ModelFamily,
  reason: string | null | undefined,
): { readonly ok: true; readonly reason: string | null } | { readonly ok: false; readonly error: string } {
  if (tier !== "frontier") return { ok: true, reason: null };
  const trimmed = (reason ?? "").trim();
  if (trimmed.length < MIN_FRONTIER_REASON_LENGTH) {
    return {
      ok: false,
      error:
        "A frontier tier needs a short written reason (target.tierReason), e.g. 'cross-repo architecture decision with no prior spec'. Omit tier for the workhorse default.",
    };
  }
  return { ok: true, reason: trimmed };
}
