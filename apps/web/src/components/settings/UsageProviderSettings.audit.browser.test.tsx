import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { UsageLimitSourceId } from "@t3tools/contracts/usageLimitSourceId";
import { Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import "~/index.css";
import { render } from "../../../test/render";

const mocks = vi.hoisted(() => ({
  presentationsAtom: null as unknown,
  revealInactiveAudit: vi.fn(async () => true),
  readInactiveAudit: vi.fn(async () => ({
    path: "/Users/example/.config/t3-limits-bridge/inactive-keys-audit.json",
    generatedAt: "2026-12-19T20:30:00.000Z",
    count: 2,
    items: [
      {
        id: "stale-google-row",
        label: "Google AI Ultra (old)",
        account: null,
        status: "stale",
        valueText: "expired",
        reason: "Window expired",
        lastRefreshedAt: "2026-12-07T00:00:00.000Z",
        sourceName: "first-party-ui-manual",
      },
      {
        id: "dead-groq-key",
        label: "Groq API Key",
        account: "GROQ_API_KEY",
        status: "unreachable",
        valueText: "Auth error",
        reason: "HTTP 401",
        lastRefreshedAt: "2026-12-19T20:00:00.000Z",
        sourceName: "key_probe",
      },
    ],
  })),
}));

vi.mock(import("../../state/presentation"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    environmentPresentations: {
      ...actual.environmentPresentations,
      get presentationsWithProvidersAtom() {
        return mocks.presentationsAtom as never;
      },
    },
  };
});

vi.mock(import("../../localApi"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    ensureLocalApi: () =>
      ({
        ...actual.ensureLocalApi(),
        shell: {
          ...actual.ensureLocalApi().shell,
          revealInactiveAudit: mocks.revealInactiveAudit,
          readInactiveAudit: mocks.readInactiveAudit,
        },
      }) as never,
  };
});

import { appAtomRegistry } from "../../rpc/atomRegistry";
import { UsageProviderSettings } from "./UsageProviderSettings";

it("shows read-only inactive keys audit link, inspect dialog, and reveal action without rotation controls", async () => {
  const environmentId = EnvironmentId.make("primary");
  mocks.presentationsAtom = Atom.make(
    new Map([
      [
        environmentId,
        {
          serverConfig: {
            usageLimitSources: [
              {
                id: UsageLimitSourceId.make("estate-limits"),
                kind: "http",
                label: "Estate limits",
                checkedAt: "2026-12-19T20:30:00.000Z",
                accounts: [],
                inactiveAudit: {
                  path: "/Users/example/.config/t3-limits-bridge/inactive-keys-audit.json",
                  count: 2,
                  generatedAt: "2026-12-19T20:30:00.000Z",
                },
              },
            ],
          },
        },
      ],
    ]),
  );

  await using screen = await render(
    <RegistryContext.Provider value={appAtomRegistry}>
      <UsageProviderSettings
        environmentId={environmentId}
        environmentLabel="Pro"
        sources={{}}
        readOnly={false}
      />
    </RegistryContext.Provider>,
  );

  const row = screen.container.querySelector('[data-settings-row="inactive-keys-audit"]')!;
  expect(row).not.toBeNull();
  expect(row.textContent).toContain("Inactive keys audit");
  expect(row.textContent).toContain("2 inactive entries");
  expect(row.textContent).toContain("inactive-keys-audit.json");
  expect(row.textContent).not.toMatch(/\bRotate\b/i);
  expect(row.textContent).not.toContain("\u00b7");

  await screen.getByRole("button", { name: "Reveal in Finder" }).click();
  expect(mocks.revealInactiveAudit).toHaveBeenCalledTimes(1);

  await screen.getByRole("button", { name: "Inspect" }).click();
  await expect.element(screen.getByText("Inactive keys audit (read-only)")).toBeVisible();
  await expect.element(screen.getByText("Google AI Ultra (old)")).toBeVisible();
  await expect.element(screen.getByText("Groq API Key")).toBeVisible();
});
