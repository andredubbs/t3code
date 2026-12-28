export type RunIdentity = {
  threadId: string;
  runKey: string;
  byRun: boolean;
};

export type OpportunityReader = {
  close(): void;
  isCurrentRun(identity: RunIdentity): boolean;
};

export function openOpportunityCache(root: string): OpportunityReader;
