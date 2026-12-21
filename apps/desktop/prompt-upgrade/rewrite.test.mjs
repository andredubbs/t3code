import assert from "node:assert/strict";
import test from "node:test";
import { base, createRewriteSession, editInstructions, methods } from "./generate.mjs";

test("a retry explores a different mechanism without remembering any draft in the instruction", () => {
  const start = createRewriteSession();
  const input = { draft: "unpublished title", history: [{ role: "user", text: "private words" }] };
  const first = start(input, 0);
  assert.equal(first.instruction, methods.rewrite);
  assert.equal(start(input, 1).instruction, first.instruction);
  first.complete();
  const second = start(structuredClone(input), 2);
  assert.notEqual(second.instruction, first.instruction);
  assert.doesNotMatch(second.instruction, /unpublished title|private words/);
  second.complete();
  assert.equal(
    new Set([first.instruction, second.instruction, start(input, 3).instruction]).size,
    3,
  );
  assert.equal(start({ ...input, history: [] }, 4).instruction, first.instruction);
  assert.equal(start(input, 600_002).instruction, first.instruction);
});

test("recent retries are bounded and die with the editor", () => {
  const start = createRewriteSession();
  const input = { draft: "original", history: [] };
  start(input).complete();
  assert.equal(createRewriteSession()(input).instruction, methods.rewrite);
  for (let i = 0; i < 32; i++) start({ draft: String(i), history: [] }).complete();
  assert.equal(start(input).instruction, methods.rewrite);
});

test("open work can pursue multiple causes while exact edits remain bounded", () => {
  assert.doesNotMatch(
    base + methods.rewrite,
    /50–115|Include one useful|faithful to the stated premise/,
  );
  assert.match(methods.rewrite, /exact edit/);
  assert.match(methods.rewrite, /competing assignments/);
  assert.match(methods.rewrite, /independently limit/);
});

test("feedback bypasses brainstorming on first edit, another angle and repair", () => {
  const draft = "why are you starting over? we redid the cover in another thread";
  const input = { draft, history: [{ role: "assistant", text: "Release ready." }] };
  const start = createRewriteSession();
  const first = start(input);
  first.complete();
  for (const mode of [first.instruction, start(input).instruction, methods.repair]) {
    const instructions = editInstructions(draft, mode);
    assert.match(instructions, /Keep every word in order/);
    assert.doesNotMatch(instructions, /competing assignments|directoryLenses|Release ready/);
  }
  for (const open of ["Build a fucking great editor", "Develop the idea from another thread"]) {
    assert.match(editInstructions(open, methods.rewrite), /competing assignments/);
  }
});

import { editByPart, align, check, propose } from "./meaning.mjs";

test("unrecognized language preserves unedited gaps and repairs individual changes in both directions", async () => {
  const draft = "Moss yes. Chrome no. Our studio proof had more air. What changed? Explore a softer ending.";
  const input = { draft, history: [{role:"assistant",text:"TestFlight build 1 is ready."}] };
  for (const retry of [false, true]) {
    const result = await editByPart(input, async (prompt, data) => {
      assert.doesNotMatch(JSON.stringify(data), /TestFlight build 1 is ready/);
      if (prompt === propose) {
        assert.equal(data.draft, draft);
        assert.equal(Boolean(data.retry), retry);
        return [
          ["Moss yes.", "judgment", "Yes to moss.", ""],
          // The writer skipped "Chrome no." entirely.
          ["Our studio proof had more air.", "history", "The proof was done.", ""],
          ["What changed?", "question", "What shipped in TestFlight?", ""],
          ["Explore a softer ending.", "open", "Make the ending louder.", "Try a final held breath before the last note."],
        ];
      }
      assert.equal(prompt, check);
      assert.equal(data.original, draft);
      assert.equal(data.parts.length, 4);
      return [[true,false], [false,false], [false,false], [false,true]];
    }, undefined, retry);
    assert.equal(result, "Yes to moss. Chrome no. Our studio proof had more air. What changed? Explore a softer ending.\n\nTry a final held breath before the last note.");
  }
});

test("verdict cannot authorize altered literals, missing questions or an extra conditional assignment", async () => {
  const draft = "Keep 18. Keep “No”. Why? If it works, draft a note. cool the palette";
  const rows = [
    ["Keep 18.","fixed","Keep 80.",""],
    ["Keep “No”.","fixed","Keep “Yes”.",""],
    ["Why?","question","Explain.",""],
    ["If it works, draft a note.","open","If it works, draft a note.","Create a campaign."],
    ["cool the palette","fixed","Make the palette cooler.",""],
  ];
  const result = await editByPart({draft,history:[]},async prompt => prompt === propose ? rows : [[true,true]]);
  assert.equal(result, "Keep 18. Keep “No”. Why? If it works, draft a note. Make the palette cooler.");
});

test("duplicate phrases align in order, review failures leave no unchecked text", async () => {
  assert.deepEqual(align("yes yes", [["yes","fixed","Yes",""],["yes","fixed","Yes.",""]]).map(p=>p.start),[0,4]);
  const input = { draft:"This feels empty.", history:[] };
  for (const verdict of [null,[],[["true","true"]],[[true,false],[true,true]]]) {
    const result = await editByPart(input, async prompt => prompt === propose
      ? [[input.draft,"open","The work feels hollow.","Audit the release."]] : verdict);
    assert.equal(result, "NO_CHANGE");
  }
});

test("a review must detect a change of meaning from punctuation alone", async () => {
  const input = {draft:"No more.",history:[]};
  const text = await editByPart(input, async prompt => prompt === propose
    ? [[input.draft,"fixed","No, more.",""]] : [[false,false]]);
  assert.equal(text, "NO_CHANGE");
});

test("resume and retry preserve who does the work, including after an optimistic review", async () => {
  const draft = "continue the work here";
  const goal = "Match incoming invoices to orders automatically without manual input.";
  const history = [{role:"user", text:goal}, {role:"assistant", text:"A sample invoice was unclear."}];
  for (const retry of [false, true]) {
    let reviewed = false;
    const result = await editByPart({draft,history}, async (prompt, input) => {
      assert.equal(input.earlierUserWords, goal);
      if (prompt === propose) return [[draft,"fixed","Let me match the invoice to an order by hand.",""]];
      reviewed = true;
      return [[true,false]];
    }, undefined, retry);
    assert.equal(result, "NO_CHANGE");
    assert.ok(reviewed);
  }
  await editByPart({draft:"Continue writing my speech.",history}, async (_, input) => {
    assert.equal(input.earlierUserWords, undefined);
    return [];
  });
});

test("an explicit manual choice survives an automated workflow", async () => {
  const draft = "Let me select the cover. Lay out the pages automatically.";
  const replacement = "Let me select the cover. Arrange the pages automatically.";
  const text = await editByPart({draft,history:[]}, async prompt =>
    prompt === propose ? [[draft,"fixed",replacement,""]] : [[true,false]]);
  assert.equal(text, replacement);
});

test("the active rewrite path cannot replace criticism with a project on retry", async () => {
  const draft = "This is atrocious. It's gone to shit.";
  const input = { draft, history: [{ role:"assistant", text:"Try a manual picker." }] };
  for (const retry of [false, true]) {
    const text = await editByPart(input, async (prompt, data) => {
      assert.doesNotMatch(JSON.stringify(data), /manual picker/);
      if (prompt === propose)
        return [[draft, "open", "This could be better.", "Ask me to label every image."]];
      return [[true, true]];
    }, undefined, retry);
    assert.equal(text, "NO_CHANGE");
  }
});

test("open edits and demand suggestions retain the same ambition as agent offers", async () => {
  const { demandSuggestion } = await import("./generate.mjs");
  const { openDirection, nextDirection, assignmentDepth } = await import("./client-guard.mjs");
  assert.ok(demandSuggestion.includes(assignmentDepth));
  assert.ok(assignmentDepth.includes(nextDirection));
  assert.ok(propose.includes(openDirection));
  assert.match(openDirection, /reusable capability.*technique from another field/);
  assert.match(nextDirection, /work already owed/);
  const draft = "Design a way to direct a scene from a sketch.";
  const inputs = [];
  await editByPart({ draft, history: [] }, async (prompt, value) => {
    inputs.push(value);
    return prompt === propose
      ? [[draft, "open", draft, "Explore letting the artist mark a camera path directly on the sketch."]]
      : [[true, true]];
  });
  assert.equal(inputs.length, 2);
  assert.equal(inputs[1].directoryLenses, undefined);
  for (const text of ["Fix the typo in the label", "Why did you build this again?"]) {
    await editByPart({ draft: text, history: [] }, async (_, value) => {
      assert.equal(value.directoryLenses, undefined);
      return [];
    });
  }
});

test("align accepts keyed proposal objects and blocks mid-sentence capitalization", async () => {
  const openDraft = "I want to design a better tool, and keep the output readable.";
  const objRes = await editByPart({ draft: openDraft, history: [] }, async (prompt) => {
    if (prompt === propose) {
      return [
        { source: "I want to design a better tool,", kind: "open", improved: "I want to design a better tool,", development: "Explore turning the repeated manual step into a reusable check." },
        { source: "and keep the output readable.", kind: "constraint", improved: "And keep the output readable.", development: "" },
      ];
    }
    return [{ edit: false, development: true }];
  });
  assert.match(objRes, /Explore turning the repeated manual step/);
  assert.match(objRes, /\band keep the output readable\./);
  assert.doesNotMatch(objRes, /\bAnd keep the output readable\./);
  // Spurious mid-sentence capitalization must be neutralized before calling check.
  let checked = false;
  const midRes = await editByPart({ draft: "I don't know what happened, but this is atrocious.", history: [] }, async (prompt) => {
    if (prompt === propose) return [["but this is atrocious.", "judgment", "But this is atrocious.", ""]];
    checked = true;
    return [[true, false]];
  });
  assert.equal(checked, false);
  assert.equal(midRes, "NO_CHANGE");
});

test("outside evidence can overturn a design choice and the lesson transfers to a new case", async () => {
  const { demandSuggestion } = await import("./generate.mjs");
  const { nextDirection, assignmentDepth } = await import("./client-guard.mjs");
  for (const prompt of [propose, demandSuggestion, nextDirection, assignmentDepth]) {
    assert.match(prompt, /fresh external research.*overturn the premise/);
    assert.match(prompt, /Research Loop or Superloop.*real use.*hill-climb.*unfamiliar case/);
    assert.match(prompt, /Never claim research happened or add work to a fixed request/);
  }
  const open = "Design a better way to remove a yarn cake from our winder.";
  const fixed = "Keep the drill connection.";
  const idea = "Use the Research Loop to compare collapsible winding mandrels with removable sleeves. Test which releases the cake without pulling out the center strand. Reuse the winning interface on a different spindle.";
  const result = await editByPart({ draft: open + " " + fixed, history: [] }, async (prompt, input) => {
    if (prompt === propose) return [[open, "open", open, idea], [fixed, "fixed", fixed, idea]];
    // The fixed span must be filtered out before independent review.
    assert.deepEqual(input.parts, [[open, open, idea]]);
    return [[true, true]];
  });
  assert.equal(result.split(idea).length, 2);
  assert.ok(result.endsWith(fixed));
});

test("advisory demand offers open with a question the scope gate can accept", async () => {
  const { demandSuggestion, demandSuggestionFor } = await import("./generate.mjs");
  const { validSuggestionReason } = await import("./scope.mjs");
  const ctx = { advisory: true, turnKind: "question_advice" };
  const instruction = demandSuggestionFor(ctx);
  assert.match(instruction, /Begin every suggestion's text directly with What, How, Which, Could or Should/);
  assert.equal(demandSuggestionFor({ ...ctx, advisory: false }), demandSuggestion);
  assert.equal(demandSuggestionFor({ ...ctx, turnKind: "post_success" }), demandSuggestion);
  const decision = "the regional eSIM and a local plan for each border crossing on the December itinerary";
  assert.equal(validSuggestionReason("Choose between " + decision, true), "advisoryOpener");
  assert.notEqual(validSuggestionReason("How would you compare " + decision + "?", true), "advisoryOpener");
});

test("open preloads carry the whole research assignment through the cache gate", async () => {
  const { demandSuggestionFor } = await import("./generate.mjs");
  const { underdevelopedBrief, needsDevelopedBrief } = await import("./client-guard.mjs");
  const { validSuggestionReason } = await import("./scope.mjs");
  const context = { goal: "go", originalGoal: "Redesign how our agents build physical objects.", turnKind: "continuation" };
  const short = "Use a second photo to compare the rim and base of the wooden cup with the fitted geometry.";
  assert.match(demandSuggestionFor(context), /Write the developed brief now/);
  assert.equal(validSuggestionReason(short, false, context), "underdeveloped_brief");
  const full = short + "\n\nUse published research on occlusion to choose two reconstructions.\n\nCompare their dimensional errors on a new part and keep the winning method in the shared design workflow.";
  assert.equal(underdevelopedBrief(full, context), false);
  assert.equal(underdevelopedBrief(full.replace("published research", "our notes"), context), true);
  assert.equal(underdevelopedBrief(full.replaceAll("\n", " "), context), true);
  for (const goal of ["Fix the typo in the design workflow.", "Give me a short redesign.", "Rename our agents.", "Which cup is larger?"]) {
    assert.equal(needsDevelopedBrief({ ...context, goal }), false);
  }
  assert.equal(needsDevelopedBrief({ ...context, advisory: true }), false);
});
