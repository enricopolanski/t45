import { assert, describe, it } from "@effect/vitest";

import { allowsAdminsOnly, childGrant, type Grant, isPermitted, type Standing } from "./Grant.ts";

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

describe("admins' work", () => {
  const agent: Standing = {
    kind: "agent",
    id: "agent-1",
    role: "admin",
    isActive: true,
    capabilities: ["benchmarking"],
  };
  const operation = { allows: allowsAdminsOnly, capabilities: ["benchmarking"] };

  it("takes an automation that runs by itself only while it is an admin, whatever its agent is", () => {
    const automation = { kind: "automation", id: "automation-1", isActive: true } as const;
    assert.isTrue(isPermitted([{ ...automation, role: "admin" }, agent], operation));
    assert.isFalse(isPermitted([{ ...automation, role: "member" }, agent], operation));
  });
});
