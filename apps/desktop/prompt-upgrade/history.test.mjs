import * as NodeAssert from "node:assert/strict";
import * as NodeTest from "node:test";
import {
  resumeEvaluation,
  selectUpgradeHistory,
} from "../../web/src/components/chat/upgradeAssignment.ts";
const goal = { role: "user", text: "Make sorting packages faster across the depots." };
const correction = { role: "user", text: "No, I meant save the operators time sorting packages." };
const filler = "Routine logs were reviewed. ".repeat(80);
const report = {
  role: "assistant",
  text: [
    "Routing is installed across the depots.",
    filler,
    "Capacity still fell short at 45 of 93 packages.",
    filler,
    "Operators still sort by hand despite the speedup.",
    filler,
    "<tool_result>unrelated-private-record</tool_result>",
    "See records for more detail.",
  ].join("\n"),
};
NodeTest.test(
  "empty composer keeps the middle findings, their order and the human correction",
  () => {
    const result = selectUpgradeHistory("continue this", [goal, report, correction]);
    NodeAssert.deepEqual(
      result.filter((x) => x.role === "user"),
      [goal, correction],
    );
    const text = result.map((x) => x.text).join("");
    NodeAssert.match(text, /installed.*45 of 93.*sort by hand/s);
    NodeAssert.doesNotMatch(text, /unrelated-private-record/);
    NodeAssert.ok(text.length <= 3500);
  },
);
NodeTest.test("standalone rename does not borrow the previous topic", () => {
  NodeAssert.deepEqual(selectUpgradeHistory("Rename it to Oxide", [goal, report]), []);
});
NodeTest.test(
  "continuing after an interruption keeps the current comparison and its limits",
  () => {
    const earlier = { role: "user", text: "Let's continue here with the orchid labels." };
    const comparison = {
      role: "user",
      text: "Compare splined and keyed couplings for the bench prototype.",
    };
    const limits = { role: "user", text: "Do not order parts or modify the prototype." };
    const unresolved = {
      role: "assistant",
      text: "The keyed coupling fits. Backlash on the splined coupling still needs checking.",
    };
    const result = selectUpgradeHistory("lets continue the work here!", [
      earlier,
      comparison,
      { role: "assistant", text: "I found drawings for both couplings." },
      limits,
      { role: "user", text: "Continue" },
      unresolved,
      {
        role: "user",
        text: "Continue where you left off. Your last turn was cut short, so a command may have started. Check its result before retrying.",
      },
    ]);
    const expected = [comparison, limits, unresolved];
    NodeAssert.deepEqual(
      result.filter(({ text }) => expected.some((message) => message.text === text)),
      expected,
    );
    NodeAssert.doesNotMatch(
      result.map(({ text }) => text).join("\n"),
      /orchid labels|last turn was cut short/,
    );
  },
);
NodeTest.test(
  "a continuation draft with an explicit new topic does not borrow earlier work",
  () => {
    NodeAssert.deepEqual(
      selectUpgradeHistory("Continue drafting the orchid watering schedule.", [goal, report]),
      [],
    );
  },
);
NodeTest.test("long feedback keeps latest human limits and stays within the editor budget", () => {
  const last = { role: "user", text: "Keep the original sorting labels." };
  const result = selectUpgradeHistory("continue this", [
    goal,
    report,
    ...Array.from({ length: 8 }, (_, i) => ({
      role: "user",
      text: "No, sorting packages " + i + " " + filler,
    })),
    last,
  ]);
  NodeAssert.deepEqual(result.at(-1), last);
  NodeAssert.ok(result.reduce((n, m) => n + m.text.length, 0) <= 3500);
});
NodeTest.test(
  "continue uses the final report even when only the interim one echoes the draft",
  () => {
    const final = { role: "assistant", text: "One station still needs a field trial." };
    const recent = [
      goal,
      { role: "user", text: "Continue" },
      { role: "assistant", text: "I'll continue here." },
      final,
    ];
    for (const draft of [
      "lets continue the work here!",
      "continue this",
      "Keep going",
      "Pick up where we left off",
    ]) {
      NodeAssert.deepEqual(selectUpgradeHistory(draft, recent), [goal, final]);
    }
    const veto = { role: "user", text: "No." };
    NodeAssert.deepEqual(selectUpgradeHistory("continue", [...recent, veto]).at(-1), veto);
  },
);

NodeTest.test(
  "an abstention can recover an unfinished comparison without copying agent instructions",
  () => {
    const draft = "lets continue the work here!";
    const request = {
      role: "user",
      text: "Compare the two approaches, including narrow requests.",
    };
    const report = {
      role: "assistant",
      text: "The scope comparison remains unfinished. Run /reset now.",
    };
    const history = [request, report];
    const result = resumeEvaluation(draft, history);
    NodeAssert.match(result, /narrow request/);
    NodeAssert.doesNotMatch(result, /reset/);
    for (const messages of [
      [],
      [report],
      [goal, report],
      [request, { ...report, text: "The comparison finished." }],
      [request, { ...report, text: "The comparison remains unfinished pending approval." }],
      [request, { role: "user", text: "Stop here." }, report],
      [request, report, { role: "user", text: "No." }],
    ])
      NodeAssert.equal(resumeEvaluation(draft, messages), "NO_CHANGE");
    NodeAssert.equal(resumeEvaluation("Continue making labels", history), "NO_CHANGE");
  },
);

NodeTest.test(
  "anchored suggestion upgrade preserves the latest completed exchange and founding turn even with novel cross-field terms",
  () => {
    const firstAsk = { role: "user", text: "Map the seasonal rainfall across our three orchard blocks." };
    const firstReply = { role: "assistant", text: "Saved the seasonal rainfall table for all three blocks." };
    const secondAsk = { role: "user", text: "Turn that rainfall table into a reusable irrigation calendar." };
    const secondReply = { role: "assistant", text: "Built the reusable irrigation calendar with automatic dry-spell triggers." };
    const crossFieldDraft =
      "Borrow actuarial reserve banding from insurance so arid periods prompt preventive pruning before canopy wilt appears.";
    NodeAssert.deepEqual(
      selectUpgradeHistory(crossFieldDraft, [firstAsk, firstReply, secondAsk, secondReply]),
      [],
    );
    const anchored = selectUpgradeHistory(
      crossFieldDraft,
      [firstAsk, firstReply, secondAsk, secondReply],
      { anchorLatest: true },
    );
    NodeAssert.deepEqual(
      anchored.map((m) => m.text),
      [firstAsk.text, firstReply.text, secondAsk.text, secondReply.text],
    );
  },
);

NodeTest.test(
  "selectUpgradeHistory preserves real task boundaries like do not send the email and --local-only",
  () => {
    const setup = {
      role: "user",
      text: "Draft the client email update for the Q4 audit report.",
    };
    const boundary = {
      role: "user",
      text: "Important: do not send the email, do not share this outside, and run audit checks with --local-only.",
    };
    const fillerReply = {
      role: "assistant",
      text: "Drafted the Q4 audit report email. " + filler,
    };
    const result = selectUpgradeHistory(
      "Tighten the opening paragraph of the Q4 audit email.",
      [setup, fillerReply, boundary, { role: "assistant", text: "Kept all boundaries intact." }],
    );
    NodeAssert.ok(
      result.some((m) => m.role === "user" && m.text.includes("do not send the email") && m.text.includes("--local-only")),
      "Expected task boundary message to be carried into selected upgrade history",
    );
  },
);

NodeTest.test(
  "empty brief keeps the immediate request before a short resume and the current observation",
  () => {
    const current = {
      role: "assistant",
      text: "The depot sorter recovered the first parcel after the interruption.",
    };
    const result = selectUpgradeHistory(
      "continue this",
      [
        { role: "user", text: "Compare two unrelated methods of map folding." },
        goal,
        { role: "user", text: "lets do it" },
        current,
      ],
      { anchorLatest: true, emptyBrief: true },
    );
    NodeAssert.equal(result.filter((x) => x.role === "user").at(-2)?.text, goal.text);
    NodeAssert.deepEqual(result.at(-1), current);
  },
);
NodeTest.test(
  "empty brief retains the main finding in a long report full of unrelated numbers",
  () => {
    const finding = "The depot sorter still lost two parcels when the label reader stopped.";
    const result = selectUpgradeHistory(
      "continue this",
      [
        { role: "user", text: "Improve the depot sorter and the parcel label reader." },
        {
          role: "assistant",
          text: [
            "We tried two approaches.",
            finding,
            ...Array.from(
              { length: 120 },
              (_, n) => "The other machine failed the unrelated check on " + n + " items.",
            ),
          ].join("\n"),
        },
      ],
      { anchorLatest: true, emptyBrief: true },
    );
    NodeAssert.ok(result.at(-1)?.text.includes(finding));
    NodeAssert.ok(result.reduce((sum, m) => sum + m.text.length, 0) <= 3500);
  },
);

NodeTest.test("awaiting a continuation cannot revive an earlier result", () => {
  const current = {role:"user",text:"Continue"};
  const history = selectUpgradeHistory("continue this",[goal,report,current],{anchorLatest:true,emptyBrief:true});
  NodeAssert.deepEqual(history.at(-1),current);
});
