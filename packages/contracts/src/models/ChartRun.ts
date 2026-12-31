/**
 * A `ChartRun` is one time that a statechart automation runs: an actor that goes through the steps
 * of the drawing, as that was when the run started, and the actors of the statecharts, agents and
 * people that do the work of its steps.
 */
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

import { AttachmentId } from "./Attachment.ts";
import { Blueprint } from "./Blueprint.ts";
import { ChartAutomation, ChartAutomationId } from "./ChartAutomation.ts";
import { ChatId } from "./Chat.ts";
import { makeId, NonNegativeInt, StringId } from "./primitives.ts";

/** Also the id of its actor. */
export const ChartRunId = makeId("ChartRunId");
export type ChartRunId = typeof ChartRunId.Type;

type Program<AutomationId> =
  | { readonly type: "code" }
  | { readonly type: "user" }
  | { readonly type: "browser" }
  | { readonly type: "agent"; readonly id: string; readonly name: string }
  | { readonly type: "statechart"; readonly drawing: Drawing<AutomationId> };
type Drawing<AutomationId> = {
  readonly automationId: AutomationId;
  readonly title: string;
  readonly blueprint: Blueprint;
  /** Who does the work of each program that a step starts, by its name in the drawing. */
  readonly programs: Readonly<Record<string, Program<AutomationId>>>;
};
export type RunProgram = Program<ChartAutomationId>;
/** The drawing that a run follows, with those of the statecharts that it starts. */
export type RunDrawing = Drawing<ChartAutomationId>;

const RunProgram = Schema.Union([
  Schema.Struct({ type: Schema.Literal("code") }),
  Schema.Struct({ type: Schema.Literal("user") }),
  Schema.Struct({ type: Schema.Literal("browser") }),
  Schema.Struct({ type: Schema.Literal("agent"), id: Schema.String, name: Schema.String }),
  Schema.Struct({
    type: Schema.Literal("statechart"),
    drawing: Schema.suspend((): Schema.Codec<RunDrawing, Drawing<string>> => RunDrawing),
  }),
]).annotate({ identifier: "RunProgram" });
export const RunDrawing = Schema.Struct({
  automationId: ChartAutomationId,
  title: ChartAutomation.fields.title,
  blueprint: Blueprint,
  programs: Schema.Record(Schema.String, RunProgram),
}).annotate({ identifier: "RunDrawing" });

/** Something an actor received, and the state after it. */
const RunCommand = Schema.Struct({
  seq: NonNegativeInt,
  /** In milliseconds. */
  at: Schema.Number,
  /** `outside`, `start`, `timer`, or the id of the run that sent it. */
  sender: Schema.String,
  tag: Schema.String,
  payload: Schema.Json,
  /** Why it changed nothing. */
  refusal: Schema.NullOr(Schema.String),
  state: Schema.Json,
});
export type RunCommand = typeof RunCommand.Type;

/** The page where a step in the browser got no further, as files that the run holds. */
export const StuckPage = Schema.Struct({
  html: AttachmentId,
  screenshot: Schema.NullOr(AttachmentId),
});
export type StuckPage = typeof StuckPage.Type;

/** The run's own actor, or one that does the work of a step under it. */
export const RunActor = Schema.Struct({
  /** One that another actor started has that one's id, then `/<seq>.<n>`. */
  id: Schema.String,
  /** The program that it does the work of; null for the run's own. */
  program: Schema.NullOr(Schema.String),
  state: Schema.Json,
  /** The programs that work for it now. Of a statechart, an agent or a person, `id` is an actor's. */
  runs: Schema.Array(Schema.Struct({ id: Schema.String, program: Schema.String })),
  isAtEnd: Schema.Boolean,
  /** How it stopped, if it did before its end. */
  stop: Schema.NullOr(
    Schema.Struct({ _tag: Schema.String, error: Schema.optionalKey(Schema.String) }),
  ),
  startedAt: Schema.Number,
  log: Schema.Array(RunCommand),
  /** Where its agent works, if it is one. */
  chatId: Schema.NullOr(ChatId),
  /** Where its browser got no further, if it is a step in one. */
  stuckPage: Schema.NullOr(StuckPage),
});
export type RunActor = typeof RunActor.Type;

/**
 * `waiting`: for a person. `stuck`: the work of a step went wrong and the drawing doesn't say what
 * happens then, so a person has to try again or stop the run.
 */
export const ChartRunStatus = Schema.Literals([
  "running",
  "waiting",
  "stuck",
  "completed",
  "failed",
  "stopped",
]);
export type ChartRunStatus = typeof ChartRunStatus.Type;

export class ChartRun extends Schema.Opaque<ChartRun>()(
  Schema.Struct({
    id: ChartRunId,
    automationId: ChartAutomationId,
    title: ChartAutomation.fields.title,
    startedByUserId: StringId,
    /** The step of a ticket that it runs on. */
    step: Schema.NullOr(Schema.Struct({ ticketId: StringId, stepId: StringId })),
    /** Whether entering that step started it, rather than a member. */
    isAutomatic: Schema.Boolean,
    startedAt: Schema.DateTimeUtcFromString,
    endedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
    status: ChartRunStatus,
  }),
) {}

export const isRunOver = ({ status }: Pick<ChartRun, "status">) =>
  status === "completed" || status === "failed" || status === "stopped";

/** What a person sends to have the work of a program done again, after it went wrong. */
export const getTryAgainTag = (program: string) => `${program}.TryAgain`;

const REFUSALS = {
  automation_unavailable: "This statechart doesn't exist anymore.",
  unfinished: "The drawing isn't finished.",
  unchecked: "The code hasn't passed its check.",
  agent_unavailable: "One of its agents is archived, or works for its creator alone.",
  runs_itself: "A statechart can't do the work of its own steps.",
  wrong_input: "The data doesn't fit.",
  not_waiting: "The run isn't waiting for this anymore.",
  file_unavailable: "One of the files isn't available.",
};

/** What the browser of a run couldn't do, in words. */
export class BrowserFailed extends Schema.TaggedError<BrowserFailed>()("BrowserFailed", {
  message: Schema.String,
}) {}

/** `detail` says in words what is wrong, when more is known. */
export class Refused extends Schema.TaggedError<Refused>()("ChartRunRefused", {
  reason: Schema.Literals(Struct.keys(REFUSALS)),
  detail: Schema.optionalKey(Schema.String),
}) {
  override get message(): string {
    const { reason, detail } = this;
    return detail === undefined ? REFUSALS[reason] : `${REFUSALS[reason]} ${detail}`;
  }
}
