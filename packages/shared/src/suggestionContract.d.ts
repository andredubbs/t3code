export declare const MAX_READABLE_CHARS: number;

export interface SuggestionContractContext {
  readonly goal?: string | undefined;
  readonly originalGoal?: string | undefined;
  readonly advisory?: boolean | undefined;
  readonly ownDraft?: boolean | undefined;
}

export interface SuggestionContractResult {
  readonly ok: boolean;
  readonly failures: readonly string[];
  readonly reason: string;
}

export declare function mainAsk(text: string): string;
export declare function checkSuggestion(
  text: string,
  context?: SuggestionContractContext,
): SuggestionContractResult;
export declare function bestSuggestion(
  candidates: readonly (string | null | undefined)[],
  context?: SuggestionContractContext,
): (SuggestionContractResult & { readonly text: string }) | null;
