export declare const MAX_DRAFT_CHARS: number;

export interface GuardMatch {
  readonly rule: string;
  readonly matched: string;
}

export declare function matchCredential(text: string): GuardMatch | null;
export declare function matchCloudBan(text: string): GuardMatch | null;
export declare function matchMeta(text: string): GuardMatch | null;
export declare function matchLocalStop(draft: string): GuardMatch | null;

export declare function evaluateClientGuard(input: {
  readonly draft: string;
  readonly history?: readonly { readonly role?: string; readonly text: string }[];
  readonly latestUserText?: string;
}): GuardMatch | null;

export declare function evaluateClientAcceptance(
  text: string,
  draft: string,
  said?: string,
): GuardMatch | null;
