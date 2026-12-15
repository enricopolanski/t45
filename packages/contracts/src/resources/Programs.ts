import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as Schema from "effect/Schema";

import { AccessDenied, AdminOnly } from "../auth/Authorization.ts";
import { Chart } from "../models/Chart.ts";
import { Title } from "../models/primitives.ts";
import {
  Disposition,
  Execution,
  ExecutionStatus,
  Failure,
  HistoryEntry,
  Hold,
  Program,
  ProgramEvent,
  ProgramProtocol,
  ProgramVersion,
  Reconciliation,
  Refused,
  TaskImplementation,
} from "../models/Program.ts";
import { ValueSchema } from "../models/ValueSchema.ts";
import { NotFound } from "./errors.ts";

/** An execution as its caller follows it: running, or how it ended and with what. */
export const ExecutionOutcome = Schema.Struct({
  executionId: Schema.String,
  status: ExecutionStatus,
  /** What it returned, once done. */
  output: Schema.NullOr(Schema.Json),
  failure: Schema.NullOr(Failure),
  /** While it runs: what in its tree waits for someone with control, so it can't go on alone. */
  heldBy: Schema.NullOr(Hold),
});
export type ExecutionOutcome = typeof ExecutionOutcome.Type;

export const outcomeOf = ({
  execution,
  heldBy,
}: {
  readonly execution: Execution;
  readonly heldBy: Hold | null;
}): ExecutionOutcome => ({
  executionId: execution.id,
  status: execution.status,
  output: execution.output,
  failure: execution.failure,
  heldBy,
});

/**
 * One execution as its viewer may see it: what in its tree waits for someone with control, and
 * whether the viewer may stop or settle it.
 */
const ExecutionView = Schema.Struct({
  execution: Execution,
  heldBy: Schema.NullOr(Hold),
  mayControl: Schema.Boolean,
  /** Whether a chart started it, holding it in a slot: a chart there takes events from it alone. */
  hasChartParent: Schema.Boolean,
});

/** A program of the catalog with its protocol, and whether the caller may start it. */
const CatalogEntry = Schema.Struct({
  program: Program,
  protocol: ProgramProtocol,
  mayStart: Schema.Boolean,
});

/**
 * What admins write in the catalog itself: a plain chart, or a person's task. The other kinds
 * publish from their own settings, as saving an agent or an automation does.
 */
const AuthoredImplementation = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("chart"), chart: Chart }),
  TaskImplementation,
]);

/** A task that waits for its assignee, as they see it: what it asks, and the output it takes. */
export const Task = Schema.Struct({
  executionId: Schema.String,
  programId: Schema.String,
  programName: Schema.String,
  instructions: Schema.String,
  input: Schema.Json,
  /** Null when it returns no value: completing it is all it takes. */
  outputSchema: Schema.NullOr(ValueSchema),
  startedAt: Schema.DateTimeUtcFromString,
});
export type Task = typeof Task.Type;

const address = { executionId: Schema.String };
/** Every write names its command, so a repeated request acts once and answers the same. */
const command = { commandId: Schema.String };
const ProgramErrors = Schema.Union([Refused, NotFound]);

/** The most a caller's input or event payload may weigh as JSON: executions keep it in their state. */
const MAX_CALLER_VALUE_BYTES = 256 * 1024;
const utf8 = new TextEncoder();
const CallerValue = Schema.Json.check(
  Schema.makeFilter(
    (value) => utf8.encode(JSON.stringify(value)).byteLength <= MAX_CALLER_VALUE_BYTES,
    { expected: "a value of at most 256 KiB as JSON" },
  ),
);

/**
 * What every program's callers share, people and agents alike, whatever implements it: start a
 * program through its protocol, send its executions events, follow what they emit and how they
 * end, and stop or settle them. Executions are addressed by id; each kind decides who may start
 * it, and each execution who may see, steer and control it.
 */
export const Programs = RpcGroup.make(
  /**
   * Publishes a plain chart or a person's task, or its next version of the same kind: running
   * executions keep theirs. A version that changes what the program takes is refused while a
   * chart starting it at its head sends or hands it what the new protocol doesn't take.
   */
  Rpc.make("publish", {
    payload: {
      programId: Schema.optionalKey(Schema.String),
      name: Title,
      protocol: ProgramProtocol,
      implementation: AuthoredImplementation,
    },
    success: Program,
    error: Refused,
  }),
  /** One version of a program as it runs: its protocol and implementation. */
  Rpc.make("version", {
    payload: {
      programId: Schema.String,
      /** The head when left out. */
      version: Schema.optionalKey(Schema.Int),
    },
    success: ProgramVersion,
    error: ProgramErrors,
  }),
)
  .middleware(AdminOnly)
  .add(
    /** An organization admin's whole catalog; anyone else's, the programs they may start. */
    Rpc.make("list", { success: Schema.Array(CatalogEntry), error: Refused }),
    /** An agent's start runs under its own run, and stops with it. */
    Rpc.make("start", {
      payload: {
        programId: Schema.String,
        /** The version to run; the head when left out. */
        version: Schema.optionalKey(Schema.Int),
        input: CallerValue,
        ...command,
      },
      success: Schema.Struct(address),
      error: ProgramErrors,
    }),
    Rpc.make("send", {
      payload: {
        ...address,
        event: Schema.Struct({ ...ProgramEvent.fields, payload: CallerValue }),
        ...command,
      },
      success: Disposition,
      error: ProgramErrors,
    }),
    Rpc.make("stop", { payload: { ...address, ...command }, error: ProgramErrors }),
    /** Settles a leaf whose outcome is uncertain: runs it again, fails it, or completes it. */
    Rpc.make("reconcile", {
      payload: { ...address, reconciliation: Reconciliation, ...command },
      error: ProgramErrors,
    }),
    /** Tries the event an execution could not apply again, or discards it. */
    Rpc.make("resolveParked", {
      payload: { ...address, action: Schema.Literals(["retry", "discard"]), ...command },
      error: ProgramErrors,
    }),
    Rpc.make("get", { payload: address, success: ExecutionView, error: NotFound }),
    Rpc.make("watch", { payload: address, success: ExecutionView, error: NotFound, stream: true }),
    /** What an execution emitted and received and how it ended, after `afterSeq`. */
    Rpc.make("history", {
      payload: { ...address, afterSeq: Schema.Int },
      success: Schema.Array(HistoryEntry),
      error: NotFound,
    }),
    /** A program's latest executions the caller may see, newest first. */
    Rpc.make("executions", {
      payload: { programId: Schema.String },
      success: Schema.Array(Execution),
    }),
    /**
     * Answers once the execution ends or waits for someone, or as it stands after a while: callers
     * ask again until then, so no request outwaits a proxy's timeout.
     */
    Rpc.make("wait", {
      payload: address,
      success: ExecutionOutcome,
      error: NotFound,
    }),
    /**
     * The tasks that wait for the calling person where they may act, oldest first, then again each
     * time one starts or ends. People only.
     */
    Rpc.make("tasks", { success: Schema.Array(Task), stream: true, error: AccessDenied }),
    /**
     * Completes one of the calling person's tasks with an output its protocol takes. People only.
     */
    Rpc.make("completeTask", {
      payload: { ...address, output: CallerValue, ...command },
      error: Schema.Union([Refused, AccessDenied]),
    }),
  )
  .prefix("programs.");
