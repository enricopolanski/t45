import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { AutomationId } from "./Automation.ts";
import { ChartAutomationId } from "./ChartAutomation.ts";
import { ChartRun, ChartRunId } from "./ChartRun.ts";
import { ChatId, type ChatStatus } from "./Chat.ts";
import { StringId } from "./primitives.ts";

/** One of an automation's phases, numbered from 1. */
export const PhaseNumber = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));

/** What started an automation's run. */
export const Trigger = Schema.Union([
  /** The automation's schedule or webhook, with nobody starting it. */
  Schema.Struct({
    type: Schema.Literals(["schedule", "webhook"]),
    automationId: AutomationId,
    /** What the webhook's caller called this run, such as the file it is about; agents wait on runs by it. */
    reference: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({
    type: Schema.Literal("manual"),
    automationId: AutomationId,
    /** The admin who ran the automation. */
    startedByActorId: StringId,
  }),
  Schema.Struct({
    type: Schema.Literal("step"),
    ticketId: StringId,
    stepId: StringId,
    automationId: AutomationId,
    /** The member who ran the automation on the step, or its assignee when entering it did. */
    startedByActorId: StringId,
    /** Whether entering the step started it, rather than a member. */
    isAutomatic: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
    /** Which of its automation's phases it runs, from 2; absent for the first. */
    phase: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(2))),
  }),
  /** Another run's agent started it, and waits for its result. */
  Schema.Struct({
    type: Schema.Literal("agent"),
    automationId: AutomationId,
    parentChatId: ChatId,
  }),
]);
export type Trigger = typeof Trigger.Type;

/** How an automation's run stands. */
export const RunStatus = Schema.Literals(["running", "completed", "failed", "stopped"]);
export type RunStatus = typeof RunStatus.Type;
/** A run's chat keeps no status once its execution ends well. */
export const runStatusOf = (status: ChatStatus | null): RunStatus =>
  status === null ? "completed" : status === "interrupted" ? "stopped" : status;

const Conversation = Schema.Struct({
  kind: Schema.Literal("conversation"),
  chatId: ChatId,
  ownerUserId: StringId,
  projectId: Schema.NullOr(StringId),
  /** The ticket step the conversation is held on, whose tools its agent gets. */
  stepId: Schema.NullOr(StringId),
  /** The statechart automation the conversation is held on, whose drawing its agent edits. */
  chartAutomationId: Schema.NullOr(ChartAutomationId),
});
export const AutomationOrigin = Schema.Struct({
  kind: Schema.Literal("automation"),
  chatId: ChatId,
  trigger: Trigger,
});
export type AutomationOrigin = typeof AutomationOrigin.Type;

/** An agent does the work of a step in a statechart's run. */
export const ProgramOrigin = Schema.Struct({
  kind: Schema.Literal("program"),
  chatId: ChatId,
  runId: ChartRunId,
  /** What the run is of. */
  automationId: ChartAutomationId,
  /** What the work is called in the drawing. */
  program: Schema.String,
  step: ChartRun.fields.step,
});

export const ChatOrigin = Schema.Union([Conversation, AutomationOrigin, ProgramOrigin]);
export type ChatOrigin = typeof ChatOrigin.Type;
