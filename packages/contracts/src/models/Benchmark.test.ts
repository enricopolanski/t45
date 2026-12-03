import { assert, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";

import { createReplayTicket, getReplayRecordKeys } from "./Benchmark.ts";
import {
  type StepDefinition,
  type Ticket,
  type WorkflowVersion,
  occupiedStep,
} from "./Workflow.ts";

it("creates the recorded step from its inputs when the ticket has already advanced", () => {
  const at = DateTime.makeUnsafe("2026-10-26T12:00:00.000Z");
  const definition: StepDefinition = {
    id: "intake",
    name: "Intake",
    instructions: "",
    fields: [
      { id: "review", label: "Review", type: "text", defaultValue: "Pending" },
      { id: "articles", label: "Articles", type: "records", collectionId: "article-list" },
    ],
    providedInputs: [{ field: { id: "quote", label: "Quote", type: "file" }, isRequired: true }],
    inputs: [],
    subSteps: [],
    automationIds: [],
  };
  const version: WorkflowVersion = {
    id: "version",
    workflowId: "workflow",
    number: 1,
    revision: 0,
    isFrozen: true,
    steps: [definition, { ...definition, id: "review", name: "Review" }],
  };
  const quote = "00000000-0000-4000-8000-000000000001.pdf";
  const ticket: Ticket = {
    id: "ticket",
    projectId: "project",
    workflowVersionId: version.id,
    title: "Supplier quote",
    description: "",
    status: { type: "open" },
    creatorUserId: null,
    createdAt: at,
    steps: [
      {
        id: "recorded-intake",
        stepDefinitionId: definition.id,
        parentStepId: null,
        status: { type: "completed", at },
        assignee: null,
        values: { quote, review: "Approved", articles: ["record-from-old-run"] },
        confirmedReviewRows: ["old-review"],
      },
      {
        id: "later-review",
        stepDefinitionId: "review",
        parentStepId: null,
        status: { type: "working", at },
        assignee: null,
        values: {},
      },
    ],
  };

  const replay = createReplayTicket(ticket, version, "recorded-intake")!;
  assert.equal(occupiedStep(replay)?.id, "recorded-intake");
  assert.equal(occupiedStep(replay)?.status.type, "working");
  assert.deepEqual(occupiedStep(replay)?.values, { quote, review: "Pending" });
  assert.isUndefined(occupiedStep(replay)?.confirmedReviewRows);
  assert.equal(getReplayRecordKeys(replay, version).get("article-list")?.size, 0);
  assert.lengthOf(replay.steps, 1);
  assert.equal(occupiedStep(ticket)?.id, "later-review");
});
