import { assert, describe, it } from "@effect/vitest";

import { canEdit, canSee } from "./Agent.ts";
import { permissionsOf } from "./Permission.ts";

const creator = { id: "actor-ana", permissions: permissionsOf("member") };
const other = { id: "actor-ben", permissions: permissionsOf("member") };
const manager = { id: "actor-admin", permissions: permissionsOf("admin") };
const privateAgent = { creatorUserId: creator.id, isPublished: false };
const publishedAgent = { ...privateAgent, isPublished: true };
const builtInAgent = { creatorUserId: null, isPublished: true };

describe("an agent", () => {
  it("is visible to its creator alone while private, and to everyone once published", () => {
    assert.isTrue(canSee(privateAgent, creator.id));
    assert.isFalse(canSee(privateAgent, other.id));
    assert.isFalse(canSee(privateAgent, manager.id));
    assert.isTrue(canSee(publishedAgent, other.id));
    assert.isTrue(canSee(builtInAgent, other.id));
  });

  it("can be edited by its creator, by managers once published, and never when built-in", () => {
    assert.isTrue(canEdit(privateAgent, creator));
    assert.isFalse(canEdit(privateAgent, manager));
    assert.isFalse(canEdit(privateAgent, other));
    assert.isTrue(canEdit(publishedAgent, creator));
    assert.isTrue(canEdit(publishedAgent, manager));
    assert.isFalse(canEdit(publishedAgent, other));
    assert.isFalse(canEdit(builtInAgent, manager));
  });
});
