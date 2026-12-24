import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Schema from "effect/Schema";
import { expect, it } from "vite-plus/test";
import { assignMachineMarks, MachineMarks } from "./machineMarks";

const pro = {
  environmentId: EnvironmentId.make("first"),
  label: "MacBook Pro",
  kind: "laptop",
} as const;
const air = { environmentId: EnvironmentId.make("second"), label: "Air", kind: "laptop" } as const;

it("preserves the existing marks when names are swapped, hidden, or identical after reopening", () => {
  const first = assignMachineMarks({}, [pro, air]);
  expect(first[pro.environmentId]).toMatchObject({ letter: "P", color: "indigo" });
  expect(first[air.environmentId]).toMatchObject({ letter: "A", color: "teal" });
  const codec = Schema.fromJsonString(MachineMarks);
  const reopened = Schema.decodeSync(codec)(Schema.encodeSync(codec)(first));
  for (const [a, b] of [
    ["Air", "Pro"],
    ["", ""],
    ["Lab", "Lab"],
    ["東京", "Office"],
  ] as const) {
    expect(
      assignMachineMarks(reopened, [
        { ...air, label: b },
        { ...pro, label: a },
      ]),
    ).toBe(reopened);
  }
});

it("keeps custom marks through disconnection and changes just the explicitly changed machine kind", () => {
  const saved = { [pro.environmentId]: { letter: "Q", color: "rose", kind: "desktop" } } as const;
  const offline = assignMachineMarks(saved, [{ environmentId: pro.environmentId, label: "Air" }]);
  expect(offline).toBe(saved);
  const back = assignMachineMarks(offline, [air, pro]);
  expect(back[pro.environmentId]).toEqual({ letter: "Q", color: "rose", kind: "laptop" });
  expect(back[air.environmentId]?.letter).toBe("A");
});

it("allocates separate letters when two laptops are first discovered with one name", () => {
  const marks = assignMachineMarks({}, [pro, { ...air, label: pro.label }]);
  expect(marks[pro.environmentId]?.letter).not.toBe(marks[air.environmentId]?.letter);
});
