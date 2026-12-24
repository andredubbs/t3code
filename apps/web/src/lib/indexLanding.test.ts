import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import { resolveIndexLandingProject } from "./indexLanding";

const PRO = "024cd91a-9366-437d-9283-8928d9a87bda" as EnvironmentId;
const AIR = "e21e6594-c99d-41f1-8f78-006860103dca" as EnvironmentId;

function makeProject(
  environmentId: EnvironmentId,
  id: string,
  overrides: Partial<{
    title: string;
    createdAt: string;
    updatedAt: string;
    archivedAt: string | null;
  }> = {},
) {
  return {
    id: id as ProjectId,
    environmentId,
    title: overrides.title ?? id,
    createdAt: overrides.createdAt ?? "2026-12-01T00:00:00.000Z",
    updatedAt: overrides.updatedAt ?? "2026-12-01T00:00:00.000Z",
    archivedAt: overrides.archivedAt ?? null,
  };
}

function makeThread(
  environmentId: EnvironmentId,
  projectId: string,
  id: string,
  updatedAt: string,
) {
  return {
    id: id as ThreadId,
    environmentId,
    projectId: projectId as ProjectId,
    createdAt: updatedAt,
    updatedAt,
    archivedAt: null,
  };
}

describe("resolveIndexLandingProject", () => {
  it("waits instead of landing on a remote machine before primary discovery completes", () => {
    const airProject = makeProject(AIR, "air-scratch", {
      updatedAt: "2026-12-05T14:50:00.000Z",
    });
    expect(
      resolveIndexLandingProject({
        projects: [airProject],
        threads: [makeThread(AIR, "air-scratch", "t-air", "2026-12-05T14:50:00.000Z")],
        expectsPrimary: true,
        primaryEnvironmentId: null,
        primaryHasSnapshot: false,
        bootstrapped: false,
        lastUsedProjectKey: null,
      }),
    ).toBeNull();
  });

  it("waits while the primary environment snapshot is still hydrating even if a linked remote machine responded first", () => {
    const airProject = makeProject(AIR, "air-scratch", {
      updatedAt: "2026-12-05T14:50:00.000Z",
    });
    expect(
      resolveIndexLandingProject({
        projects: [airProject],
        threads: [makeThread(AIR, "air-scratch", "t-air", "2026-12-05T14:50:00.000Z")],
        expectsPrimary: true,
        primaryEnvironmentId: PRO,
        primaryHasSnapshot: false,
        bootstrapped: false,
        lastUsedProjectKey: null,
      }),
    ).toBeNull();
  });

  it("defaults to the primary device once its snapshot is loaded even if a remote peer is newer or remembered", () => {
    const airProject = makeProject(AIR, "air-scratch", {
      updatedAt: "2026-12-05T15:00:00.000Z",
    });
    const proOlder = makeProject(PRO, "pro-repo", {
      updatedAt: "2026-12-05T12:00:00.000Z",
    });
    const proScratch = makeProject(PRO, "pro-scratch", {
      updatedAt: "2026-12-05T14:00:00.000Z",
    });

    // Even when Air has a newer thread and lastUsedProjectKey was previously Air,
    // reopening on desktop lands on the primary device (MacBook Pro).
    expect(
      resolveIndexLandingProject({
        projects: [airProject, proOlder, proScratch],
        threads: [
          makeThread(AIR, "air-scratch", "t-air", "2026-12-05T15:00:00.000Z"),
          makeThread(PRO, "pro-scratch", "t-pro", "2026-12-05T14:30:00.000Z"),
        ],
        expectsPrimary: true,
        primaryEnvironmentId: PRO,
        primaryHasSnapshot: true,
        bootstrapped: false,
        lastUsedProjectKey: `${AIR}:air-scratch`,
      }),
    ).toEqual(proScratch);

    // When lastUsedProjectKey is on the primary device, honor it directly.
    expect(
      resolveIndexLandingProject({
        projects: [airProject, proOlder, proScratch],
        threads: [
          makeThread(AIR, "air-scratch", "t-air", "2026-12-05T15:00:00.000Z"),
          makeThread(PRO, "pro-scratch", "t-pro", "2026-12-05T14:30:00.000Z"),
        ],
        expectsPrimary: true,
        primaryEnvironmentId: PRO,
        primaryHasSnapshot: true,
        bootstrapped: true,
        lastUsedProjectKey: `${PRO}:pro-repo`,
      }),
    ).toEqual(proOlder);
  });

  it("falls back to a linked remote machine only after bootstrapping when primary has no unarchived projects", () => {
    const airProject = makeProject(AIR, "air-scratch");
    const archivedPro = makeProject(PRO, "pro-old", {
      archivedAt: "2026-12-01T00:00:00.000Z",
    });
    expect(
      resolveIndexLandingProject({
        projects: [airProject, archivedPro],
        threads: [],
        expectsPrimary: true,
        primaryEnvironmentId: PRO,
        primaryHasSnapshot: true,
        bootstrapped: false,
        lastUsedProjectKey: null,
      }),
    ).toBeNull();
    expect(
      resolveIndexLandingProject({
        projects: [airProject, archivedPro],
        threads: [],
        expectsPrimary: true,
        primaryEnvironmentId: PRO,
        primaryHasSnapshot: true,
        bootstrapped: true,
        lastUsedProjectKey: null,
      }),
    ).toEqual(airProject);
  });

  it("handles hosted clients without a primary environment", () => {
    const airProject = makeProject(AIR, "air-scratch");
    expect(
      resolveIndexLandingProject({
        projects: [airProject],
        threads: [],
        expectsPrimary: false,
        primaryEnvironmentId: null,
        primaryHasSnapshot: false,
        bootstrapped: false,
        lastUsedProjectKey: null,
      }),
    ).toBeNull();
    expect(
      resolveIndexLandingProject({
        projects: [airProject],
        threads: [],
        expectsPrimary: false,
        primaryEnvironmentId: null,
        primaryHasSnapshot: false,
        bootstrapped: true,
        lastUsedProjectKey: null,
      }),
    ).toEqual(airProject);
  });
});
