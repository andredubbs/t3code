export type SuggestionTelemetryEvent = {
  readonly outcome:
    | "suggestion_accepted"
    | "suggestion_ignored"
    | "suggestion_followup_clean"
    | "suggestion_followup_corrected";
  readonly lensId?: string;
  readonly editRatio?: number;
  readonly heavilyEdited?: boolean;
  readonly paired?: boolean;
  readonly deJargoned?: boolean;
  readonly draftChars?: number;
};

export type OfferedOptionSummary = {
  readonly text: string;
  readonly lensId: string | null;
};

type OfferState = {
  readonly runId: string;
  readonly primary: OfferedOptionSummary;
  readonly options: readonly OfferedOptionSummary[];
  readonly paired: boolean;
  resolved: boolean;
};

type PendingAccepted = {
  readonly runId: string;
  readonly text: string;
  readonly lensId: string | null;
  readonly source: "tab" | "picker";
  readonly paired: boolean;
  readonly losingArm: { readonly lensId: string | null } | null;
};

type AwaitingFollowup = {
  readonly lensId: string | null;
  readonly editRatio: number;
  readonly heavilyEdited: boolean;
  readonly paired: boolean;
  readonly deJargoned: boolean;
  readonly acceptedAt: number;
};

const LENS_ID_RE = /^[a-z0-9]+:[a-z0-9-]{2,80}$/;
const DONOR_JARGON_RE =
  /\b(triz|map-?elites|cynefin|sbar|poka-?yoke|boyd|ooda|alexander|pattern language|voyager|poet|chaos engineering|premortem|prospective hindsight|double-entry|suspense-account|interleaving|preregist(?:er|ration)|living systematic review|lsr|kittur|altshuller|shingo|wardley|muse|functional concept|destructive deduction|creative induction|subtractive change)\b/i;

const CORRECTION_RE =
  /(?:^\s*(?:no\b|nope\b|wrong\b|wait\b|stop\b|actually\b|wtf\b|undo\b|revert\b|rollback\b))|\b(?:still\s+(?:broken|failing|missing|empty|wrong|stuck|showing|not\s+working)|didn['’]?t\s+work|did\s+not\s+work|doesn['’]?t\s+work|does\s+not\s+work|that\s+broke|broke\s+the|you\s+(?:missed|forgot|broke|ignored|dropped)|missed\s+the\s+(?:original|actual|real)|not\s+what\s+i|instead\s+of\s+that|why\s+did\s+you|fix\s+(?:it|that|this|the\s+bug|the\s+regression)|re-?read\s+what\s+i)\b/i;

const FOLLOWUP_STORAGE_NAME = "t3.ambition.awaiting-followups.v1";

export function cleanLensId(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return LENS_ID_RE.test(trimmed) ? trimmed : null;
}

function wordBag(text: string): Map<string, number> {
  const counts = new Map<string, number>();
  const words = text.toLowerCase().match(/[a-z0-9]+/g) ?? [];
  for (const w of words) {
    counts.set(w, (counts.get(w) ?? 0) + 1);
  }
  return counts;
}

/**
 * Normalized token-level edit ratio in [0, 1].
 * 0 = identical tokens; >0.45 = heavily edited; >0.85 = effectively replaced with an unrelated prompt.
 */
export function computeEditRatio(original: string, submitted: string): number {
  const a = wordBag(original);
  const b = wordBag(submitted);
  let totalA = 0;
  let totalB = 0;
  for (const n of a.values()) totalA += n;
  for (const n of b.values()) totalB += n;
  if (totalA === 0 && totalB === 0) return 0;
  if (totalA === 0 || totalB === 0) return 1;

  let overlap = 0;
  for (const [word, countA] of a) {
    const countB = b.get(word) ?? 0;
    overlap += Math.min(countA, countB);
  }
  const denom = Math.max(totalA, totalB);
  return Math.max(0, Math.min(1, Number((1 - overlap / denom).toFixed(3))));
}

export function classifyFollowup(
  text: string,
): "suggestion_followup_corrected" | "suggestion_followup_clean" {
  const trimmed = text.trim();
  if (!trimmed) return "suggestion_followup_clean";
  return CORRECTION_RE.test(trimmed)
    ? "suggestion_followup_corrected"
    : "suggestion_followup_clean";
}

export function hasDonorJargon(text: string): boolean {
  return DONOR_JARGON_RE.test(text);
}

function findCompetingLosingArm(
  chosenLensId: string | null,
  options: readonly OfferedOptionSummary[],
): { readonly lensId: string | null } | null {
  if (options.length < 2) return null;
  if (chosenLensId !== null) {
    // User chose an attributed lens; look for an unattributed baseline option first,
    // otherwise the first competing attributed lens.
    const unattributed = options.find((o) => o.lensId === null);
    if (unattributed) return { lensId: null };
    const otherLens = options.find((o) => o.lensId !== null && o.lensId !== chosenLensId);
    return otherLens ? { lensId: otherLens.lensId } : null;
  }
  // User chose an unattributed option; record loss for the highest-ranked attributed lens.
  const attributed = options.find((o) => o.lensId !== null);
  return attributed ? { lensId: attributed.lensId } : null;
}

export class SuggestionTelemetryTracker {
  private readonly offers = new Map<string, OfferState>();
  private readonly accepted = new Map<string, PendingAccepted>();
  private readonly awaitingFollowup = new Map<string, AwaitingFollowup>();

  private readonly persistStorage: boolean;

  constructor(persistStorage = true) {
    this.persistStorage = persistStorage;
    if (persistStorage) this.restoreAwaiting();
  }

  private restoreAwaiting() {
    try {
      const raw = globalThis.sessionStorage?.getItem(FOLLOWUP_STORAGE_NAME);
      if (!raw) return;
      const parsed = JSON.parse(raw) as Record<string, AwaitingFollowup>;
      const cutoff = Date.now() - 12 * 3600 * 1000;
      for (const [k, v] of Object.entries(parsed)) {
        if (v && typeof v.acceptedAt === "number" && v.acceptedAt >= cutoff) {
          this.awaitingFollowup.set(k, v);
        }
      }
    } catch {
      /* Ignore unavailable storage. */
    }
  }

  private saveAwaiting() {
    if (!this.persistStorage) return;
    try {
      const obj: Record<string, AwaitingFollowup> = {};
      for (const [k, v] of this.awaitingFollowup) obj[k] = v;
      globalThis.sessionStorage?.setItem(FOLLOWUP_STORAGE_NAME, JSON.stringify(obj));
    } catch {
      /* Ignore unavailable storage. */
    }
  }

  noteOffered(
    threadKey: string,
    runId: string,
    primary: OfferedOptionSummary,
    options: readonly OfferedOptionSummary[],
  ) {
    const existing = this.offers.get(threadKey);
    const list: OfferedOptionSummary[] = options.length ? [...options] : [primary];
    const hasAttributed = list.some((o) => o.lensId !== null);
    const hasUnattributed = list.some((o) => o.lensId === null);
    const distinctLenses = new Set(list.map((o) => o.lensId).filter(Boolean)).size;
    const paired = (hasAttributed && hasUnattributed) || distinctLenses >= 2;
    if (existing && existing.runId === runId) {
      if (!existing.resolved) {
        this.offers.set(threadKey, { runId, primary, options: list, paired, resolved: false });
      }
      return;
    }
    this.offers.set(threadKey, { runId, primary, options: list, paired, resolved: false });
  }

  noteAccepted(
    threadKey: string,
    runId: string,
    acceptedText: string,
    lensId: string | null,
    source: "tab" | "picker",
  ) {
    const offer = this.offers.get(threadKey);
    const options = offer && offer.runId === runId ? offer.options : [];
    const losingArm = findCompetingLosingArm(lensId, options);
    const paired = Boolean(offer?.paired || losingArm !== null);
    this.accepted.set(threadKey, {
      runId,
      text: acceptedText,
      lensId,
      source,
      paired,
      losingArm,
    });
  }

  noteDismissed(
    threadKey: string,
    runId: string,
    emit: (event: SuggestionTelemetryEvent) => void,
  ) {
    const offer = this.offers.get(threadKey);
    if (!offer || offer.runId !== runId || offer.resolved) return;
    offer.resolved = true;
    this.accepted.delete(threadKey);
    emit({
      outcome: "suggestion_ignored",
      ...(offer.primary.lensId ? { lensId: offer.primary.lensId } : {}),
      paired: offer.paired,
    });
  }

  noteSubmitted(
    threadKey: string,
    sentText: string,
    offerWasVisible: boolean,
    emit: (event: SuggestionTelemetryEvent) => void,
  ) {
    const trimmed = sentText.trim();
    if (!trimmed) return;

    // 1. Resolve follow-up outcome for the PREVIOUS accepted-suggestion run on this thread.
    const prior = this.awaitingFollowup.get(threadKey);
    if (prior) {
      this.awaitingFollowup.delete(threadKey);
      this.saveAwaiting();
      const verdict = classifyFollowup(trimmed);
      emit({
        outcome: verdict,
        ...(prior.lensId ? { lensId: prior.lensId } : {}),
        editRatio: prior.editRatio,
        heavilyEdited: prior.heavilyEdited,
        paired: prior.paired,
        deJargoned: prior.deJargoned,
        draftChars: trimmed.length,
      });
    }

    // 2. Resolve THIS turn's accepted or ignored suggestion.
    const pending = this.accepted.get(threadKey);
    const offer = this.offers.get(threadKey);
    this.accepted.delete(threadKey);

    if (pending) {
      const editRatio = computeEditRatio(pending.text, trimmed);
      if (offer && offer.runId === pending.runId) offer.resolved = true;

      if (editRatio > 0.85) {
        emit({
          outcome: "suggestion_ignored",
          ...(pending.lensId ? { lensId: pending.lensId } : {}),
          editRatio,
          heavilyEdited: true,
          paired: pending.paired,
          draftChars: trimmed.length,
        });
        return;
      }

      const heavilyEdited = editRatio > 0.45;
      const deJargoned = !hasDonorJargon(trimmed);
      emit({
        outcome: "suggestion_accepted",
        ...(pending.lensId ? { lensId: pending.lensId } : {}),
        editRatio,
        heavilyEdited,
        paired: pending.paired,
        deJargoned,
        draftChars: trimmed.length,
      });

      // Paired online interleaving: record the losing competing arm once.
      if (pending.losingArm) {
        emit({
          outcome: "suggestion_ignored",
          ...(pending.losingArm.lensId ? { lensId: pending.losingArm.lensId } : {}),
          paired: true,
        });
      }

      // Arm follow-up tracking for the next message Andrew sends after this run finishes.
      this.awaitingFollowup.set(threadKey, {
        lensId: pending.lensId,
        editRatio,
        heavilyEdited,
        paired: pending.paired,
        deJargoned,
        acceptedAt: Date.now(),
      });
      this.saveAwaiting();
      return;
    }

    if (offerWasVisible && offer && !offer.resolved) {
      offer.resolved = true;
      emit({
        outcome: "suggestion_ignored",
        ...(offer.primary.lensId ? { lensId: offer.primary.lensId } : {}),
        paired: offer.paired,
        draftChars: trimmed.length,
      });
    }
  }
}

export const suggestionTelemetry = new SuggestionTelemetryTracker(true);
