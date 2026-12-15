import { assert, describe, it } from "@effect/vitest";

import * as DateTime from "effect/DateTime";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import {
  AutomationId,
  canRun,
  findRunRefusal,
  formatHandoff,
  hasOnlyPromptChanges,
  isMissed,
  checkSponsor,
  nextRunAt,
  runText,
  compareSchedules,
  hideWebhookToken,
  splitHandoff,
} from "./Automation.ts";
import { checkValue, ValueSchema } from "./ValueSchema.ts";

const admin = { id: "user-ana", role: "admin" } as const;
const agent = { status: "active", creatorUserId: "user-ben", isPublished: true } as const;

describe("running an automation", () => {
  it("takes an admin", () => {
    assert.isTrue(canRun(admin, agent));
    assert.isFalse(canRun({ ...admin, role: "member" }, agent));
  });

  it("takes an active agent that is theirs to use", () => {
    assert.isFalse(canRun(admin, null));
    assert.isFalse(canRun(admin, { ...agent, status: "archived" }));
    assert.isFalse(canRun(admin, { ...agent, isPublished: false }));
    assert.isTrue(canRun(admin, { ...agent, isPublished: false, creatorUserId: admin.id }));
  });

  it("is refused with why: its agent first, then who runs it, then their use of the agent", () => {
    const member = { ...admin, role: "member" } as const;
    const archived = { ...agent, status: "archived" } as const;
    const privateAgent = { ...agent, isPublished: false };
    assert.isNull(findRunRefusal(admin, agent));
    // No one runs an archived agent's automation, whoever they are.
    assert.equal(findRunRefusal(admin, null), "agent_archived");
    assert.equal(findRunRefusal(member, archived), "agent_archived");
    assert.equal(findRunRefusal(null, archived), "agent_archived");
    assert.equal(findRunRefusal(member, privateAgent), "not_admin");
    // A person no longer found is no admin.
    assert.equal(findRunRefusal(null, agent), "not_admin");
    assert.equal(findRunRefusal(admin, privateAgent), "agent_unavailable");
  });
});

describe("an automation's settings an agent may change", () => {
  const saved = {
    title: "Read offers",
    agentId: "agent-reader",
    firstPhaseTitle: "Read",
    nextPhases: [{ title: "Record", agentId: "agent-recorder", prompt: "Record the items." }],
    isStartableByAgents: false,
  };

  it("are its phases' prompts", () => {
    assert.isTrue(
      hasOnlyPromptChanges(saved, {
        ...saved,
        nextPhases: [{ ...saved.nextPhases[0]!, prompt: "Record every item." }],
      }),
    );
  });

  it("leave its agents, phases and schedule as they are", () => {
    assert.isFalse(hasOnlyPromptChanges(saved, { ...saved, agentId: "agent-other" }));
    assert.isFalse(
      hasOnlyPromptChanges(saved, {
        ...saved,
        nextPhases: [{ ...saved.nextPhases[0]!, agentId: "agent-other" }],
      }),
    );
    assert.isFalse(hasOnlyPromptChanges(saved, { ...saved, nextPhases: [] }));
    assert.isFalse(hasOnlyPromptChanges(saved, { ...saved, isStartableByAgents: true }));
    assert.isFalse(hasOnlyPromptChanges(saved, { ...saved, resultSchema: { type: "object" } }));
    assert.isFalse(
      hasOnlyPromptChanges(saved, { ...saved, runQueue: { name: "imports", maxRuns: 3 } }),
    );
    assert.isFalse(
      hasOnlyPromptChanges(saved, {
        ...saved,
        schedule: { type: "interval", everyMs: 3_600_000 },
      }),
    );
  });
});

describe("a later phase's handoff", () => {
  it("parts from the input it ends, to be replaced", () => {
    const handoff = { title: "Supplier docs", phase: 1, answer: "Known supplier.\n\nRate: 12%" };
    const recorded = `Read the offer.\n\n${formatHandoff(handoff)}`;
    assert.deepStrictEqual(splitHandoff(recorded), { input: "Read the offer.", handoff });
    assert.deepStrictEqual(splitHandoff("Read the offer."), {
      input: "Read the offer.",
      handoff: null,
    });
  });
});

describe("a schedule's next run", () => {
  const at = (iso: string) => DateTime.makeUnsafe(iso);
  const iso = (time: DateTime.Utc | null) => (time === null ? null : DateTime.formatIso(time));
  const weekdays = {
    type: "daily",
    timeOfDay: "09:00",
    timeZone: "Europe/Berlin",
    weekdays: [1, 2, 3, 4, 5],
  } as const;

  it("comes an interval after the last", () => {
    const every = { type: "interval", everyMs: 30 * 60_000 } as const;
    assert.equal(iso(nextRunAt(every, at("2026-11-30T10:00:00Z"))), "2026-11-30T10:30:00.000Z");
  });

  it("comes at the time of day on the next chosen day, on the schedule's clock", () => {
    // Monday 07:59 UTC is 08:59 in Berlin.
    assert.equal(iso(nextRunAt(weekdays, at("2026-11-30T07:59:00Z"))), "2026-11-30T08:00:00.000Z");
    // Friday after nine waits for Monday.
    assert.equal(iso(nextRunAt(weekdays, at("2026-12-04T08:00:00Z"))), "2026-12-07T08:00:00.000Z");
  });

  it("keeps its local hour across a daylight-saving change", () => {
    // Berlin moves to summer time on 29 March 2026: nine is then 07:00 UTC.
    assert.equal(iso(nextRunAt(weekdays, at("2026-03-27T09:00:00Z"))), "2026-03-30T07:00:00.000Z");
  });

  it("never comes for a webhook", () => {
    assert.isNull(nextRunAt({ type: "webhook" }, at("2026-11-30T10:00:00Z")));
  });

  it("is missed when a daily run is over ten minutes late, never for an interval", () => {
    const due = at("2026-11-30T08:00:00Z");
    assert.isFalse(isMissed(weekdays, due, at("2026-11-30T08:10:00Z")));
    assert.isTrue(isMissed(weekdays, due, at("2026-11-30T08:11:00Z")));
    assert.isFalse(
      isMissed({ type: "interval", everyMs: 60_000 }, due, at("2026-12-01T08:00:00Z")),
    );
  });
});

describe("whom a schedule or webhook runs for", () => {
  const daily = {
    type: "daily",
    timeOfDay: "09:00",
    timeZone: "Europe/Berlin",
    weekdays: [1, 2, 3, 4, 5],
  } as const;
  const sponsor = { id: "user-ana", role: "admin", state: "active" } as const;
  const pauseOf = (...args: Parameters<typeof checkSponsor>) => {
    const checked = checkSponsor(...args);
    return Result.isFailure(checked) ? checked.failure : null;
  };

  it("stays the admin who set it up while it stays the same, whoever saves the automation", () => {
    assert.equal(compareSchedules(daily, daily), "kept");
    assert.equal(compareSchedules({ type: "webhook" }, { type: "webhook" }), "kept");
  });

  it("becomes whoever sets up another one, and nobody once it is gone", () => {
    assert.equal(compareSchedules(undefined, daily), "new");
    assert.equal(compareSchedules(daily, { ...daily, timeOfDay: "10:00" }), "new");
    assert.equal(compareSchedules(daily, { type: "webhook" }), "new");
    assert.equal(compareSchedules(daily, undefined), "none");
  });

  it("pauses it, saying why, while their own run of it would be refused", () => {
    assert.isNull(pauseOf(sponsor, agent));
    // One set up before sponsors were recorded runs under no one's name.
    assert.equal(pauseOf(null, agent), "no_sponsor");
    assert.equal(pauseOf({ ...sponsor, state: "deactivated" }, agent), "sponsor_inactive");
    assert.equal(
      pauseOf({ ...sponsor, state: "deactivated", role: "member" }, agent),
      "sponsor_inactive",
    );
    assert.equal(pauseOf({ ...sponsor, role: "member" }, agent), "sponsor_not_admin");
    assert.equal(pauseOf(sponsor, { ...agent, isPublished: false }), "agent_unavailable");
    // Running it under another admin's name can't resume it: it needs another agent.
    assert.equal(pauseOf(sponsor, { ...agent, status: "archived" }), "agent_archived");
    assert.equal(pauseOf(null, { ...agent, status: "archived" }), "agent_archived");
  });

  it("alone gets the secret in its webhook URL", () => {
    const at = DateTime.makeUnsafe("2026-11-30T10:00:00Z");
    const automation = {
      id: AutomationId.make("automation-hook"),
      title: "Hook",
      prompt: "Read the request.",
      agentId: "agent-reader",
      schedule: { type: "webhook" },
      webhookToken: "secret",
      sponsorUserId: sponsor.id,
      isStartableByAgents: false,
      isArchived: false,
      createdAt: at,
      updatedAt: at,
    } as const;
    assert.equal(hideWebhookToken(automation, sponsor.id).webhookToken, "secret");
    assert.notProperty(hideWebhookToken(automation, "user-ben"), "webhookToken");
  });
});

describe("a run's result", () => {
  const summaries = {
    type: "object",
    properties: {
      summaries: { type: "array", items: { type: "string" } },
      failed: { type: "integer", minimum: 0 },
    },
    required: ["summaries"],
  };

  it("is kept when it matches its automation's JSON Schema, and refused with why otherwise", () => {
    assert.isTrue(Result.isSuccess(checkValue(summaries, { summaries: ["notes.md"], failed: 0 })));
    assert.isTrue(Result.isFailure(checkValue(summaries, { failed: 1 })));
    assert.isTrue(Result.isFailure(checkValue(summaries, { summaries: "notes.md" })));
    assert.isTrue(Result.isFailure(checkValue(summaries, { summaries: [], failed: -1 })));
    // Every constraint applies, patterns too.
    assert.isTrue(Result.isFailure(checkValue({ type: "string", pattern: "^SKU-" }, "A-1")));
  });

  it("schema must be one T45 can check in full", () => {
    const isValueSchema = Schema.is(ValueSchema);
    assert.isTrue(isValueSchema(summaries));
    assert.isFalse(isValueSchema({ $ref: "https://example.com/elsewhere.json" }));
    assert.isFalse(isValueSchema({ type: "string", pattern: "[" }));
  });

  it("is asked for after the run's input, only when the run returns one", () => {
    assert.strictEqual(runText("Summarize it.", "  notes.md ", null), "Summarize it.\n\nnotes.md");
    assert.strictEqual(runText("Summarize it.", " ", null), "Summarize it.");
    assert.strictEqual(runText("Summarize it.", null, null), "Summarize it.");
    const text = runText("Summarize it.", "notes.md", summaries);
    assert.isTrue(
      text.startsWith(
        "Summarize it.\n\nnotes.md\n\nWhen your work is done, call run_return_result",
      ),
    );
    assert.include(text, '"required": [');
  });
});
