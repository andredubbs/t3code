import { executeAtomQuery, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { appAtomRegistry } from "./rpc/atomRegistry";
import { projectEnvironment } from "./state/projects";
import type { MarkFiles } from "./sharedMachineMarks";

export function machineMarkFiles(environmentId: EnvironmentId, cwd: string): MarkFiles {
  const options = { label: "Read machine icon", reportFailure: false, refresh: true };
  return {
    async read(relativePath) {
      const result = await executeAtomQuery(
        appAtomRegistry,
        projectEnvironment.readFile({
          environmentId,
          input: { cwd, relativePath, allowMissing: true },
        }),
        options,
      );
      if (result._tag === "Failure" || result.value.truncated || result.value.readOnly)
        throw new Error("Cannot read machine icon");
      return result.value.exists === false ? null : result.value.contents;
    },
    async list(directoryPath) {
      const result = await executeAtomQuery(
        appAtomRegistry,
        projectEnvironment.listEntries({ environmentId, input: { cwd, directoryPath } }),
        options,
      );
      if (result._tag === "Failure" || result.value.truncated)
        throw new Error("Cannot list machine icons");
      return result.value.entries
        .filter((e) => e.kind === "file")
        .map((e) => e.path.split("/").at(-1) ?? "");
    },
    async write(relativePath, contents) {
      const result = await runAtomCommand(
        appAtomRegistry,
        projectEnvironment.writeFile,
        { environmentId, input: { cwd, relativePath, contents } },
        { label: "Save machine icon", reportFailure: false },
      );
      if (result._tag === "Failure") throw new Error("Cannot write machine icon");
    },
  };
}
