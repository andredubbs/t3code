import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ServerProvider } from "@t3tools/contracts/server";
import { blocksCloudSuggestions } from "@t3tools/shared/assignmentSelection";
import { matchCredential } from "@t3tools/shared/promptUpgradeGuard";
import { reviewedMoveModel } from "@t3tools/shared/usageLimits";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export class CloudProviderUnverifiedError extends Schema.TaggedError<CloudProviderUnverifiedError>()(
  "CloudProviderUnverifiedError",
  {},
) {
  override get message(): string {
    return "Cloud overflow requires a verified sign-in and the exact selected model on this host.";
  }
}
export const isCloudProviderUnverifiedError = Schema.is(CloudProviderUnverifiedError);

export const CloudOverflowAllowed = Context.Reference<boolean>(
  "t3/placement/CloudOverflowAllowed",
  {
    defaultValue: () => false,
  },
);

export const CloudOverflowRoute = Context.Reference<
  | {
      readonly environmentId: EnvironmentId;
      readonly label: string;
      readonly repositoryIdentity: string;
      readonly account: string;
      readonly selection: ModelSelection;
    }
  | undefined
>("t3/placement/CloudOverflowRoute", { defaultValue: () => undefined });

export const CloudTurnAccount = Context.Reference<string | undefined>(
  "t3/placement/CloudTurnAccount",
  { defaultValue: () => undefined },
);

export const CLOUD_WAIT_MS = 10 * 60_000;
export const OVERFLOW_PROMPT_LIMIT = 120_000;
export const CLOUD_PROVIDER_WAIT_MESSAGE =
  "The cloud worker is waiting for the exact provider account and model to be verified.";

const macWork =
  /\b(?:xcode(?:build)?|xcrun|simctl|testflight|osascript|applescript|iOS simulator|mac(?:OS)?[- ]only|(?:this|my|the) Mac(?:Book)?)\b/i;

export function overflowMustStayLocal(text: string): boolean {
  return macWork.test(text) || blocksCloudSuggestions(text) || matchCredential(text) !== null;
}

export function cloudAccount(providers: readonly ServerProvider[], selection: ModelSelection) {
  const provider = providers.find(({ instanceId }) => instanceId === selection.instanceId);
  if (
    provider?.auth.status !== "authenticated" ||
    (provider.auth.email === undefined && provider.auth.profileId === undefined) ||
    provider.auth.endpointUnknown
  ) {
    return null;
  }
  return reviewedMoveModel(providers, selection)?.account ?? null;
}

export function cloudRetryDelay(attempt: number): number {
  return Math.min(60_000, 5_000 * 2 ** Math.min(attempt, 4));
}

export function makeCloudWake(post: (url: URL) => Effect.Effect<boolean>) {
  const attempts = new Map<
    EnvironmentId,
    { pending: boolean; failures: number; retryAt: number }
  >();
  return Effect.fn("CloudOverflow.wake")(function* (environmentId: EnvironmentId, hook: string) {
    const url = URL.parse(hook);
    if (url?.protocol !== "https:" || url.username || url.password || url.hash) return;
    const now = yield* Clock.currentTimeMillis;
    const state = attempts.get(environmentId) ?? { pending: false, failures: 0, retryAt: 0 };
    if (state.pending || now < state.retryAt) return;
    state.pending = true;
    attempts.set(environmentId, state);
    yield* post(url).pipe(
      Effect.timeoutOption("5 seconds"),
      Effect.flatMap((result) =>
        Clock.currentTimeMillis.pipe(
          Effect.flatMap((finished) => {
            const requested = result._tag === "Some" && result.value;
            state.retryAt = finished + (requested ? 120_000 : cloudRetryDelay(state.failures));
            state.failures = requested ? 0 : state.failures + 1;
            return Effect.logInfo("cloud-overflow.wake", { environmentId, requested });
          }),
        ),
      ),
      Effect.ensuring(
        Effect.sync(() => {
          state.pending = false;
        }),
      ),
    );
  });
}
