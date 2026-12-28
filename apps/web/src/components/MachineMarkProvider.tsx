import { AuthFilesystemReadScope, AuthFilesystemWriteScope, AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { resolveEnvironmentMachineKind } from "@t3tools/contracts/server";
import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import {
  readLocalStorageValue,
  useLocalStorage,
  writeLocalStorageValue,
} from "../hooks/useLocalStorage";
import { assignMachineMarks, MachineMarks } from "../machineMarks";
import { machineMarkFiles } from "../machineMarkFiles";
import {
  CachedMachineMarks,
  fetchMark,
  publishMark,
  receiveShared,
  sameBadge,
  visibleMarks,
  type Badge,
  type Shared,
} from "../sharedMachineMarks";
import { useEnvironmentIdentities } from "../state/environments";
import { useServerConfigs } from "../state/entities";
import { useEnvironmentScope } from "../state/session";

const key = "t3code:machine-marks:v2";
const empty: CachedMachineMarks = {};
const Marks = createContext<MachineMarks>({});
export function useMachineMark(id: EnvironmentId) {
  return useContext(Marks)[id];
}
function readCache() {
  return readLocalStorageValue(key, empty, CachedMachineMarks);
}
function update(
  id: EnvironmentId,
  change: (entry: CachedMachineMarks[string]) => CachedMachineMarks[string],
) {
  writeLocalStorageValue(
    key,
    (cache) => (cache[id] ? { ...cache, [id]: change(cache[id]) } : cache),
    empty,
    CachedMachineMarks,
  );
}
function remember(id: EnvironmentId, shared: Shared) {
  const entry = readCache()[id];
  if (entry && receiveShared(entry, shared) !== entry)
    update(id, (latest) => receiveShared(latest, shared));
}

function MachineMarkSync({ id, cwd }: { id: EnvironmentId; cwd: string }) {
  const allowed = useEnvironmentScope(id, AuthFilesystemReadScope);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- read the machine's own revision on connect, focus and while this window remains visible
  useEffect(() => {
    if (!allowed) return;
    let stopped = false;
    let busy = false;
    const refresh = async () => {
      if (busy || document.hidden) return;
      busy = true;
      try {
        const shared = await fetchMark(machineMarkFiles(id, cwd), id);
        if (!stopped && shared) remember(id, shared);
      } catch {
        // Offline, partially written and unreadable records never replace the last known icon.
      } finally {
        busy = false;
      }
    };
    void refresh();
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    const timer = window.setInterval(refresh, 60000);
    return () => {
      stopped = true;
      window.clearInterval(timer);
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [id, cwd, allowed]);
  return null;
}

export function MachineMarkProvider({ children }: { children: ReactNode }) {
  const machines = useEnvironmentIdentities();
  const configs = useServerConfigs();
  const [legacy] = useState(() =>
    readLocalStorageValue("t3code:machine-marks:v1", {}, MachineMarks),
  );
  const [cache, write] = useLocalStorage(key, empty, CachedMachineMarks);
  const previous = {
    ...legacy,
    ...Object.fromEntries(Object.entries(cache).map(([k, v]) => [k, v.fallback])),
  };
  const entries = machines.map(({ environmentId, label }) => {
    const config = configs.get(environmentId);
    return {
      environmentId,
      label,
      kind: config ? resolveEnvironmentMachineKind(config) : undefined,
    };
  });
  const fallbacks = assignMachineMarks(previous, entries);
  const defaults = assignMachineMarks({}, entries);
  const marks = visibleMarks(cache, fallbacks);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- migrate legacy preferences and retain the last hardware kind on disconnect
  useEffect(() => {
    const changed = Object.entries(fallbacks).filter(
      ([id, value]) => cache[id]?.fallback.kind !== value.kind,
    );
    if (!changed.length) return;
    write((latest) => {
      const next = { ...latest };
      for (const [id, fallback] of changed) {
        const existing = latest[id];
        const custom = legacy[id] && defaults[id] && !sameBadge(legacy[id], defaults[id]);
        next[id] = existing
          ? { ...existing, fallback }
          : {
              fallback,
              ...(custom ? { override: { letter: fallback.letter, color: fallback.color } } : {}),
            };
      }
      return next;
    });
  }, [cache, defaults, fallbacks, legacy, write]);
  return (
    <Marks value={marks}>
      {machines.map(({ environmentId: id }) => {
        const cwd = configs.get(id)?.scratchWorkspaceRoot;
        return cwd ? <MachineMarkSync key={id} id={id} cwd={cwd} /> : null;
      })}
      {children}
    </Marks>
  );
}

export function useEditMachineMark(id: EnvironmentId) {
  const [cache] = useLocalStorage(key, empty, CachedMachineMarks);
  const stored = useContext(Marks);
  const cwd = useServerConfigs().get(id)?.scratchWorkspaceRoot;
  const read = useEnvironmentScope(id, AuthFilesystemReadScope);
  const write = useEnvironmentScope(id, AuthFilesystemWriteScope);
  const settings = useEnvironmentScope(id, AuthSettingsWriteScope);
  const canShare = !!cwd && read && write && settings;
  const entry = cache[id];
  function local(override: Badge | null) {
    update(id, (current) => {
      if (override) return { ...current, override };
      const { override: _, ...rest } = current;
      return rest;
    });
    const saved = readCache()[id];
    return (
      !!saved &&
      (override ? !!saved.override && sameBadge(saved.override, override) : !saved.override)
    );
  }
  return {
    stored,
    canShare,
    entry,
    local,
    async share(badge: Badge, expected: string | null) {
      if (!cwd || !canShare) return "failed";
      try {
        const result = await publishMark(machineMarkFiles(id, cwd), id, badge, expected);
        if (result.current) remember(id, result.current);
        if (!result.saved) return "conflict";
        if (readCache()[id]?.shared?.revision !== result.current?.revision) return "failed";
        return local(null) ? "saved" : "failed";
      } catch {
        return "failed";
      }
    },
  };
}
