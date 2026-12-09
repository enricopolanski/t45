import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as JsonSchema from "effect/JsonSchema";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SchemaRepresentation from "effect/SchemaRepresentation";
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

/** The runtime schema of a JSON Schema (draft 2020-12); patterns are not applied. */
const fromJsonSchema = (jsonSchema: JsonSchema.JsonSchema) =>
  SchemaRepresentation.fromJsonSchemaDocument(JsonSchema.fromSchemaDraft2020_12(jsonSchema), {
    patterns: "ignore",
  });

/** The JSON Schema of the result an automation's runs return, as an object. */
export const ResultSchema = Schema.Record(Schema.String, Schema.Json).check(
  Schema.makeFilter(
    (jsonSchema: JsonSchema.JsonSchema) =>
      Result.isSuccess(Result.try(() => fromJsonSchema(jsonSchema))) ||
      "a JSON Schema (draft 2020-12) that T45 can check results against",
  ),
);
export type ResultSchema = typeof ResultSchema.Type;

/** A run's result checked against its automation's result schema: the result, or what is wrong. */
export const checkResult = (resultSchema: ResultSchema, result: unknown) =>
  Result.mapError(
    Schema.decodeUnknownResult(Schema.toType(fromJsonSchema(resultSchema)))(result),
    (issue) => issue.toString(),
  );

/** What a run whose automation declares a result reads after its input. */
const resultInstruction = (resultSchema: ResultSchema) =>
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
    /** The secret in its webhook URL, while its schedule is a webhook. */
    webhookToken: Schema.optionalKey(Schema.String),
    /** Whether other agents' runs can start it, as only people decide. */
    isStartableByAgents: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
    /** What each run returns with run_return_result; absent, its runs return nothing but a report and answer. */
    resultSchema: Schema.optionalKey(ResultSchema),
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
 * What a run started with an input, such as a webhook request's body, reads: the prompt, the input,
 * then how to return its result when the automation asks for one.
 */
export const runText = (automation: Pick<Automation, "prompt" | "resultSchema">, input: string) =>
  [
    automation.prompt,
    input.trim(),
    automation.resultSchema === undefined ? "" : resultInstruction(automation.resultSchema),
  ]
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

/** A run's result its automation doesn't take: it asks for none, or the result doesn't match its schema. */
export class ResultRefused extends Schema.TaggedError<ResultRefused>()("ResultRefused", {
  /** What doesn't match; absent when the automation asks for no result. */
  mismatch: Schema.optionalKey(Schema.String),
}) {
  override get message(): string {
    return this.mismatch === undefined
      ? "This run's automation asks for no result: end your run without one."
      : `Your result doesn't match the JSON Schema your input gave; fix it and call run_return_result again.\n${this.mismatch}`;
  }
}
