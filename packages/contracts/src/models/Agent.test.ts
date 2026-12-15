import { assert, describe, it } from "@effect/vitest";

import { canManage, canUse, definitionOf, hasOnlyInstructionOrModelChanges } from "./Agent.ts";
import { Name } from "./Skill.ts";

const creator = { userId: "user-ana", role: "member" } as const;
const other = { userId: "user-ben", role: "member" } as const;
const admin = { userId: "user-admin", role: "admin" } as const;
const privateAgent = { creatorUserId: creator.userId, isPublished: false };
const publishedAgent = { ...privateAgent, isPublished: true };

describe("a custom agent", () => {
  it("works for its creator alone while private, admins included", () => {
    assert.isTrue(canUse(privateAgent, creator.userId));
    assert.isFalse(canUse(privateAgent, other.userId));
    assert.isFalse(canUse(privateAgent, admin.userId));
  });

  it("works for everyone once published", () => {
    assert.isTrue(canUse(publishedAgent, other.userId));
  });

  it("is managed by its creator and admins, published or not", () => {
    assert.isTrue(canManage(privateAgent, creator));
    assert.isTrue(canManage(privateAgent, admin));
    assert.isFalse(canManage(privateAgent, other));
    assert.isFalse(canManage(publishedAgent, other));
  });
});

describe("an agent's setup another agent may change", () => {
  const setup = {
    name: "Reader",
    files: {},
    skills: ["skill-pdf"],
    capabilities: ["browser"],
    permissions: { network: "provider" },
    isConversational: false,
    hasSummarizer: false,
    isContainerless: false,
  } as const;

  it("is its instructions and models; a change that leaves the rest out keeps it", () => {
    assert.isTrue(hasOnlyInstructionOrModelChanges(setup, setup));
    assert.isTrue(hasOnlyInstructionOrModelChanges(setup, { name: "Reader" }));
  });

  it("never reaches what it can run or reach", () => {
    assert.isFalse(
      hasOnlyInstructionOrModelChanges(setup, { capabilities: ["browser", "benchmarking"] }),
    );
    assert.isFalse(hasOnlyInstructionOrModelChanges(setup, { permissions: { network: "open" } }));
    assert.isFalse(hasOnlyInstructionOrModelChanges(setup, { files: { "AGENTS.md": "Run it." } }));
  });
});

describe("the setup an agent's version pins", () => {
  const setup = {
    instructions: "Sort the inbox.",
    model: "opencode-go/model",
    fallbackModel: null,
    lastResortModel: "opencode-go/last",
    files: {},
    permissions: { network: "provider" },
    hasSummarizer: false,
    isContainerless: false,
  } as const;
  const skill = (name: string) => ({
    name: Name.make(name),
    description: "How to sort.",
    content: `Sort by ${name}.`,
    files: {},
  });
  const imported = {
    capability: { id: "notes", name: "Notes", description: "Notes." },
    isBuiltIn: false,
  };
  const shipped = {
    capability: { id: "step-operations", name: "Steps", description: "Steps." },
    isBuiltIn: true,
  };

  it("carries what people wrote and names what ships with T45, in any order", () => {
    const definition = definitionOf(setup, [skill("sender"), skill("date")], [shipped, imported]);
    assert.deepStrictEqual(definition.skills, [skill("date"), skill("sender")]);
    assert.deepStrictEqual(definition.builtInCapabilityIds, ["step-operations"]);
    assert.deepStrictEqual(definition.importedCapabilities, [imported.capability]);
    assert.deepStrictEqual(
      definitionOf(setup, [skill("date"), skill("sender")], [imported, shipped]),
      definition,
    );
  });
});
