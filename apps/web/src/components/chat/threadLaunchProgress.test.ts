import { describe, expect, it } from "vite-plus/test";
import { deriveThreadLaunchProgress } from "./threadLaunchProgress";

describe("first message progress", () => {
  it("keeps a pending message unconfirmed while the connection recovers", () => {
    expect(deriveThreadLaunchProgress({ sendingDraft: true, connected: true })).toBe("sending");
    expect(deriveThreadLaunchProgress({ sendingDraft: true, connected: false })).toBe(
      "reconnecting",
    );
    expect(deriveThreadLaunchProgress({ sendingDraft: false, connected: false })).toBeNull();
    expect(
      deriveThreadLaunchProgress({
        sendingDraft: false,
        connected: false,
        firstRun: { ordinal: 1, status: "queued" },
      }),
    ).toBeNull();
  });

  it("reads the acknowledged phase from the server projection", () => {
    const accepted = { sendingDraft: false, connected: true };
    expect(
      deriveThreadLaunchProgress({ ...accepted, firstRun: { ordinal: 1, status: "preparing" } }),
    ).toBe("preparing");
    expect(
      deriveThreadLaunchProgress({ ...accepted, firstRun: { ordinal: 1, status: "queued" } }),
    ).toBe("queued");
    expect(
      deriveThreadLaunchProgress({
        ...accepted,
        firstRun: { ordinal: 1, status: "queued", queueHeld: true },
      }),
    ).toBe("held");
    expect(
      deriveThreadLaunchProgress({ ...accepted, firstRun: { ordinal: 1, status: "starting" } }),
    ).toBe("starting");
    expect(
      deriveThreadLaunchProgress({ ...accepted, firstRun: { ordinal: 1, status: "failed" } }),
    ).toBeNull();
    expect(
      deriveThreadLaunchProgress({ ...accepted, firstRun: { ordinal: 1, status: "running" } }),
    ).toBeNull();
    expect(
      deriveThreadLaunchProgress({ ...accepted, firstRun: { ordinal: 2, status: "queued" } }),
    ).toBeNull();
  });
});
