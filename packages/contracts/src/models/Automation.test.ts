import { assert, describe, it } from "@effect/vitest";

import { canRun } from "./Automation.ts";
import { permissionsOf } from "./Permission.ts";

const manager = { id: "actor-ana", permissions: permissionsOf("admin") };
const member = { id: "actor-ana", permissions: permissionsOf("member") };
const agent = { status: "active", creatorUserId: "actor-ben", isPublished: true } as const;

describe("running an automation", () => {
  it("requires the automations.manage permission", () => {
    assert.isTrue(canRun(manager, agent));
    assert.isFalse(canRun(member, agent));
  });

  it("takes an active agent that is theirs to see", () => {
    assert.isFalse(canRun(manager, null));
    assert.isFalse(canRun(manager, { ...agent, status: "archived" }));
    assert.isFalse(canRun(manager, { ...agent, isPublished: false }));
    assert.isTrue(canRun(manager, { ...agent, isPublished: false, creatorUserId: manager.id }));
  });
});
