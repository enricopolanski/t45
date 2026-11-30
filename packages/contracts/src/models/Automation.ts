import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

import { type Agent, canUse } from "./Agent.ts";
import { makeId, StringId, Title, TrimmedNonEmptyString } from "./primitives.ts";
import type { Role } from "./User.ts";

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

const StepContext = Schema.Literals(["included", "on_demand"]);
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
    /** The secret in its webhook URL, while its schedule is a webhook. */
    webhookToken: Schema.optionalKey(Schema.String),
    /** Archived for good: it runs no more, by hand or on a step. */
    isArchived: Schema.Boolean,
    createdAt: Schema.DateTimeUtcFromString,
    updatedAt: Schema.DateTimeUtcFromString,
  }),
) {}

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

/** Whether `actor` may run an automation of `agent` now: an admin who can use the agent. */
export const canRun = (
  actor: { readonly id: string; readonly role: Role },
  agent: Pick<Agent, "status" | "creatorUserId" | "isPublished"> | null,
) =>
  actor.role === "admin" && agent !== null && agent.status === "active" && canUse(agent, actor.id);

const REFUSALS = {
  agent_unavailable:
    "This agent is archived or private to someone else. Choose an active agent you can use.",
  attached_agent_unfit:
    "A workflow step runs this automation, so its agent must work on steps and, while private, belong to you and that workflow's creator.",
};

export class Refused extends Schema.TaggedError<Refused>()("AutomationRefused", {
  reason: Schema.Literals(Struct.keys(REFUSALS)),
}) {
  override get message(): string {
    return REFUSALS[this.reason];
  }
}
