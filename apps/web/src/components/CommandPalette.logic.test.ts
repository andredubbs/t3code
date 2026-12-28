import { rememberDraftProject, takeDraftProject } from "../draftProject";
import {
  filingLabel,
  filingSearch,
  projectSuggestions,
  projectTag,
  assignmentChanges,
  assignedProject,
  packagePath,
  indexPortfolio,
  searchPortfolio,
} from "../portfolioPicker";
import { describe, expect, it, vi } from "vite-plus/test";
import { EnvironmentId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { Thread } from "../types";
import { makeThreadFixture } from "../test-fixtures";
import {
  buildProjectActionItems,
  buildThreadActionItems,
  filterCommandPaletteGroups,
  reduceCommandPaletteUiState,
  resolveAddProjectEntry,
  createCommandPaletteSearchState,
  reduceCommandPaletteSearchState,
  type CommandPaletteUiState,
} from "./CommandPalette.logic";

describe("reduceCommandPaletteUiState", () => {
  it("starts a new session when a shortcut replaces the active mode", () => {
    let state: CommandPaletteUiState = {
      open: false,
      mode: "command",
      openIntent: null,
      session: 0,
    };
    state = reduceCommandPaletteUiState(state, { _tag: "OpenNewThreadIn" });
    expect(state).toMatchObject({ open: true, openIntent: { kind: "new-thread-in" }, session: 1 });
    state = reduceCommandPaletteUiState(state, { _tag: "ToggleMode", mode: "files" });
    expect(state).toMatchObject({ mode: "files", openIntent: null, session: 2 });
    state = reduceCommandPaletteUiState(state, { _tag: "OpenAddProject" });
    expect(state).toMatchObject({
      mode: "command",
      openIntent: { kind: "add-project" },
      session: 3,
    });
  });
});

describe("resolveAddProjectEntry", () => {
  const local = EnvironmentId.make("local");
  const remote = EnvironmentId.make("remote");

  it("asks for an environment when there is a choice or no connected default", () => {
    expect(
      resolveAddProjectEntry([{ environmentId: local }, { environmentId: remote }], local),
    ).toEqual({ kind: "choose-environment" });
    expect(resolveAddProjectEntry([{ environmentId: local }], null)).toEqual({
      kind: "choose-environment",
    });
  });
});

const LOCAL_ENVIRONMENT_ID = EnvironmentId.make("environment-local");
const PROJECT_ID = ProjectId.make("project-1");

function makeThread(overrides: Partial<Thread> = {}): Thread {
  return makeThreadFixture({
    id: ThreadId.make("thread-1"),
    environmentId: LOCAL_ENVIRONMENT_ID,
    projectId: PROJECT_ID,
    title: "Thread",
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    runtime: null,
    messages: [],
    proposedPlans: [],
    createdAt: "2026-03-01T00:00:00.000Z",
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    deletedAt: null,
    updatedAt: "2026-03-01T00:00:00.000Z",
    latestRun: null,
    branch: null,
    worktreePath: null,
    ...overrides,
  });
}

describe("buildThreadActionItems", () => {
  it("orders groups by their best match, so a strong thread is not under a weak action", () => {
    const action = (value: string, title: string) => ({
      kind: "action" as const,
      value,
      searchTerms: [title],
      title,
      icon: null,
      run: async () => undefined,
    });
    const threadSearchItems = buildThreadActionItems({
      threads: [makeThread({ title: "Upgrade to pnpm 12" })],
      projectByKey: new Map(),
      icon: null,
      runThread: async () => undefined,
    });
    const labels = (query: string) =>
      filterCommandPaletteGroups({
        activeGroups: [
          { value: "actions", label: "Actions", items: [action("action:upload", "Upload file")] },
        ],
        query,
        isInSubmenu: false,
        projectSearchItems: [],
        threadSearchItems,
      }).map((group) => group.label);

    expect(labels("upgrade")).toEqual(["Threads"]);
    expect(labels("upl")).toEqual(["Actions"]);
    // A short query still finds a command by a keyword it equals.
    const prGroups = filterCommandPaletteGroups({
      activeGroups: [
        {
          value: "actions",
          label: "Actions",
          items: [
            {
              kind: "action",
              value: "action:open-prs",
              searchTerms: ["Open pull requests", "pr", "prs", "review"],
              title: "Open pull requests",
              icon: null,
              run: async () => undefined,
            },
            action("action:project", "Project settings"),
          ],
        },
      ],
      query: "pr",
      isInSubmenu: false,
      projectSearchItems: [],
      threadSearchItems: [],
    });
    expect(prGroups.flatMap((group) => group.items.map((item) => item.value))).toEqual([
      "action:open-prs",
      "action:project",
    ]);
    expect(labels("up")).toEqual(["Actions", "Threads"]);
    expect(labels("pnpm up")).toEqual(["Threads"]);
  });

  it("labels a thread by its latest run, not only its last message", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-03-04T00:01:00.000Z"));
    try {
      const [item] = buildThreadActionItems({
        threads: [
          makeThread({
            latestUserMessageAt: "2026-03-01T00:00:00.000Z",
            latestRun: {
              runId: RunId.make("run-1"),
              status: "completed",
              requestedAt: "2026-03-01T00:00:00.000Z",
              startedAt: "2026-03-01T00:00:00.000Z",
              completedAt: "2026-03-04T00:00:00.000Z",
              assistantMessageId: null,
            },
          }),
        ],
        projectByKey: new Map(),
        icon: null,
        runThread: async () => undefined,
      });

      expect(item?.timestamp).toBe("1m ago");
    } finally {
      vi.useRealTimers();
    }
  });

  it("reuses a thread's search subject across builds", () => {
    const threads = [makeThread({ title: "Upgrade to pnpm 12" })];
    const build = () =>
      buildThreadActionItems({
        threads,
        projectByKey: new Map(),
        icon: null,
        runThread: async () => undefined,
      })[0]?.threadSearch;

    expect(build()).toBe(build());
  });

  it("hides subagent threads and delegated tasks but keeps forks", () => {
    const parentId = ThreadId.make("parent");
    const delegatedId = ThreadId.make("delegated");
    const items = buildThreadActionItems({
      threads: [
        makeThread({ id: parentId, title: "Parent" }),
        makeThread({
          id: delegatedId,
          title: "Delegated task",
          delegatedFrom: {
            environmentId: LOCAL_ENVIRONMENT_ID,
            threadId: parentId,
            title: "Parent",
          },
        }),
        makeThread({
          id: ThreadId.make("subagent"),
          title: "Subagent",
          lineage: {
            rootThreadId: parentId,
            parentThreadId: parentId,
            relationshipToParent: "subagent",
          },
        }),
        makeThread({
          id: ThreadId.make("fork"),
          title: "Fork",
          lineage: {
            rootThreadId: parentId,
            parentThreadId: parentId,
            relationshipToParent: "fork",
          },
        }),
      ],
      projectByKey: new Map(),
      icon: null,
      runThread: async () => undefined,
    });

    expect(items.map((item) => item.value).toSorted()).toEqual([
      "thread:environment-local:fork",
      "thread:environment-local:parent",
    ]);
  });

  it("ranks word-start title matches above newer mid-word matches", () => {
    const items = buildThreadActionItems({
      threads: [
        makeThread({
          id: ThreadId.make("mid-word"),
          title: "Fix oauth redirect",
          updatedAt: "2026-03-20T00:00:00.000Z",
        }),
        makeThread({
          id: ThreadId.make("word-start"),
          title: "Clean up auth tokens",
          updatedAt: "2026-03-02T00:00:00.000Z",
        }),
        makeThread({
          id: ThreadId.make("branch-word-start"),
          title: "Refactor login",
          branch: "feature/auth-cleanup",
          updatedAt: "2026-03-01T00:00:00.000Z",
        }),
      ],
      projectByKey: new Map(),
      icon: null,
      runThread: async () => undefined,
    });

    const groups = filterCommandPaletteGroups({
      activeGroups: [],
      query: "auth",
      isInSubmenu: false,
      projectSearchItems: [],
      threadSearchItems: items,
    });

    expect(groups[0]?.items.map((item) => item.value)).toEqual([
      "thread:environment-local:word-start",
      "thread:environment-local:branch-word-start",
      "thread:environment-local:mid-word",
    ]);
  });

  it("excludes orphan remote delegates and departed handoff copies even outside delegatedUnderParent", () => {
    const items = buildThreadActionItems({
      threads: [
        makeThread({ id: ThreadId.make("listed"), title: "Deploy fix" }),
        makeThread({
          id: ThreadId.make("orphan-delegate"),
          title: "Deploy fix",
          delegatedFrom: {
            environmentId: EnvironmentId.make("env-remote"),
            threadId: ThreadId.make("archived-parent"),
            title: "Deploy fix",
          },
        }),
        makeThread({
          id: ThreadId.make("departed-copy"),
          title: "Deploy fix",
          handoff: {
            handoffId: "h-1",
            state: "departed",
            environmentId: EnvironmentId.make("env-remote"),
            label: "Remote",
            threadId: ThreadId.make("continued"),
          },
        }),
      ],
      projectByKey: new Map(),
      icon: null,
      runThread: async () => undefined,
    });

    expect(items.map((item) => item.value)).toEqual(["thread:environment-local:listed"]);
  });

  it("strips home-directory prefixes from project search terms while preserving description", () => {
    const project = {
      id: PROJECT_ID,
      environmentId: LOCAL_ENVIRONMENT_ID,
      title: "Web App",
      displayName: "Web App",
      workspaceRoot: "/Users/theo/code/web-app",
      repositoryIdentity: null,
      defaultModelSelection: null,
      createdAt: "2026-03-01T00:00:00.000Z",
      updatedAt: "2026-03-01T00:00:00.000Z",
      scripts: [],
    };
    const [item] = buildProjectActionItems({
      projects: [project],
      valuePrefix: "project",
      icon: () => null,
      runProject: async () => undefined,
    });

    expect(item?.description).toBe("/Users/theo/code/web-app");
    expect(item?.searchTerms).toContain("code/web-app");
    expect(item?.searchTerms.join(" ").toLowerCase()).not.toContain("theo");
    expect(item?.searchTerms.join(" ").toLowerCase()).not.toContain("users");
  });

  it("does not match scratch threads on the 'No project' placeholder title", () => {
    const scratchProjectId = ProjectId.make("scratch");
    const items = buildThreadActionItems({
      threads: [
        makeThread({
          id: ThreadId.make("scratch-1"),
          projectId: scratchProjectId,
          title: "Quick investigation",
        }),
      ],
      projectByKey: new Map([
        [`${LOCAL_ENVIRONMENT_ID}:${scratchProjectId}`, { title: "No project", isScratch: true }],
      ]),
      icon: null,
      runThread: async () => undefined,
    });

    const groups = filterCommandPaletteGroups({
      activeGroups: [],
      query: "project",
      isInSubmenu: false,
      projectSearchItems: [],
      threadSearchItems: items,
    });

    expect(groups).toEqual([]);
  });
});

it.each(["#10839", "https://github.com/pingdotgg/t3code/pull/10839"])(
  "finds linked threads from PR query %s",
  (query) => {
    const items = buildThreadActionItems({
      threads: [
        makeThread({
          title: "Implementation",
          pullRequests: [
            {
              host: "github.com",
              repository: "pingdotgg/t3code",
              number: 10839,
              url: "https://github.com/pingdotgg/t3code/pull/10839",
              source: "manual",
              linkedAt: "2026-09-08T00:00:00Z",
              snapshot: null,
              stack: null,
            },
          ],
        }),
        makeThread({ id: ThreadId.make("unrelated"), title: "Other work" }),
      ],
      projectByKey: new Map(),
      icon: null,
      runThread: async () => undefined,
    });
    const groups = filterCommandPaletteGroups({
      activeGroups: [],
      query,
      isInSubmenu: false,
      projectSearchItems: [],
      threadSearchItems: items,
    });
    expect(groups.flatMap((group) => group.items.map((item) => item.title))).toEqual([
      "Implementation",
    ]);
  },
);

describe("command palette search return", () => {
  const picker = { addonIcon: null, groups: [] };

  it("restores each parent query when backing out of nested pickers", () => {
    let state = createCommandPaletteSearchState(">new thread");
    state = reduceCommandPaletteSearchState(state, { type: "push", view: picker });
    expect(state.query).toBe("");
    state = reduceCommandPaletteSearchState(state, { type: "query", query: "remote project" });
    state = reduceCommandPaletteSearchState(state, {
      type: "push",
      view: { ...picker, initialQuery: "~/" },
    });
    expect(state.query).toBe("~/");

    state = reduceCommandPaletteSearchState(state, { type: "query", query: "" });
    state = reduceCommandPaletteSearchState(state, { type: "back" });
    expect(state.query).toBe("remote project");
    expect(state.views).toHaveLength(1);
    state = reduceCommandPaletteSearchState(state, { type: "back" });
    expect(state.query).toBe(">new thread");
    expect(state.views).toHaveLength(0);
  });
});

describe("New thread portfolio", () => {
  const row = {
    id: "project:orchard",
    title: "Orchard",
    target: "orchard",
    kind: "project",
    area: "Agriculture",
    domain: "Home",
    status: "active",
    destination: "",
    aliases: ["Apple trees"],
    purpose: "Track bloom dates",
    related: [],
  };
  const index = indexPortfolio(
    JSON.stringify({
      rows: [
        { ...row, id: "project:archive", title: "Old orchard", status: "archived" },
        {
          ...row,
          id: "project:notes",
          title: "Orchard notes",
          aliases: ["Apple trees", "Orchard"],
        },
        row,
      ],
    }),
  );
  it("finds active identities ahead of overlapping titles, aliases and descriptions", () => {
    for (const [term, rank] of [
      ["orchard", 0],
      ["apple-trees", 1],
      ["project:orchard", 0],
    ] as const) {
      expect(searchPortfolio(index, term)[0]).toMatchObject({ row, rank });
    }
    expect(searchPortfolio(index, "project:archive")[0]).toMatchObject({
      row: { id: "project:archive", status: "archived" },
      rank: 0,
    });
    expect(searchPortfolio(index, "bloom agriculture")[0]?.row.id).toBe(row.id);
    expect(searchPortfolio(index, "archived agriculture").map((match) => match.row.id)).toEqual([
      "project:archive",
    ]);
    expect(searchPortfolio(index, "").map((match) => match.row.id)).toEqual([
      row.id,
      "project:notes",
      "project:archive",
    ]);
  });

  it("finds task requests through titles, aliases and purpose without weak substring matches", () => {
    const fertilizerPractice = {
      ...row,
      id: "project:fertilizer-practice",
      title: "Fertilizer Practice",
      purpose: "Work through a nutrient calculation",
      aliases: [],
    };
    const taskIndex = indexPortfolio(
      JSON.stringify({
        rows: [
          {
            ...fertilizerPractice,
            id: "project:retired",
            title: "Early Fertilizer Practice",
            status: "archived",
          },
          fertilizerPractice,
          {
            ...row,
            id: "project:trips",
            title: "Trail Planner",
            aliases: ["Camping Gear"],
            purpose: "Track equipment",
          },
          {
            ...row,
            id: "project:field-notes",
            title: "Field Notes",
            aliases: ["Camping Gearboxes"],
            purpose: "Review fertilizer practices and farm gearboxes",
          },
        ],
      }),
    );

    const practice = searchPortfolio(taskIndex, "I want to practice fertilizer calculations");
    expect(practice.map((match) => match.row.id)).toEqual([
      fertilizerPractice.id,
      "project:retired",
    ]);
    expect(practice[0]?.rank).toBeGreaterThanOrEqual(2);
    expect(
      searchPortfolio(taskIndex, "help me find camping gear").map((match) => match.row.id),
    ).toEqual(["project:trips"]);
    expect(searchPortfolio(taskIndex, "fertilizer gear")).toEqual([]);
    expect(searchPortfolio(taskIndex, "camping gearb")[0]?.row.id).toBe("project:field-notes");
  });

  it("uses a single linked repo as a scratch hint, indexes multiple repos and gives explicit filing priority", () => {
    const a = { host: "github.com", repository: "andredubbs/example" };
    const b = { host: "github.com", repository: "andredubbs/second" };
    const scratch = { pullRequests: [a, a] };
    expect(filingLabel(scratch, true)).toBe("↗ example");
    expect(filingLabel(scratch, false)).toBeUndefined();
    expect(filingLabel({ pullRequests: [a, b] }, true)).toBeUndefined();
    expect(filingLabel({ pullRequests: [{ ...a, host: "unrelated" }] }, true)).toBeUndefined();
    expect(filingSearch({ pullRequests: [a, b] })).toBe("example second");
    expect(filingLabel({ ...scratch, source: { tags: [projectTag(row)] } }, true)).toBe("Orchard");
  });

  it("keeps project filing reversible without altering other tags or treating old sources as packages", () => {
    const pkg = {
      ...row,
      title: "Orchard",
      kind: "Package",
      target: "estate",
      id: "urn:estate:package:python/orchard",
      destination: "estate/packages/python/orchard",
    };
    const tag = projectTag(pkg);
    expect(packagePath({ ...pkg, destination: "estate/packages/../client" })).toBe("");
    expect(packagePath({ ...pkg, id: row.id })).toBe("");
    expect(packagePath(pkg)).toBe("packages/python/orchard");
    expect(projectTag({ ...row, title: "X".repeat(100) }).length).toBeLessThanOrEqual(64);
    expect(assignedProject(["foreign", tag])).toBe("Estate / Orchard");
    expect(assignmentChanges(["foreign", tag], tag)).toEqual([]);
    expect(assignmentChanges(["foreign", tag], projectTag(row))).toEqual([
      { tag: projectTag(row), tagged: true },
      { tag, tagged: false },
    ]);
    expect(assignmentChanges(["foreign", tag], null)).toEqual([{ tag, tagged: false }]);
    expect(
      projectSuggestions(index, "Prune Orchard trees", ["project:archive"]).map((e) => e.row.id),
    ).toEqual([row.id]);
    // Only a previously saved legacy draft can still have an explicit pending assignment.
    const legacy =
      'Project "Orchard" · urn:estate:package:python/orchard\npackages/python/orchard\n\n';
    rememberDraftProject("env", "draft", pkg);
    expect(takeDraftProject("other", "draft", legacy)).toBeNull();
    expect(takeDraftProject("env", "draft", legacy)).toBe(tag);
    expect(takeDraftProject("env", "draft", legacy)).toBeNull();
    rememberDraftProject("env", "existing", pkg);
    expect(takeDraftProject("env", "existing", "Existing instructions")).toBeNull();
  });

  it("keeps malformed records out of the picker and free text out of the composer", () => {
    expect(indexPortfolio('{"rows":[')).toEqual([]);
    expect(indexPortfolio(JSON.stringify({ rows: [{ ...row, id: "bad id" }] }))).toEqual([]);
  });
});
