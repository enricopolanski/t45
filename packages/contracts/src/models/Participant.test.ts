import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";

import { AutomationId, authorizeAgent, canStartAutomation } from "./Automation.ts";
import { canEditRecords, canReadRecords } from "./Collection.ts";
import { authorityIds, hasCapability, membershipIds, resolveAuthority } from "./Participant.ts";
import {
  canEditWorkflow,
  canReviewStep,
  withStepFieldValue,
  STEP_REVIEW_CAPABILITY_ID,
} from "./Workflow.ts";
import { STEP_COMPLETION_CAPABILITY_ID } from "../resources/AgentTools.ts";

const person = { kind: "user", id: "reader", role: "member" } as const;
const parent = {
  kind: "agent",
  id: "reviewer",
  role: "member",
  capabilities: ["read", "review"],
} as const;
const child = { ...parent, id: "writer", role: "admin", capabilities: ["read", "edit"] } as const;

describe("delegated authority", () => {
  it("keeps the initiator and every intermediate participant when a program delegates again", () => {
    const actor = resolveAuthority([person, parent, child])!;
    assert.equal(actor.id, child.id);
    assert.deepEqual(authorityIds(actor), [person.id, parent.id, child.id]);
    assert.equal(actor.role, "member");
    assert.isTrue(hasCapability(actor, "read"));
    assert.isFalse(hasCapability(actor, "edit"));
    assert.isFalse(hasCapability(actor, "review"));
    assert.isTrue(hasCapability(actor, "review", "edit"));
  });

  it("requires a review grant throughout a delegation, independently of completion", () => {
    const reviewer = { ...child, capabilities: [STEP_REVIEW_CAPABILITY_ID] };
    const closer = { ...parent, capabilities: [STEP_COMPLETION_CAPABILITY_ID] };
    assert.isTrue(canReviewStep(person));
    assert.isTrue(canReviewStep(resolveAuthority([person])!, [{ author: person.id }]));
    assert.isFalse(canReviewStep(resolveAuthority([person, closer])!));
    assert.isFalse(canReviewStep(resolveAuthority([person, closer, reviewer])!));
    const delegated = resolveAuthority([person, reviewer])!;
    assert.isTrue(canReviewStep(delegated));
    assert.isFalse(hasCapability(delegated, STEP_COMPLETION_CAPABILITY_ID));
  });

  it("prevents a reviewer from accepting proposals by its own delegation, even through a field edit", () => {
    const grants = { capabilities: [STEP_REVIEW_CAPABILITY_ID] };
    const actor = resolveAuthority([person, { ...parent, ...grants }, { ...child, ...grants }])!;
    assert.isTrue(canReviewStep(actor, [{ author: "independent" }]));
    assert.isFalse(canReviewStep(actor, [{ author: "independent" }, { author: parent.id }]));
    assert.isFalse(canReviewStep(actor, [{ author: child.id }]));
    assert.isFalse(canReviewStep(actor, [{ author: person.id }]));
    const listing = {
      id: "listing",
      type: "records",
      label: "Listing",
      collectionId: "catalog",
      isReviewed: true,
    } as const;
    const proposals = [
      {
        id: "proposal",
        fieldKey: listing.id,
        author: parent.id,
        value: "article",
        whyYes: "Fits",
        whyNo: "",
        isDiscarded: false,
        createdAt: DateTime.makeUnsafe(0),
      },
    ];
    const step = { proposals, values: {} };
    assert.isNull(withStepFieldValue(actor, step, [listing], listing.id, ["other", "article"]));
    assert.deepEqual(withStepFieldValue(actor, step, [listing], listing.id, ["other"]), {
      listing: ["other"],
    });
    const text = { ...listing, type: "text" } as const;
    assert.isNull(withStepFieldValue(actor, step, [text], text.id, "article"));
  });

  it("requires review permission to erase a reviewed value by removing its row", () => {
    const fields = [
      {
        id: "quotes",
        type: "group",
        label: "Quotes",
        repeatable: true,
        fields: [{ id: "amount", type: "number", label: "Amount", isReviewed: true }],
      },
    ] as const;
    const step = { values: { quotes: ["record1", "record2"], "quotes.record1.amount": 4 } };
    const agent = resolveAuthority([person, child])!;
    assert.isNull(withStepFieldValue(agent, step, fields, "quotes", ["record2"]));
    assert.deepEqual(withStepFieldValue(agent, step, fields, "quotes", ["record1"]), {
      quotes: ["record1"],
      "quotes.record1.amount": 4,
    });
    assert.deepEqual(withStepFieldValue(person, step, fields, "quotes", ["record2"]), {
      quotes: ["record2"],
    });
  });

  it("checks a child automation against every caller's launch rights and ancestry", () => {
    const automation = { id: AutomationId.make("review"), isStartableByAgents: true };
    const agent = { status: "active", creatorUserId: child.id, isPublished: true } as const;
    const owner = { ...person, role: "admin" } as const;
    const actor = resolveAuthority([owner, child])!;
    assert.isTrue(canStartAutomation(actor, automation, agent));
    assert.isFalse(canStartAutomation(actor, automation, { ...agent, isPublished: false }));
    assert.isFalse(canStartAutomation(actor, { ...automation, isStartableByAgents: false }, agent));
    assert.isFalse(
      canStartAutomation({ ...actor, automationIds: [automation.id] }, automation, agent),
    );
    assert.isFalse(
      canStartAutomation(resolveAuthority([owner, parent, child])!, automation, agent),
    );
  });

  it("uses a separate automation membership across phase agents, even if the setting is relaxed", () => {
    const caller = resolveAuthority([person])!;
    const agent = { ...child, status: "active", creatorUserId: null, isPublished: true } as const;
    const automation = { id: AutomationId.make("review") };
    const shared = authorizeAgent(caller, agent, automation)!;
    const restricted = authorizeAgent(caller, agent, { ...automation, requiresMembership: true })!;
    const pinned = authorizeAgent(caller, agent, automation, true)!;
    const directory = { memberUserIds: [person.id] };
    assert.deepEqual(authorityIds(shared), [person.id, "automation:review", child.id]);
    assert.deepEqual(membershipIds(shared), [person.id, child.id]);
    assert.isTrue(canEditRecords(shared, directory));
    assert.isFalse(canEditRecords(restricted, directory));
    assert.isFalse(canEditRecords(pinned, directory));
    assert.isTrue(canEditRecords(pinned, { memberUserIds: [person.id, "automation:review"] }));
    const next = authorizeAgent(caller, { ...agent, ...parent }, automation, true)!;
    assert.isFalse(canEditRecords(next, { memberUserIds: [person.id, "automation:review"] }));
    assert.isTrue(
      canEditRecords(next, { memberUserIds: [person.id, "automation:review", parent.id] }),
    );
  });

  it("attributes a chart separately while enforcing the author's current grants", () => {
    const chart = {
      kind: "program",
      id: "chart:review",
      role: "member",
      grantsOf: "author",
    } as const;
    const actor = resolveAuthority([chart, person, child])!;
    assert.deepEqual(authorityIds(actor), ["chart:review", person.id, child.id]);
    assert.deepEqual(membershipIds(actor), [chart.grantsOf, person.id, child.id]);
    assert.isFalse(canEditRecords(actor, { memberUserIds: [person.id] }));
    assert.isTrue(canEditRecords(actor, { memberUserIds: [person.id, chart.grantsOf] }));
  });

  it("loses access when any participant leaves or loses their grant", () => {
    assert.isNull(resolveAuthority([]));
    assert.isNull(resolveAuthority([null, parent, child]));
    assert.isNull(resolveAuthority([person, null, child]));
    assert.isNull(resolveAuthority([person, parent, null]));
    const actor = resolveAuthority([person, parent, child])!;
    const records = { memberUserIds: [person.id, parent.id], isPublished: false };
    assert.isTrue(canEditRecords(actor, records));
    const revoked = { ...records, memberUserIds: [person.id] };
    assert.isFalse(canEditRecords(actor, revoked));
    assert.isFalse(canReadRecords(actor, revoked));
    assert.isTrue(canReadRecords(actor, { ...revoked, isPublished: true }));
  });

  it("checks each participant's own grants, including mixed admin, creator and editor rights", () => {
    const workflow = {
      id: "approval",
      name: "Approval",
      creatorUserId: person.id,
      editorUserIds: [parent.id],
      isArchived: false,
    };
    const actor = resolveAuthority([person, parent, child])!;
    assert.isTrue(canEditWorkflow(actor, workflow));
    assert.isFalse(canEditWorkflow(actor, { ...workflow, editorUserIds: [] }));
    const demoted = resolveAuthority([person, parent, { ...child, role: "member" }])!;
    assert.isFalse(canEditWorkflow(demoted, workflow));
  });
});
