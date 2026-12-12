import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { AutomationId } from "./Automation.ts";
import { ChatId, type ChatStatus } from "./Chat.ts";
import { StringId } from "./primitives.ts";

/** One of an automation's phases, numbered from 1. */
export const PhaseNumber = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));

const Run = {
  automationId: AutomationId,
  /** A membership restriction at launch stays in force for the whole run. */
  requiresMembership: Schema.optionalKey(Schema.Boolean),
};

const ProgramRun = {
  ...Run,
  executionId: Schema.optionalKey(StringId),
  phase: Schema.optionalKey(PhaseNumber),
  /** Intermediate phases hand off their answer. Only the last one owes a result. */
  hasNextPhase: Schema.optionalKey(Schema.Boolean),
};

/** What started an automation's run. */
export const Trigger = Schema.Union([
  /** The admin authorizing a schedule or webhook starts its runs. Older runs have no attribution. */
  Schema.Struct({
    type: Schema.Literals(["schedule", "webhook"]),
    startedByActorId: Schema.optionalKey(StringId),
    ...ProgramRun,
    /** What the webhook's caller called this run, such as the file it is about; agents wait on runs by it. */
    reference: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({
    type: Schema.Literal("manual"),
    authorityIds: Schema.optionalKey(Schema.Array(StringId)),
    ...ProgramRun,
    /** The admin who ran the automation. */
    startedByActorId: StringId,
  }),
  Schema.Struct({
    type: Schema.Literal("step"),
    callHandle: Schema.optionalKey(Schema.String),
    authorityIds: Schema.optionalKey(Schema.Array(StringId)),
    ticketId: StringId,
    stepId: StringId,
    ...Run,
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
    programIds: Schema.optionalKey(Schema.Array(StringId)),
    ...ProgramRun,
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
  programIds: Schema.optionalKey(Schema.Array(StringId)),
  projectId: Schema.NullOr(StringId),
  /** The ticket step the conversation is held on, whose tools its agent gets. */
  stepId: Schema.NullOr(StringId),
});
export const AutomationOrigin = Schema.Struct({
  kind: Schema.Literal("automation"),
  chatId: ChatId,
  trigger: Trigger,
});
export type AutomationOrigin = typeof AutomationOrigin.Type;

export const ChatOrigin = Schema.Union([Conversation, AutomationOrigin]);
export type ChatOrigin = typeof ChatOrigin.Type;
