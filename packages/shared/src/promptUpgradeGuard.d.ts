export declare const resumeRequest: RegExp;
export declare const MAX_DRAFT_CHARS: number;
export declare const MAX_SUGGESTION_CHARS: number;
export declare const openDirection: string;
export declare const nextDirection: string;
export declare const assignmentDepth: string;

type BriefScope = {
  readonly goal?: string | undefined;
  readonly originalGoal?: string | undefined;
  readonly advisory?: boolean | undefined;
  readonly turnKind?: string | undefined;
};
export declare function needsDevelopedBrief(context: BriefScope): boolean;
export declare function underdevelopedBrief(text: string, context: BriefScope): boolean;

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

export declare function cleanAssignment(text: string, source?: string): string;
export declare function addedRestriction(text: string, draft?: string): boolean;
export declare function switchesObjective(text: string, goal: string, originalGoal?: string): boolean;
export declare function isolatedBatch(text: string, goal: string): boolean;
