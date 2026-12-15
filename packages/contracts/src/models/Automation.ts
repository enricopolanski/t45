import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

import { type Agent, canUse } from "./Agent.ts";
import { makeId, StringId, Title, TrimmedNonEmptyString } from "./primitives.ts";
import type { Role, User } from "./User.ts";
import { ValueSchema } from "./ValueSchema.ts";

export const AutomationId = makeId("AutomationId");
export type AutomationId = typeof AutomationId.Type;

/** 24-hour "HH:MM" wall-clock time. */
const TimeOfDay = Schema.String.check(Schema.isPattern(/^([01]\d|2[0-3]):[0-5]\d$/u));

/** IANA zone id, such as Europe/Berlin. */
const TimeZone = Schema.String.check(
  Schema.makeFilter((zone: string) => Option.isSome(DateTime.zoneMakeNamed(zone)), {
    expected: "an IANA time zone, such as Europe/Berlin",
  }),
);

/** Days from 0 (Sunday) to 6 (Saturday), ascending, each once. */
const Weekdays = Schema.Array(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 6 }))).check(
  Schema.makeFilter(
    (days: ReadonlyArray<number>) =>
      days.length > 0 && days.every((day, index) => index === 0 || days[index - 1]! < day),
    { expected: "at least one weekday from 0 (Sunday) to 6 (Saturday), ascending, each once" },
  ),
);

/** When an automation runs by itself, besides by hand and on steps. */
export const Schedule = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("interval"),
    everyMs: Schema.Int.check(Schema.isGreaterThanOrEqualTo(60_000)),
  }),
  Schema.Struct({
    type: Schema.Literal("daily"),
    timeOfDay: TimeOfDay,
    timeZone: TimeZone,
    weekdays: Weekdays,
  }),
  /** Each request to its webhook URL runs it, with the request's body after the prompt. */
  Schema.Struct({ type: Schema.Literal("webhook") }),
]);
export type Schedule = typeof Schedule.Type;

export const StepContext = Schema.Literals(["included", "on_demand"]);
export type StepContext = typeof StepContext.Type;

/**
 * A phase after an automation's first: another agent continues on the same step, in a new chat,
 * with this prompt and the previous phase's final answer.
 */
export const Phase = Schema.Struct({
  /** What its runs are called; the automation's title when absent. */
  title: Schema.optionalKey(Title),
  agentId: StringId,
  prompt: TrimmedNonEmptyString,
  /** How the phase gets the step; the automation's when absent. */
  stepContext: Schema.optionalKey(StepContext),
});
export type Phase = typeof Phase.Type;

/** A phase's final answer, as the next phase of its automation reads it. */
export const Handoff = Schema.Struct({
  /** The automation's title. */
  title: Title,
  /** The phase that answered. */
  phase: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  answer: TrimmedNonEmptyString,
});
export type Handoff = typeof Handoff.Type;

/** What the next phase's input ends with. */
export const formatHandoff = (handoff: Handoff) =>
  `Phase ${handoff.phase} of the automation "${handoff.title}" ran on this step just before you, and answered:\n\n${handoff.answer}`;

const decodeHandoff = Schema.decodeUnknownOption(Handoff);

/**
 * Parts a later phase's input into what precedes its handoff and the handoff it ends with, so the
 * handoff can be replaced; an input that doesn't end with one stays whole.
 */
export const splitHandoff = (input: string) => {
  const match =
    /\n\nPhase (\d+) of the automation "([^\n]*)" ran on this step just before you, and answered:\n\n/u.exec(
      input,
    );
  const before = match === null ? input : input.slice(0, match.index);
  const handoff =
    match === null
      ? Option.none()
      : decodeHandoff({
          title: match[2],
          phase: Number(match[1]),
          answer: input.slice(match.index + match[0].length),
        });
  return Option.isSome(handoff) && `${before}\n\n${formatHandoff(handoff.value)}` === input
    ? { input: before, handoff: handoff.value }
    : { input, handoff: null };
};

/** What a run that returns a result reads after its input. */
export const resultInstruction = (resultSchema: ValueSchema) =>
  `When your work is done, call run_return_result once with your result: a JSON value that matches this JSON Schema.\n\n${JSON.stringify(resultSchema, null, 2)}`;

/**
 * A queue its runs wait in: automations naming the same queue share it, and a run starts once
 * fewer than its automation's `maxRuns` runs of the queue are running; the others wait for one
 * to end.
 */
export const RunQueue = Schema.Struct({
  name: TrimmedNonEmptyString,
  maxRuns: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
});
export type RunQueue = typeof RunQueue.Type;

export class Automation extends Schema.Opaque<Automation>()(
  Schema.Struct({
    id: AutomationId,
    title: Title,
    prompt: TrimmedNonEmptyString,
    /** By default a step run receives its inputs with the instructions. */
    stepContext: Schema.optionalKey(StepContext),
    /** The agent each run talks to, in a new chat per run. */
    agentId: StringId,
    /** What the runs of its first phase are called, once it has next phases; its title when absent. */
    firstPhaseTitle: Schema.optionalKey(Title),
    /** The phases that follow a step run, in order, each once the one before ends well. */
    nextPhases: Schema.optionalKey(Schema.Array(Phase)),
    /** When it runs by itself; absent, it runs only by hand and on steps. */
    schedule: Schema.optionalKey(Schedule),
    /** When its schedule runs it next. */
    nextRunAt: Schema.optionalKey(Schema.DateTimeUtcFromString),
    /** The secret in its webhook URL, while its schedule is a webhook; only its sponsor gets it. */
    webhookToken: Schema.optionalKey(Schema.String),
    /**
     * Whom its schedule or webhook runs for, while it has one: the admin who set it up or last took
     * it over. Its runs act for them, and wait while they can't run it.
     */
    sponsorUserId: Schema.optionalKey(StringId),
    /** Whether other agents' runs can start it, as only people decide. */
    isStartableByAgents: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
    /** What each run returns with run_return_result; absent, its runs return nothing but a report and answer. */
    resultSchema: Schema.optionalKey(ValueSchema),
    /** The queue its runs wait in; absent, its runs start at once. */
    runQueue: Schema.optionalKey(RunQueue),
    /** Archived for good: it runs no more, by hand or on a step. */
    isArchived: Schema.Boolean,
    createdAt: Schema.DateTimeUtcFromString,
    updatedAt: Schema.DateTimeUtcFromString,
  }),
) {}

/** The automation's phases in order, starting with the one its own agent runs. */
export const getPhases = (
  automation: Pick<Automation, "agentId" | "firstPhaseTitle" | "nextPhases">,
) => [
  { title: automation.firstPhaseTitle, agentId: automation.agentId },
  ...(automation.nextPhases ?? []),
];

/**
 * Whether new settings keep all but the prompts of an automation's phases, as an agent changing an
 * automation may: the same agents, phases, titles, step context, schedule, result schema, run queue
 * and whether agents' runs can start it.
 */
export const hasOnlyPromptChanges = (
  saved: Pick<
    Automation,
    | "title"
    | "agentId"
    | "stepContext"
    | "firstPhaseTitle"
    | "nextPhases"
    | "schedule"
    | "isStartableByAgents"
    | "resultSchema"
    | "runQueue"
  >,
  settings: typeof saved,
) => {
  const withoutPrompts = (automation: typeof saved) => ({
    title: automation.title,
    agentId: automation.agentId,
    stepContext: automation.stepContext,
    firstPhaseTitle: automation.firstPhaseTitle,
    schedule: automation.schedule,
    isStartableByAgents: automation.isStartableByAgents,
    resultSchema: JSON.stringify(automation.resultSchema ?? null),
    runQueue: JSON.stringify(automation.runQueue ?? null),
    nextPhases: (automation.nextPhases ?? []).map((phase) => Struct.omit(phase, ["prompt"])),
  });
  return Equal.equals(withoutPrompts(saved), withoutPrompts(settings));
};

/**
 * What a run off any step reads: the prompt, the input it was started with (such as a webhook
 * request's body), then how to return its result when it returns one.
 */
export const runText = (prompt: string, input: string | null, resultSchema: ValueSchema | null) =>
  [prompt, input?.trim() ?? "", resultSchema === null ? "" : resultInstruction(resultSchema)]
    .filter((part) => part !== "")
    .join("\n\n");

/** The path of an automation's webhook, under the server's origin. */
export const webhookPath = (automation: Pick<Automation, "id" | "webhookToken">) =>
  automation.webhookToken === undefined
    ? null
    : `/api/hooks/${encodeURIComponent(automation.id)}/${automation.webhookToken}`;

/**
 * When a schedule runs next after `from`; null for a webhook. Days and the time of day are read on
 * the schedule's wall clock, so a daily run keeps its local hour across daylight-saving changes.
 */
export const nextRunAt = (schedule: Schedule, from: DateTime.Utc): DateTime.Utc | null => {
  if (schedule.type === "webhook") return null;
  if (schedule.type === "interval") return DateTime.add(from, { milliseconds: schedule.everyMs });
  const hour = Number(schedule.timeOfDay.slice(0, 2));
  const minute = Number(schedule.timeOfDay.slice(3));
  const zoned = DateTime.setZoneNamedUnsafe(from, schedule.timeZone);
  for (let offset = 0; offset <= 7; offset += 1) {
    const candidate = DateTime.setParts(DateTime.add(zoned, { days: offset }), {
      hour,
      minute,
      second: 0,
      millisecond: 0,
    });
    if (
      DateTime.isGreaterThan(candidate, from) &&
      schedule.weekdays.includes(DateTime.toParts(candidate).weekDay)
    )
      return DateTime.toUtc(candidate);
  }
  return null;
};

/**
 * Whether a daily run is so late it should wait for its next day instead: an instance that wakes
 * hours after the time doesn't run stale work. An interval catches up with a single run.
 */
export const isMissed = (schedule: Schedule, due: DateTime.Utc, now: DateTime.Utc) =>
  schedule.type === "daily" &&
  DateTime.toEpochMillis(now) - DateTime.toEpochMillis(due) > 10 * 60_000;

const isSameSchedule = Schema.toEquivalence(Schema.UndefinedOr(Schedule));

/**
 * What saving the schedule `after` over `before` does: an unchanged schedule is kept with its
 * sponsor, next run and webhook secret, whoever saves it, even to rename the automation; another
 * one is new, set up by whoever saves it; without one, nothing runs it by itself.
 */
export const compareSchedules = (before: Schedule | undefined, after: Schedule | undefined) =>
  after === undefined ? "none" : isSameSchedule(before, after) ? "kept" : "new";

/**
 * Why `actor` may not run an automation of `agent` now; null when they may: an admin who can use
 * the agent while it is active. A missing actor, such as a user no longer found, is no admin.
 */
export const findRunRefusal = (
  actor: { readonly id: string; readonly role: Role } | null,
  agent: Pick<Agent, "status" | "creatorUserId" | "isPublished"> | null,
) => {
  if (agent?.status !== "active") return "agent_archived";
  if (actor?.role !== "admin") return "not_admin";
  return canUse(agent, actor.id) ? null : "agent_unavailable";
};
export type RunRefusal = NonNullable<ReturnType<typeof findRunRefusal>>;

/** Whether `actor` may run an automation of `agent` now. */
export const canRun = (
  actor: Parameters<typeof findRunRefusal>[0],
  agent: Parameters<typeof findRunRefusal>[1],
) => findRunRefusal(actor, agent) === null;

const TAKE_OVER = "An admin resumes it by running it under their name in its settings.";
const PAUSES = {
  agent_archived:
    "Its agent is archived. An admin resumes it by choosing another agent in its settings.",
  no_sponsor: `It runs under no admin's name. ${TAKE_OVER}`,
  sponsor_inactive: `The admin it runs for is no longer active. ${TAKE_OVER}`,
  sponsor_not_admin: `The admin it runs for is no longer an admin. ${TAKE_OVER}`,
  agent_unavailable: `The admin it runs for can't use its agent. ${TAKE_OVER}`,
};

/**
 * Why an automation's schedule or webhook waits: its agent is archived, so no one runs it until it
 * has another; it runs under no admin's name; or the admin it runs for can't run it now.
 */
export const PauseReason = Schema.Literals(Struct.keys(PAUSES));
export type PauseReason = typeof PauseReason.Type;

/**
 * The admin an automation's schedule or webhook runs for, while their own run of it would be
 * allowed; otherwise why it is paused. One set up before sponsors were recorded has none.
 */
export const checkSponsor = <Sponsor extends Pick<User, "id" | "role" | "state">>(
  sponsor: Sponsor | null,
  agent: Pick<Agent, "status" | "creatorUserId" | "isPublished"> | null,
): Result.Result<Sponsor, PauseReason> => {
  const refusal = findRunRefusal(sponsor, agent);
  // Whoever it runs for: taking it over wouldn't resume it, only another agent does.
  if (refusal === "agent_archived") return Result.fail(refusal);
  if (sponsor === null) return Result.fail("no_sponsor");
  if (sponsor.state !== "active") return Result.fail("sponsor_inactive");
  if (refusal === null) return Result.succeed(sponsor);
  return Result.fail(refusal === "not_admin" ? "sponsor_not_admin" : refusal);
};

/** A due run or webhook request of an automation that waits for an admin to resume it. */
export class Paused extends Schema.TaggedError<Paused>()("AutomationPaused", {
  reason: PauseReason,
}) {
  override get message(): string {
    return `This automation is paused. ${PAUSES[this.reason]}`;
  }
}

/** The automation as `viewerId` sees it: the secret in its webhook URL reaches its sponsor alone. */
export const hideWebhookToken = (automation: Automation, viewerId: string): Automation => {
  if (automation.sponsorUserId === viewerId) return automation;
  const { webhookToken: _, ...rest } = automation;
  return rest;
};

const REFUSALS = {
  agent_unavailable:
    "This agent is archived or private to someone else. Choose an active agent you can use.",
  attached_agent_unfit:
    "A workflow step runs this automation, so its agent must work on steps and, while private, belong to you and that workflow's creator.",
  result_schema_unsupported:
    "The result schema uses what T45 doesn't apply, so it would check nothing there.",
};

export class Refused extends Schema.TaggedError<Refused>()("AutomationRefused", {
  reason: Schema.Literals(Struct.keys(REFUSALS)),
  /** What exactly, when the reason has parts, such as each keyword a schema shouldn't use. */
  detail: Schema.optionalKey(Schema.String),
}) {
  override get message(): string {
    return this.detail === undefined
      ? REFUSALS[this.reason]
      : `${REFUSALS[this.reason]} ${this.detail}`;
  }
}

/** A result its run doesn't take: the run asks for none, or the result doesn't match its schema. */
export class ResultRefused extends Schema.TaggedError<ResultRefused>()("ResultRefused", {
  /** What doesn't match; absent when the run asks for no result. */
  mismatch: Schema.optionalKey(Schema.String),
}) {
  override get message(): string {
    return this.mismatch === undefined
      ? "This run asks for no result: end your run without one."
      : `Your result doesn't match the JSON Schema your input gave; fix it and call run_return_result again.\n${this.mismatch}`;
  }
}
