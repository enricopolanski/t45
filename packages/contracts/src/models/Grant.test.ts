import { assert, describe, it } from "@effect/vitest";

import { childGrant, type Grant } from "./Grant.ts";

describe("childGrant", () => {
  const parent: Grant = {
    chain: [{ kind: "project", id: "project-1" }],
    scope: { projectId: "project-1", ticketId: "ticket-1" },
  };
  const program = { id: "automation-1", version: 2 };

  it("narrows a child's scope to what its host adds, never past its parent's", () => {
    assert.deepStrictEqual(childGrant(parent, program, null, { stepId: "step-1" }).scope, {
      projectId: "project-1",
      ticketId: "ticket-1",
      stepId: "step-1",
    });
    assert.deepStrictEqual(
      childGrant(parent, program, null, { projectId: "project-2", ticketId: "ticket-2" }).scope,
      parent.scope,
    );
    // Without a project a scope reaches no project's work: naming one would widen it.
    assert.deepStrictEqual(
      childGrant({ ...parent, scope: {} }, program, null, { projectId: "project-1" }).scope,
      {},
    );
  });
});
