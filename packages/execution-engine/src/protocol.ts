/** What the relay on the server, the runner and the places share. It knows no charts. */
import * as Schema from "effect/Schema";

export class AlreadyStarted extends Schema.TaggedError<AlreadyStarted>()("AlreadyStarted", {}) {}
export class NotRunning extends Schema.TaggedError<NotRunning>()("NotRunning", {}) {}

/** What the runner tells of a run: that it's alive, the program's messages, and how it stopped. */
export const RunEvents = [
  Schema.TaggedStruct("Heartbeat", {}),
  Schema.TaggedStruct("Message", {
    tag: Schema.String,
    payload: Schema.Json,
    /** The last message the program had received. */
    after: Schema.NullOr(Schema.String),
  }),
  Schema.TaggedStruct("Ended", {}),
  Schema.TaggedStruct("Failed", { error: Schema.String }),
  Schema.TaggedStruct("Cancelled", {}),
  Schema.TaggedStruct("Lost", { reason: Schema.optionalKey(Schema.String) }),
] as const;
export type RunEvent = (typeof RunEvents)[number]["Type"];

/** What the runner writes to a place, one JSON line each. */
export const LineIn = Schema.Union([
  Schema.Struct({ type: Schema.Literal("start"), code: Schema.String, input: Schema.Json }),
  Schema.Struct({
    type: Schema.Literal("message"),
    id: Schema.String,
    tag: Schema.String,
    payload: Schema.Json,
  }),
  Schema.Struct({
    type: Schema.Literal("result"),
    id: Schema.Number,
    answer: Schema.Union([
      Schema.Struct({ output: Schema.Json }),
      Schema.Struct({ error: Schema.Json }),
    ]),
  }),
  Schema.Struct({ type: Schema.Literal("stop") }),
]);
export type LineIn = typeof LineIn.Type;

/** What a place writes to the runner, one JSON line each. */
export const LineOut = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("message"),
    tag: Schema.String,
    payload: Schema.Json,
    after: Schema.NullOr(Schema.String),
  }),
  Schema.Struct({
    type: Schema.Literal("call"),
    id: Schema.Number,
    capability: Schema.String,
    tool: Schema.String,
    input: Schema.Json,
  }),
  /** With neither field it ended. A program that interrupted itself is cancelled. */
  Schema.Struct({
    type: Schema.Literal("stopped"),
    error: Schema.optionalKey(Schema.String),
    isCancelled: Schema.optionalKey(Schema.Literal(true)),
  }),
]);
export type LineOut = typeof LineOut.Type;
