import * as Schema from "effect/Schema";
import { Field } from "@t45/contracts/models/Field";
import { linearWorkflow, stepsOf } from "@t45/contracts/models/Workflow";
import { setStepEvents, stepBehavior } from "@t45/contracts/models/WorkflowChart";
import type { DraftField, DraftStep } from "./workflowLogic";
import { describe, expect, it } from "vite-plus/test";

import {
  cleanSteps,
  draftProblem,
  draftSteps,
  eventName,
  inputSourcesFor,
  retypeField,
  savedDraft,
  moveEntry,
  stepPath,
  updateStep,
  withOptions,
  withoutUnusedEvents,
  withSteps,
} from "./workflowLogic";

const encodeFields = Schema.encodeSync(Schema.Array(Field));

const step = (id: string, name: string, extra: Partial<DraftStep> = {}): DraftStep => ({
  id,
  name,
  instructions: "",
  fields: [],
  subSteps: [],
  ...extra,
});

describe("select fields", () => {
  it("trims select options", () => {
    const cleaned = cleanSteps([
      step("step001", "Check", {
        fields: [
          {
            id: "field01",
            label: "Outcome",
            type: "select",
            options: [" Approved ", "Declined"],
          },
          { id: "group01", label: "Notes", type: "text" },
        ],
      }),
    ]);
    expect(encodeFields(cleaned[0]?.fields ?? [])).toEqual([
      {
        id: "field01",
        label: "Outcome",
        type: "select",
        options: ["Approved", "Declined"],
      },
      { id: "group01", label: "Notes", type: "text" },
    ]);
  });

  it("keep an option's tone while it is retyped and drop it with the option", () => {
    const rating = {
      id: "field01",
      label: "Rating",
      type: "select",
      options: ["Good", "Bad"],
      tones: { Good: "positive", Bad: "negative" },
    } as const;
    expect(withOptions(rating, ["Great", "Bad"])).toMatchObject({
      tones: { Great: "positive", Bad: "negative" },
    });
    expect(withOptions(rating, ["Bad"])).toMatchObject({ tones: { Bad: "negative" } });
    expect(withOptions(rating, ["Okay"])).not.toHaveProperty("tones");
  });
});

describe("group fields", () => {
  const width: DraftField = { id: "width01", label: "Width", type: "number" as const };
  it("a group starts with a blank field, and its fields go when it becomes another type", () => {
    const group = retypeField({ id: "group01", label: "Variants", type: "text" }, "group");
    expect(group).toMatchObject({
      type: "group",
      fields: [expect.objectContaining({ type: "text" })],
      repeatable: false,
    });
    expect(
      retypeField({ ...group, type: "group", repeatable: true, fields: [width] }, "text"),
    ).toEqual({ id: "group01", label: "Variants", type: "text" });
  });
  it("cleans fields inside repeatable groups", () => {
    const cleaned = cleanSteps([
      step("step001", "Check", {
        fields: [
          {
            id: "group01",
            label: "Variants",
            type: "group",
            repeatable: true,
            fields: [{ ...width, label: " Width " }],
          },
          { id: "text001", label: "Notes", type: "text" },
        ],
      }),
    ]);
    expect(encodeFields(cleaned[0]?.fields ?? [])).toEqual([
      {
        id: "group01",
        label: "Variants",
        type: "group",
        repeatable: true,
        fields: [width],
      },
      { id: "text001", label: "Notes", type: "text" },
    ]);
  });
});

describe("cleanSteps", () => {
  it("trims names and field labels", () => {
    const cleaned = cleanSteps([
      step("file001", " File "),
      step("check01", "Check", {
        fields: [{ id: "total01", label: " Total ", type: "number" }],
      }),
    ]);
    expect(cleaned.map((entry) => entry.name)).toEqual(["File", "Check"]);
    expect(cleaned[1]?.fields[0]?.label).toBe("Total");
  });
});

describe("withSteps", () => {
  const saved = linearWorkflow(
    cleanSteps([
      step("collect", "Collect"),
      step("assess", "Assess", { subSteps: [step("visit01", "Visit"), step("report", "Report")] }),
      step("archive", "Archive"),
    ]),
  );

  it("adds, removes, moves and nests what the steps do", () => {
    const edited = [
      step("assess", "Assessment", {
        subSteps: [step("report", "Report"), step("survey", "Survey"), step("visit01", "Visit")],
      }),
      step("signoff", "Sign off", { subSteps: [step("lawyer", "Lawyer")] }),
      step("collect", "Collect"),
    ];
    const draft = withSteps(saved, edited);
    expect(draftSteps(draft)).toEqual(edited);
    expect(stepsOf(savedDraft(draft))).toEqual(cleanSteps(edited));
    // The chart is the one those steps make from nothing.
    expect(draft.chart).toEqual(linearWorkflow(cleanSteps(edited)).chart);
  });

  it("leaves the chart alone when only what a step shows changes", () => {
    const [collect, ...others] = draftSteps(saved);
    const draft = withSteps(saved, [{ ...collect!, name: "Gather" }, ...others]);
    expect(draft.chart).toBe(saved.chart);
    expect(savedDraft(withSteps(saved, draftSteps(saved)))).toEqual(saved);
  });
});

describe("a draft whose steps lead elsewhere than on", () => {
  const steps = cleanSteps([step("drafting", "Drafting"), step("reviewing", "Reviewing")]);
  const draft = {
    ...linearWorkflow(steps),
    events: { REJECT: { label: "Reject", isReasonRequired: true } },
  };
  const rejecting = {
    ...draft,
    chart: setStepEvents(draft.chart, "reviewing", { REJECT: { target: "#drafting" } })!,
  };

  it("keeps where its events lead as steps are added and moved, and saves as it stands", () => {
    const [drafting, reviewing] = draftSteps(rejecting);
    const edited = withSteps(rejecting, [drafting!, step("checking", "Checking"), reviewing!]);
    expect(stepBehavior(edited.chart, "reviewing").on).toEqual({ REJECT: { target: "#drafting" } });
    expect(draftProblem(edited)).toBeNull();
    const saved = savedDraft(edited);
    expect(saved.chart).toEqual(edited.chart);
    expect(saved.events).toEqual(edited.events);
    expect(saved.views.map(({ id }) => id)).toEqual(["drafting", "checking", "reviewing"]);
  });

  it("drops an event with the step it led to, which then no step takes", () => {
    const edited = withSteps(rejecting, [step("intake1", "Intake"), draftSteps(rejecting)[1]!]);
    expect(stepBehavior(edited.chart, "reviewing").on).toEqual({});
    expect(withoutUnusedEvents(edited).events).toEqual({});
  });

  it("names an event after its label, unlike any the workflow or its host has", () => {
    expect(eventName("Send back", {})).toBe("SEND_BACK");
    expect(eventName("Reject", draft.events)).toBe("REJECT_2");
    expect(eventName("Block", {})).toBe("BLOCK_2");
  });
});

describe("inputSourcesFor", () => {
  const total: DraftField = { id: "total01", label: "Total", type: "number" };
  const steps = [
    step("collect", "Collect", { fields: [total], subSteps: [step("scan01", "Scan")] }),
    step("assess", "Assess", {
      fields: [{ ...total, id: "score01" }],
      subSteps: [step("visit01", "Visit", { fields: [{ ...total, id: "notes01" }] })],
    }),
    step("archive", "Archive"),
  ];
  const sourcesOf = (id: string) =>
    inputSourcesFor(steps, id).map(({ input }) => `${input.stepId}.${input.fieldId}`);

  it("offers the fields of earlier steps and their sub-steps, never a sibling's", () => {
    expect(sourcesOf("collect")).toEqual([]);
    expect(sourcesOf("visit01")).toEqual(["collect.total01"]);
    expect(sourcesOf("archive")).toEqual(["collect.total01", "assess.score01", "visit01.notes01"]);
    expect(inputSourcesFor(steps, "archive")[2]?.label).toBe("Assess › Visit › Total");
  });
});

describe("moveEntry", () => {
  it("moves an entry within bounds", () => {
    expect(moveEntry(["step001", "b", "c"], 0, 1)).toEqual(["b", "step001", "c"]);
    expect(moveEntry(["step001", "b", "c"], 0, -1)).toEqual(["step001", "b", "c"]);
  });
});

describe("stepPath and updateStep", () => {
  const steps = [
    step("collect", "Collect"),
    step("assess", "Assess", {
      subSteps: [step("appraisal", "Appraisal", { subSteps: [step("visit", "Visit")] })],
    }),
  ];
  it("finds a sub-step at any depth, with the steps leading to it", () => {
    const found = stepPath(steps, "visit");
    expect(found?.map((entry) => entry.id)).toEqual(["assess", "appraisal", "visit"]);
    expect(stepPath(steps, "gone")).toBeNull();
  });
  it("replaces a sub-step at any depth", () => {
    const renamed = updateStep(steps, "visit", (entry) => ({ ...entry, name: "Site visit" }));
    expect(stepPath(renamed, "visit")?.at(-1)?.name).toBe("Site visit");
  });
});
