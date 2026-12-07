// OpenCode's account caps (Zen's shared free cap, a Go workspace cap, a spend limit) give no
// reset time, and OpenCode does not type them as quota errors.
const ACCOUNT_CAP_MESSAGE =
  /\b(?:Free usage limit reached|Workspace usage limit reached|Spend limit exhausted)\b/i;

export const isOpenCodeAccountCap = (
  code: string | null | undefined,
  message: string | undefined,
) => code === "provider.free-limit" || (message !== undefined && ACCOUNT_CAP_MESSAGE.test(message));
