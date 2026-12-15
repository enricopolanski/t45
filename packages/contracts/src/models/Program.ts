/**
 * The one catalog of runnable work. Agents, automations, scripts, people's tasks, charts and
 * workflows are kinds of one program with one public protocol: callers start a program, send it the
 * events its protocol accepts, hear the events it emits, and read its output, without knowing who or
 * what implements it. Each save publishes an immutable version and every execution pins one, so
 * editing a program never changes work already running.
 */
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

import { AgentDefinition } from "./Agent.ts";
import {
  Chart,
  type ChartProblem,
  ChartKey,
  type ChildDeclaration,
  findProblems,
  listActions,
  listChildren,
  type ProgramRef,
  type Selector,
} from "./Chart.ts";
import { Grant, Principal } from "./Grant.ts";
import { checkValue, findDialectProblems, ValueSchema } from "./ValueSchema.ts";

/** Stored with every program version; a change to what implementations mean bumps it. */
export const PROGRAM_FORMAT = 1;

export const ProgramKind = Schema.Literals([
  "agent",
  "automation",
  "chart",
  "workflow",
  "script",
  "task",
]);
export type ProgramKind = typeof ProgramKind.Type;

/** Programs whose executions are a chart run by the runtime; the others are leaves run by a worker. */
export const isChartKind = (kind: ProgramKind) =>
  kind === "automation" || kind === "chart" || kind === "workflow";

/**
 * Names callers send and hear. They have no dots: a parent hears a child's event as
 * `<slot>.<EVENT>`, so a dotted name always means a child spoke.
 */
const ProtocolEventName = ChartKey;

/** A missing input or output means the program takes or returns no value (null). */
export const ProgramProtocol = Schema.Struct({
  input: Schema.optionalKey(ValueSchema),
  /** What callers may send while it runs, by event name. */
  events: Schema.Record(ProtocolEventName, ValueSchema),
  /** What it tells its callers while it runs, by event name. */
  emits: Schema.Record(ProtocolEventName, ValueSchema),
  output: Schema.optionalKey(ValueSchema),
});
export type ProgramProtocol = typeof ProgramProtocol.Type;

export const ProgramEvent = Schema.Struct({ type: ProtocolEventName, payload: Schema.Json });
export type ProgramEvent = typeof ProgramEvent.Type;

/**
 * What a lost worker means for a leaf. An idempotent leaf runs again under the same key; a
 * non-idempotent one never runs again by itself: its outcome is uncertain until someone with
 * authority over the execution reconciles it.
 */
export const EffectClass = Schema.Literals(["idempotent", "non_idempotent"]);
export type EffectClass = typeof EffectClass.Type;

/** An agent's run or conversation, worked on the runner. */
const AgentImplementation = Schema.Struct({
  kind: Schema.Literal("agent"),
  agentId: Schema.String,
  /** The agent's setup when the version was published: editing the agent changes no running work. */
  definition: AgentDefinition,
});

/** A script run on the runner with the inputs it starts with, as a step's calculation runs it. */
const ScriptImplementation = Schema.Struct({
  kind: Schema.Literal("script"),
  entrypoint: Schema.String,
  /** The script's files when the version was published: editing them changes no running work. */
  files: Schema.Record(Schema.String, Schema.String),
});

/**
 * A person's task: its assignee completes it with an output its protocol takes, as a worker would.
 * No worker claims it and nothing times it out.
 */
export const TaskImplementation = Schema.Struct({
  kind: Schema.Literal("task"),
  assigneeUserId: Schema.String,
  /** What the assignee is asked to do. */
  instructions: Schema.String,
});
export type TaskImplementation = typeof TaskImplementation.Type;

/** A chart the runtime runs; automations and workflows are charts with their own authoring. */
const ChartImplementation = Schema.Struct({
  kind: Schema.Literals(["automation", "chart", "workflow"]),
  chart: Chart,
  /** What the chart's authoring surface needs to show it again, such as an automation's phases. */
  source: Schema.optionalKey(Schema.Json),
});

export const Implementation = Schema.Union([
  AgentImplementation,
  ScriptImplementation,
  TaskImplementation,
  ChartImplementation,
]);
export type Implementation = typeof Implementation.Type;

/** A program's identity. Its versions hold everything that runs. */
export const Program = Schema.Struct({
  id: Schema.String,
  kind: ProgramKind,
  name: Schema.String,
  /** The version new executions pin, unless a caller pins another. */
  headVersion: Schema.Int,
  isArchived: Schema.Boolean,
});
export type Program = typeof Program.Type;

export const ProgramVersion = Schema.Struct({
  programId: Schema.String,
  version: Schema.Int,
  format: Schema.Int,
  protocol: ProgramProtocol,
  implementation: Implementation,
  effect: EffectClass,
  /** Equal hashes mean equal versions: saving an unchanged program publishes nothing. */
  hash: Schema.String,
  createdAt: Schema.DateTimeUtcFromString,
});
export type ProgramVersion = typeof ProgramVersion.Type;

/**
 * - running: it handles events, or its leaf is being worked.
 * - closing: stopped, while its descendants are being stopped in bounded steps.
 * - done, failed, stopped: ended; nothing it started is still running.
 */
export const ExecutionStatus = Schema.Literals(["running", "closing", "done", "failed", "stopped"]);
export type ExecutionStatus = typeof ExecutionStatus.Type;

/** Why an execution failed, as its caller hears it in `xstate.error.actor.<slot>`. */
export const Failure = Schema.Struct({
  reason: Schema.Literals([
    "failed",
    "invalid_input",
    "invalid_output",
    "not_permitted",
    "authority_revoked",
    "recursive_invocation",
    "uncertain",
    "reconciled",
  ]),
  message: Schema.String,
  /** Its host's own word for it, which a caller may act on, such as why a phase can't start on its step. */
  code: Schema.optionalKey(Schema.String),
});
export type Failure = typeof Failure.Type;

/** An event a turn could not apply, kept in its mailbox (and holding the mailbox) until someone acts. */
const ParkedEvent = Schema.Struct({
  eventId: Schema.String,
  type: Schema.String,
  error: Schema.String,
  attempts: Schema.Int,
  parkedAt: Schema.DateTimeUtcFromString,
});

/** A leaf whose worker was lost while its effect may have happened. */
const Uncertainty = Schema.Struct({
  since: Schema.DateTimeUtcFromString,
  attempts: Schema.Int,
});

/**
 * What holds a live execution up until someone with control over it acts: an execution in its
 * tree whose leaf's outcome is uncertain, or whose mailbox holds a parked event.
 */
export const Hold = Schema.Struct({
  executionId: Schema.String,
  reason: Schema.Literals(["uncertain", "parked"]),
});
export type Hold = typeof Hold.Type;

/** What callers see of one execution. */
export const Execution = Schema.Struct({
  id: Schema.String,
  programId: Schema.String,
  version: Schema.Int,
  kind: ProgramKind,
  rootId: Schema.String,
  parentId: Schema.NullOr(Schema.String),
  /** The slot of its parent it fills. */
  slot: Schema.NullOr(Schema.String),
  status: ExecutionStatus,
  grant: Grant,
  /** The active states, as XState names them; null for leaves. */
  value: Schema.NullOr(Schema.Json),
  /** The views of its active states (workflows). */
  views: Schema.Array(Schema.String),
  /** Live children, by slot. */
  children: Schema.Record(Schema.String, Schema.String),
  input: Schema.Json,
  output: Schema.NullOr(Schema.Json),
  failure: Schema.NullOr(Failure),
  parked: Schema.NullOr(ParkedEvent),
  uncertainty: Schema.NullOr(Uncertainty),
  /** While its leaf waits for a place in its queue: the queue, and how many it works at a time. */
  queued: Schema.NullOr(Schema.Struct({ name: Schema.String, limit: Schema.Int })),
  createdAt: Schema.DateTimeUtcFromString,
  endedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
});
export type Execution = typeof Execution.Type;

/** One entry of an execution's public history, read by cursor. */
export const HistoryEntry = Schema.Struct({
  seq: Schema.Int,
  executionId: Schema.String,
  type: Schema.Literals([
    "started",
    "emitted",
    "received",
    "ended",
    "uncertain",
    "reconciled",
    "parked",
    "refused",
  ]),
  /** The event name for `emitted`, `received` and `refused`, the status for `ended`. */
  name: Schema.String,
  payload: Schema.Json,
  /** Who sent or decided what it records, initiator first; null when no one did. */
  sender: Schema.optionalKey(Schema.NullOr(Schema.Array(Principal))),
  at: Schema.DateTimeUtcFromString,
});
export type HistoryEntry = typeof HistoryEntry.Type;

/**
 * What a command did. `unhandled` means the execution was in no state that takes the event:
 * nothing changed and nothing was recorded but the receipt.
 */
export const Disposition = Schema.Literals(["applied", "unhandled"]);
export type Disposition = typeof Disposition.Type;

/** How someone with authority settles an uncertain leaf. */
export const Reconciliation = Schema.Union([
  Schema.Struct({ type: Schema.Literal("retry") }),
  Schema.Struct({ type: Schema.Literal("fail"), message: Schema.String }),
  Schema.Struct({ type: Schema.Literal("complete"), output: Schema.Json }),
]);
export type Reconciliation = typeof Reconciliation.Type;

/** A value as its protocol schema takes it, or what doesn't fit; a missing schema takes only null. */
export const checkProtocolValue = (
  schema: ValueSchema | undefined,
  value: Schema.Json,
): Result.Result<Schema.Json, string> =>
  schema === undefined
    ? value === null
      ? Result.succeed(null)
      : Result.fail("This program takes no value here.")
    : checkValue(schema, value);

/** Where in a chart a problem is, as its problems name it. */
const formatPath = (path: ReadonlyArray<string>) => path.join(".") || "(root)";

/** Every schema of a protocol, with where it is. */
const schemasOf = (protocol: ProgramProtocol): ReadonlyArray<readonly [string, ValueSchema]> => [
  ...(protocol.input === undefined ? [] : [["protocol.input", protocol.input] as const]),
  ...Object.entries(protocol.events).map(
    ([name, schema]) => [`protocol.events.${name}`, schema] as const,
  ),
  ...Object.entries(protocol.emits).map(
    ([name, schema]) => [`protocol.emits.${name}`, schema] as const,
  ),
  ...(protocol.output === undefined ? [] : [["protocol.output", protocol.output] as const]),
];

/** What a chart's child runs: the catalog's program, and the protocol of the version it starts. */
export type ChildProgram = { readonly program: Program; readonly protocol: ProgramProtocol };

/**
 * Why a plain chart can't start a program; null when it can. It starts charts, automations and
 * people's tasks. Agents and scripts run in automations, and a workflow runs only as tickets, which
 * its projects start: the runtime refuses any of them as a chart's child, so publishing refuses it
 * first.
 */
const findStartProblem = (ref: ProgramRef, program: Program | null) => {
  if (program === null || program.isArchived)
    return `starts ${ref.program}${ref.version === undefined ? "" : ` version ${ref.version}`}, which doesn't exist or is archived`;
  if (program.kind === "automation" || program.kind === "chart" || program.kind === "task")
    return null;
  return program.kind === "workflow"
    ? `starts the workflow ${ref.program}, which a chart can't start: its executions are tickets, which start in a project`
    : `starts the ${program.kind} ${ref.program}, which a chart can't start: start an automation that runs it instead`;
};

/** A selector's value when it reads nothing from the execution; undefined when it does. */
const evaluateLiteral = (selector: Selector): Schema.Json | undefined => {
  if ("value" in selector) return selector.value;
  if (!("object" in selector)) return undefined;
  const object: Record<string, Schema.Json> = {};
  for (const [key, nested] of Object.entries(selector.object)) {
    const literal = evaluateLiteral(nested);
    if (literal === undefined) return undefined;
    object[key] = literal;
  }
  return object;
};

/**
 * What a chart asks of the child in one slot that a protocol doesn't take: an event it sends
 * there, or its input when no execution changes it (a missing input starts the child with null).
 */
const findMisfits = (
  chart: Chart,
  { path, child }: ChildDeclaration,
  protocol: ProgramProtocol,
): ReadonlyArray<ChartProblem> => {
  const input = child.input === undefined ? null : evaluateLiteral(child.input);
  const checked = input === undefined ? null : checkProtocolValue(protocol.input, input);
  return [
    ...(checked !== null && Result.isFailure(checked)
      ? [
          {
            path: formatPath(path),
            problem: `slot ${child.id} starts its program with an input it doesn't take: ${checked.failure}`,
          },
        ]
      : []),
    ...listActions(chart).flatMap(({ path: sentFrom, action }) =>
      action.type === "send" &&
      action.to === child.id &&
      !Object.hasOwn(protocol.events, action.event)
        ? [
            {
              path: formatPath(sentFrom),
              problem: `sends ${action.event} to slot ${child.id}, whose program doesn't take it`,
            },
          ]
        : [],
    ),
  ];
};

/**
 * Every schema of a protocol outside T45's dialect, by where it is: all that publishing a person's
 * task checks.
 */
export const findProtocolDialectProblems = (
  protocol: ProgramProtocol,
): ReadonlyArray<ChartProblem> =>
  schemasOf(protocol).flatMap(([path, schema]) =>
    findDialectProblems(schema).map((problem) => ({ path, problem })),
  );

/**
 * Everything wrong with a plain chart for its protocol, as publishing it checks: its own problems,
 * every event it emits that the protocol doesn't declare (callers hear only what the protocol
 * says), protocol schemas outside T45's dialect, every program it starts that doesn't exist, is
 * archived, or is a kind a chart can't start, and what it sends or hands a child that the version
 * the child starts doesn't take.
 */
export const findChartProblems = (
  chart: Chart,
  protocol: ProgramProtocol,
  /**
   * The catalog's program a reference starts, with the protocol of the version it starts: the
   * pinned one, else the head. Null when there is no such program or version; undefined while that
   * isn't known yet: only the child it names then goes unchecked.
   */
  findChildProgram: (ref: ProgramRef) => ChildProgram | null | undefined,
): ReadonlyArray<ChartProblem> => [
  ...findProblems(chart),
  ...listActions(chart).flatMap(({ path, action }) =>
    action.type === "emit" && !Object.hasOwn(protocol.emits, action.event)
      ? [
          {
            path: formatPath(path),
            problem: `emits ${action.event}, which its protocol doesn't declare`,
          },
        ]
      : [],
  ),
  ...findProtocolDialectProblems(protocol),
  ...listChildren(chart).flatMap((declaration) => {
    const { path, child } = declaration;
    const started = findChildProgram(child.program);
    if (started === undefined) return [];
    const problem = findStartProblem(child.program, started?.program ?? null);
    return problem === null
      ? findMisfits(chart, declaration, started!.protocol)
      : [{ path: formatPath(path), problem: `slot ${child.id} ${problem}` }];
  }),
];

/**
 * What a new protocol of a program would break in the chart heads that start it without pinning
 * a version, each named: they start the new version from then on.
 */
export const findBrokenCallers = (
  programId: string,
  protocol: ProgramProtocol,
  heads: ReadonlyArray<{ readonly program: Program; readonly chart: Chart }>,
): ReadonlyArray<ChartProblem> =>
  heads.flatMap(({ program, chart }) =>
    listChildren(chart)
      .filter(
        ({ child }) => child.program.program === programId && child.program.version === undefined,
      )
      .flatMap((declaration) => findMisfits(chart, declaration, protocol))
      .map(({ path, problem }) => ({
        path: `${program.name} (${program.id}) at ${path}`,
        problem,
      })),
  );

/** A caller's event payload as its protocol takes it, or why the protocol refuses the event. */
export const checkProtocolEvent = (
  protocol: ProgramProtocol,
  event: ProgramEvent,
): Result.Result<Schema.Json, string> =>
  Object.hasOwn(protocol.events, event.type)
    ? checkProtocolValue(protocol.events[event.type], event.payload)
    : Result.fail(`This program takes no ${event.type} event.`);

const REFUSALS = {
  unknown_program: "This program doesn't exist or is archived.",
  id_taken: "Another execution already has this id.",
  unavailable: "You may not start, steer or see this execution.",
  invalid_program: "The program is not valid.",
  breaks_callers:
    "This version would break charts that start this program without pinning a version.",
  invalid_input: "The input does not match the program's protocol.",
  invalid_event: "This event does not match the program's protocol.",
  invalid_output: "The output does not match the program's protocol.",
  not_running: "This execution has ended and takes no more events.",
  not_root: "A chart's child is stopped by its chart, not from outside.",
  parked: "An event this execution could not apply waits for someone to retry or discard it.",
  not_uncertain: "This execution's outcome is not uncertain.",
  command_reused: "This command id was already used for a different command.",
  turn_refused: "The execution cannot take this event: its chart loops or exceeds a limit.",
  effect_refused: "The program refused this event.",
  unknown_format:
    "This program version was published in a format this server doesn't read, by a newer T45.",
};
export type RefusalReason = keyof typeof REFUSALS;

export class Refused extends Schema.TaggedError<Refused>()("ProgramRefused", {
  reason: Schema.Literals(Struct.keys(REFUSALS)),
  /** What exactly was wrong, such as the schema mismatch or the chart's problems. */
  detail: Schema.optionalKey(Schema.String),
}) {
  override get message(): string {
    return this.detail === undefined
      ? REFUSALS[this.reason]
      : `${REFUSALS[this.reason]}\n${this.detail}`;
  }
}
