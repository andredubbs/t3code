import type { ProviderInstanceLabelIssue } from "@t3tools/client-runtime/state/provider-instance-identity";
import { msg } from "gt-react";

import type { MessageResolver } from "../../i18n/messages";

/** One actionable sentence for a provider label that names the wrong identity. */
export function providerInstanceLabelIssueMessage(
  issue: ProviderInstanceLabelIssue,
  resolve: MessageResolver,
): string {
  switch (issue.code) {
    case "provider-mismatch":
      return resolve(msg`Start the label with ${{ provider: issue.providerLabel }}.`);
    case "provider-alias":
      return resolve(
        msg`Use ${{ provider: issue.providerLabel }} as the provider name, not another product name.`,
      );
    case "model-in-label":
      return resolve(
        msg`${{ model: issue.found ?? "" }} is a model. Choose models in the model picker, not in the provider label.`,
      );
    case "duplicate-label":
      return resolve(
        msg`${{ label: issue.found ?? "" }} already names another instance. Name the account that differs.`,
      );
    case "plan-or-harness-as-identity":
      return resolve(
        msg`${{ token: issue.found ?? "" }} names a plan or harness, not the account. Name the signed-in account, such as gmail or iCloud.`,
      );
    case "missing-account":
      return resolve(
        msg`Another ${{ provider: issue.providerLabel }} instance exists. Name this account after its sign-in, such as gmail or iCloud.`,
      );
  }
}
