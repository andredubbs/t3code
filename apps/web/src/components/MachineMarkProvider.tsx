import { resolveEnvironmentMachineKind, type EnvironmentId } from "@t3tools/contracts";
import { createContext, useContext, useEffect, type ReactNode } from "react";
import { readLocalStorageValue, useLocalStorage } from "../hooks/useLocalStorage";
import { assignMachineMarks, MachineMarks, type MachineMark } from "../machineMarks";
import { useEnvironmentIdentities } from "../state/environments";
import { useServerConfigs } from "../state/entities";

const key = "t3code:machine-marks:v1";
const empty: MachineMarks = {};
const Marks = createContext<MachineMarks>(empty);

export function useMachineMark(id: EnvironmentId) {
  return useContext(Marks)[id];
}

// A single subscription for the whole sidebar, including its search and settings views.
export function MachineMarkProvider({ children }: { children: ReactNode }) {
  const machines = useEnvironmentIdentities();
  const configs = useServerConfigs();
  const [stored, write] = useLocalStorage(key, empty, MachineMarks);
  const entries = machines.map(({ environmentId, label }) => {
    const config = configs.get(environmentId);
    return {
      environmentId,
      label,
      kind: config ? resolveEnvironmentMachineKind(config) : undefined,
    };
  });
  const marks = assignMachineMarks(stored, entries);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- persist new catalog identities and hardware choices to device storage, including before a rename
  useEffect(() => {
    if (stored !== marks) write((latest) => assignMachineMarks(latest, entries));
  }, [stored, marks, entries, write]);
  return <Marks value={marks}>{children}</Marks>;
}

export function useEditMachineMark() {
  const [stored, write] = useLocalStorage(key, empty, MachineMarks);
  return {
    stored,
    save(id: EnvironmentId, value: MachineMark) {
      write((latest) => ({ ...latest, [id]: value }));
      const saved = readLocalStorageValue(key, empty, MachineMarks)[id];
      return saved?.letter === value.letter && saved.color === value.color;
    },
  };
}
