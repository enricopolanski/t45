/**
 * An agent as a program. Its executions are the agent's runs and conversations, and each one's chat
 * keeps its transcript under the execution's id. A run is asked its first message and ends with
 * its answer, report and result; a conversation takes every message as an event and waits between
 * them.
 */
import * as Schema from "effect/Schema";

import { RunQueue } from "./Automation.ts";
import { InputId, InputPayload } from "./Chat.ts";
import { Trigger } from "./ChatOrigin.ts";
import { StringId } from "./primitives.ts";
import type { ProgramProtocol } from "./Program.ts";
import { ValueSchema, valueSchemaOf } from "./ValueSchema.ts";

/** Where a chat is listed and whose tools its agent gets. */
export const RunOrigin = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("conversation"),
    ownerUserId: StringId,
    projectId: Schema.NullOr(StringId),
    /** The ticket step the conversation is held on, whose tools its agent gets. */
    stepId: Schema.NullOr(StringId),
  }),
  Schema.Struct({ kind: Schema.Literal("automation"), trigger: Trigger }),
]);
export type RunOrigin = typeof RunOrigin.Type;

export const AgentRunInput = Schema.Struct({
  /** The chat's title; null takes its first message's. */
  title: Schema.NullOr(Schema.String),
  origin: RunOrigin,
  /** What a run is asked first; a conversation starts without a message. */
  message: Schema.NullOr(InputPayload),
  /** Who the message's files are bound to the chat for. */
  uploader: Schema.NullOr(StringId),
  /** The result the run returns with run_return_result; null when it returns none. */
  resultSchema: Schema.NullOr(ValueSchema),
  /** The queue the run waits in before it starts; null to start at once. */
  queue: Schema.NullOr(RunQueue),
});
export type AgentRunInput = typeof AgentRunInput.Type;

/** What a run ends with: its last answer, the report it wrote, and the result it returned. */
export const AgentRunOutput = Schema.Struct({
  answer: Schema.NullOr(Schema.String),
  report: Schema.NullOr(Schema.String),
  result: Schema.NullOr(Schema.Json),
});
export type AgentRunOutput = typeof AgentRunOutput.Type;

export const isConversation = (input: AgentRunInput) => input.origin.kind === "conversation";

/** A message the chat already holds, for the agent to take. */
export const MESSAGE = "MESSAGE";
const MessageEvent = Schema.Struct({ inputId: InputId });

/** Stops a conversation's current turn; the conversation goes on with its next message. */
export const INTERRUPT = "INTERRUPT";

export const AGENT_PROTOCOL: ProgramProtocol = {
  input: valueSchemaOf(AgentRunInput),
  events: { [MESSAGE]: valueSchemaOf(MessageEvent), [INTERRUPT]: {} },
  emits: {},
  output: valueSchemaOf(AgentRunOutput),
};
