import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

import { Attachment } from "../models/Attachment.ts";
import { ChartAutomationId } from "../models/ChartAutomation.ts";
import { BrowserStep, RecognisedPage } from "../models/BrowserStep.ts";
import {
  BrowserFailed,
  ChartRun,
  ChartRunId,
  Refused,
  RunActor,
  RunDrawing,
} from "../models/ChartRun.ts";
import { Refused as StepRefused } from "../models/Workflow.ts";
import { NotFound } from "./errors.ts";

/** A run as it stands: its actors, the run's own first, each parent before its children. */
export const ChartRunView = Schema.Struct({
  run: ChartRun,
  actors: Schema.Array(RunActor),
  /** The files that it holds, such as those that its data names. */
  files: Schema.Array(Schema.Struct(Struct.pick(Attachment.fields, ["id", "name"]))),
});
export type ChartRunView = typeof ChartRunView.Type;

const errors = Schema.Union([Refused, NotFound]);

/** Runs off a step are for admins, those on a step also for the members who see the step. */
export const ChartRuns = RpcGroup.make(
  /** For admins. `input` is the data of what sets the statechart off, by the names of its fields. */
  Rpc.make("start", {
    payload: { automationId: ChartAutomationId, input: Schema.Json },
    success: Schema.Struct({ runId: ChartRunId }),
    error: errors,
  }),
  /** For admins: the runs of a statechart of its own, newest first, without those inside others. */
  Rpc.make("list", {
    payload: { automationId: ChartAutomationId },
    success: Schema.Array(ChartRun),
    error: NotFound,
  }),
  /** What the run follows. It never changes, so it is read once. */
  Rpc.make("getDrawing", {
    payload: { runId: ChartRunId },
    success: RunDrawing,
    error: NotFound,
  }),
  /** The run, then again after everything that happens in it. */
  Rpc.make("watch", {
    payload: { runId: ChartRunId },
    success: ChartRunView,
    error: NotFound,
    stream: true,
  }),
  /**
   * Sends a message to one of the run's actors: a person's answer, something that happens outside,
   * or `getTryAgainTag`. Refused when that actor doesn't wait for it.
   */
  Rpc.make("send", {
    payload: {
      runId: ChartRunId,
      actor: Schema.String,
      message: Schema.String,
      payload: Schema.Json,
    },
    error: errors,
  }),
  Rpc.make("stop", {
    payload: { runId: ChartRunId },
    error: Schema.Union([StepRefused, NotFound]),
  }),
  /**
   * For an agent that works in a browser: runs a command of Playwright CLI there, and answers with
   * what that prints and the page.
   */
  Rpc.make("runBrowserCommand", {
    payload: { command: Schema.String },
    success: Schema.String,
    error: Schema.Union([BrowserFailed, NotFound]),
  }),
  /** For an agent that draws a statechart: does a step in its own browser, as a run would. */
  Rpc.make("tryBrowserStep", {
    payload: { step: BrowserStep, data: Schema.Json },
    success: RecognisedPage,
    error: Schema.Union([BrowserFailed, NotFound]),
  }),
  /** For admins: the names of the saved logins of websites. */
  Rpc.make("listLogins", { success: Schema.Array(Schema.String), error: NotFound }),
).prefix("chartRuns.");
