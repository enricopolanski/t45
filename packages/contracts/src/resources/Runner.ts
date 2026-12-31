import { Form } from "@opencode/schema/form";
import { Session } from "@opencode/schema/session";
import { SessionInbox } from "@opencode/schema/session-inbox";
import { SessionMessage } from "@opencode/schema/session-message";
import { AlreadyStarted, NotRunning, RunEvents } from "@t45/execution-engine/protocol";
import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

import { Agent, AGENT_SETUP_PATHS } from "../models/Agent.ts";
import { ATTACHMENT_MAX_FILE_BYTES } from "../models/Attachment.ts";
import { BrowserStep, RecognisedPage } from "../models/BrowserStep.ts";
import { Capability } from "../models/Capability.ts";
import { CheckFailed, Diagnostic, SourceFiles } from "../models/ChartAutomation.ts";
import { FilesByPath, Translations, TrimmedNonEmptyString } from "../models/primitives.ts";
import { SkillSetup } from "../models/Skill.ts";

/** Files by their path under /work. */
const Files = Schema.Record(Schema.String, Schema.Uint8Array);

export const Message = Schema.Struct({
  id: SessionMessage.ID,
  ...Struct.pick(SessionInbox.UserPayload.fields, ["text", "metadata"]),
});
export type Message = typeof Message.Type;

export const ExecutionRequest = Schema.Struct({
  agent: Schema.Struct({
    ...Struct.pick(Agent.fields, ["instructions", "model", "permissions", "isContainerless"]),
    /** Resolved bundle content; the runner needs no catalogue or capability IDs. */
    capabilities: Schema.Array(
      Schema.Struct(
        Struct.pick(Capability.fields, [
          "files",
          "mcpServers",
          "environment",
          "hosts",
          "secrets",
          "note",
          "skill",
        ]),
      ),
    ),
    files: FilesByPath(AGENT_SETUP_PATHS),
    skills: Schema.Array(SkillSetup),
  }),
  serverUrl: Schema.String,
  /**
   * Whether the runner reaches the server at `serverUrl`, so the agent's requests to T45 go there
   * directly instead of back over the execution's stream. Absent from an older server.
   */
  isServerUrlReachable: Schema.optionalKey(Schema.Boolean),
  /** The browser whose machine the agent works on: that of its statechart's run. */
  browserId: Schema.optionalKey(Schema.String),
  /** Trusted execution bindings used by declarations. */
  context: Schema.Record(Schema.String, Schema.String),
  /** Acts for the execution's member on the server; the VM only ever holds a placeholder. */
  toolToken: Schema.Redacted(Schema.String),
  /** One of the organization's keys for the model's provider; the VM only ever holds a placeholder. */
  providerKey: Schema.Redacted(Schema.String),
  rootId: Session.ID,
  title: Schema.String,
  /**
   * When the agent has a summarizer, what the run is for as people read it, such as its step's
   * description and instructions; null without one.
   */
  summarizerGoal: Schema.NullOr(Schema.String),
  allowQuestions: Schema.Boolean,
  /** The disk the last finished execution left, conversation included; null for a new chat. */
  disk: Schema.NullOr(Schema.Uint8Array),
  /** The messages' files. */
  files: Files,
  messages: Schema.Array(Message),
});
export type ExecutionRequest = typeof ExecutionRequest.Type;
export const ExecutionRequestJson = Schema.fromJsonString(Schema.toCodecJson(ExecutionRequest));

export const SCRIPT_INPUT_FILE = ".t45-input.json";
export const SCRIPT_TEMPLATE_FILE = ".t45-template";
export const SCRIPT_OUTPUT_FILE = ".t45-output";

export const ScriptRequest = Schema.Struct({
  entrypoint: TrimmedNonEmptyString,
  files: FilesByPath([
    ...AGENT_SETUP_PATHS,
    SCRIPT_INPUT_FILE,
    SCRIPT_TEMPLATE_FILE,
    SCRIPT_OUTPUT_FILE,
  ]),
  inputs: Schema.Record(TrimmedNonEmptyString, Schema.Json),
});
export type ScriptRequest = typeof ScriptRequest.Type;

export const ScriptOutputs = Schema.Record(TrimmedNonEmptyString, Schema.Json);

const ScriptFileBytes = Schema.Uint8Array.check(
  Schema.makeFilter(
    (bytes) => bytes.byteLength > 0 && bytes.byteLength <= ATTACHMENT_MAX_FILE_BYTES,
    { expected: "a nonempty file within the attachment size limit" },
  ),
);
export const ScriptFileRequest = Schema.Struct({
  ...ScriptRequest.fields,
  capabilityFiles: Schema.Array(FilesByPath([])),
  template: ScriptFileBytes,
});
export type ScriptFileRequest = typeof ScriptFileRequest.Type;

export const ImplementationRequest = Schema.Struct({
  /** The code of chart.ts, made from the drawing. */
  chart: Schema.String,
  files: SourceFiles,
});
export type ImplementationRequest = typeof ImplementationRequest.Type;

export const ExecutionUpdate = Schema.Union([
  Schema.TaggedStruct("sessions", { sessions: Schema.Array(Session.Info) }),
  Schema.TaggedStruct("messages", {
    sessionId: Session.ID,
    messages: Schema.Array(SessionMessage.Info),
  }),
  Schema.TaggedStruct("delta", {
    sessionId: Session.ID,
    messageId: SessionMessage.ID,
    ordinal: Schema.Int,
    kind: Schema.Literals(["text", "reasoning"]),
    delta: Schema.String,
  }),
  Schema.TaggedStruct("questions", { forms: Schema.Array(Form.Info) }),
  /** What the summarizer says the agent is doing now, in English and translated. */
  Schema.TaggedStruct("progress", {
    message: TrimmedNonEmptyString,
    translations: Translations,
  }),
  /** Keeps the call's connection from going idle while the agent waits. */
  Schema.TaggedStruct("heartbeat", {}),
  /**
   * An HTTP request the agent sent to the T45 server, from a runner whose sandboxes can't reach the
   * server themselves; the server answers it with `respond`.
   */
  Schema.TaggedStruct("serverRequest", {
    requestId: Schema.String,
    method: Schema.String,
    path: Schema.String,
    headers: Schema.Record(Schema.String, Schema.String),
    body: Schema.Uint8Array,
  }),
  Schema.TaggedStruct("finished", {
    outcome: Schema.NullOr(Schema.Literal("failed")),
    disk: Schema.Uint8Array,
  }),
]);
export type ExecutionUpdate = typeof ExecutionUpdate.Type;

/** Whether OpenCode finished writing the message. */
export const isSettled = (message: SessionMessage.Info) => {
  switch (message.type) {
    case "assistant":
      return message.time.completed !== undefined;
    case "shell":
    case "compaction":
      return message.status !== "running";
    default:
      return true;
  }
};

/** Why an execution stopped before it finished, said for whoever reads the run. */
export class ExecutionFailed extends Schema.TaggedError<ExecutionFailed>()("ExecutionFailed", {
  reason: Schema.String,
  /** The machine itself died, so nobody knows how far the work got. */
  isSandboxGone: Schema.optionalKey(Schema.Boolean),
}) {}

export class QuestionGone extends Schema.TaggedError<QuestionGone>()("QuestionGone", {}) {}

export class AnswerInvalid extends Schema.TaggedError<AnswerInvalid>()("AnswerInvalid", {}) {}

/** What checking a chart automation's code finds: mistakes, or the code as one module. */
export const CheckedImplementation = Schema.Struct({
  diagnostics: Schema.Array(Diagnostic),
  /** Null with mistakes. `@t45/execution-engine/guest` says what it can be asked to run. */
  bundle: Schema.NullOr(Schema.String),
});
export type CheckedImplementation = typeof CheckedImplementation.Type;

/** A saved login of a website, which a browser signs in with or goes on with. */
export const BrowserLogin = Schema.Struct({
  name: Schema.String,
  /** An address on the website, the only one where the browser enters the password. */
  website: Schema.String,
  username: Schema.String,
  password: Schema.Redacted(Schema.String),
  /** Empty when the website doesn't ask for it. */
  customerNumber: Schema.String,
  email: Schema.String,
  /** What the browser that last used it kept, such as its cookies. */
  session: Schema.NullOr(Schema.Redacted(Schema.String)),
});
export type BrowserLogin = typeof BrowserLogin.Type;

/** A step in the browser of whoever has the id: a run, or a chat in which statecharts are drawn. */
const BrowserWork = Schema.Struct({
  browserId: Schema.String,
  step: BrowserStep,
  /** The login that the step names, if there is one by that name. */
  login: Schema.NullOr(BrowserLogin),
});
export type BrowserWork = typeof BrowserWork.Type;

/** What only the runner's half of a capability sees: never in a program, a state or the history. */
export const CapabilitySettings = Schema.Union([
  Schema.TaggedStruct("Scripts", { request: ScriptRequest }),
  Schema.TaggedStruct("OpenCode", { request: ExecutionRequest, canChangeKey: Schema.Boolean }),
  Schema.TaggedStruct("Browser", { work: BrowserWork }),
]);
export type CapabilitySettings = typeof CapabilitySettings.Type;

export const RunRequest = Schema.Struct({
  runId: Schema.String,
  code: Schema.String,
  input: Schema.Json,
  capabilities: Schema.Array(
    Schema.Struct({ id: Schema.String, settings: Schema.NullOr(CapabilitySettings) }),
  ),
});
export type RunRequest = typeof RunRequest.Type;

/** Work that a capability has the T45 server do, such as reading a collection. */
export const CapabilityCall = Schema.TaggedStruct("capabilityCall", {
  /** Unique within the run. */
  callId: Schema.String,
  capability: Schema.String,
  tool: Schema.String,
  input: Schema.Json,
});
export type CapabilityCall = typeof CapabilityCall.Type;

/** What the tool's `output` or `error` schema encodes to. */
export const CapabilityAnswer = Schema.Union([
  Schema.TaggedStruct("Done", { output: Schema.Json }),
  Schema.TaggedStruct("Refused", { error: Schema.Json }),
]);
export type CapabilityAnswer = typeof CapabilityAnswer.Type;

/** The page where a step in the browser got no further, for people to see why. */
export const StuckPage = Schema.TaggedStruct("stuckPage", {
  html: Schema.String,
  /** A JPEG; null when the page couldn't be drawn. */
  screenshot: Schema.NullOr(Schema.Uint8Array),
});
export type StuckPage = typeof StuckPage.Type;

/** What a capability tells T45 beside the program's messages, such as an agent's transcript. */
export const RunUpdate = Schema.Union([ExecutionUpdate, StuckPage, CapabilityCall]);
export type RunUpdate = typeof RunUpdate.Type;

export const RunEvent = Schema.Union([
  ...RunEvents,
  Schema.TaggedStruct("Update", { update: RunUpdate }),
]);
export type RunEvent = typeof RunEvent.Type;

const question = { rootId: Session.ID, sessionId: Session.ID, formId: Form.ID };

/**
 * One execution per root session at a time; it lasts as long as its `execute` call. A program's run
 * also lasts as long as its `runProgram` call.
 */
export const RunnerRpcs = RpcGroup.make(
  Rpc.make("runScriptForFile", {
    payload: ScriptFileRequest,
    success: ScriptFileBytes,
    error: ExecutionFailed,
  }),
  /** Typechecks and compiles a chart automation's code, without running it. */
  Rpc.make("checkImplementation", {
    payload: ImplementationRequest,
    success: CheckedImplementation,
    error: CheckFailed,
  }),
  Rpc.make("execute", {
    payload: ExecutionRequest,
    success: ExecutionUpdate,
    error: ExecutionFailed,
    stream: true,
  }),
  Rpc.make("send", { payload: { rootId: Session.ID, message: Message, files: Files } }),
  Rpc.make("answer", {
    payload: { ...question, answer: Form.Answer, files: Files },
    error: Schema.Union([QuestionGone, AnswerInvalid]),
  }),
  Rpc.make("dismiss", { payload: question, error: QuestionGone }),
  Rpc.make("cancel", { payload: { rootId: Session.ID, messageId: SessionMessage.ID } }),
  Rpc.make("respond", {
    payload: {
      rootId: Session.ID,
      requestId: Schema.String,
      status: Schema.Int,
      headers: Schema.Record(Schema.String, Schema.String),
      body: Schema.Uint8Array,
    },
  }),
  Rpc.make("runProgram", {
    payload: RunRequest,
    success: RunEvent,
    error: AlreadyStarted,
    stream: true,
  }),
  Rpc.make("sendToProgram", {
    payload: {
      runId: Schema.String,
      messageId: Schema.String,
      tag: Schema.String,
      payload: Schema.Json,
    },
    error: NotRunning,
  }),
  /** Answers a `capabilityCall` of the run. A call that is over or unknown is ignored. */
  Rpc.make("answerCall", {
    payload: { runId: Schema.String, callId: Schema.String, answer: CapabilityAnswer },
  }),
  /** Returns once the place is gone. */
  Rpc.make("stopProgram", { payload: { runId: Schema.String } }),
  /** A command of Playwright CLI from an agent; answers as that does. */
  Rpc.make("runBrowserCommand", {
    payload: { browserId: Schema.String, command: Schema.String },
    success: Schema.String,
    error: ExecutionFailed,
  }),
  /** Does a step as a run would. */
  Rpc.make("tryBrowserStep", {
    payload: { ...BrowserWork.fields, data: Schema.Json },
    success: RecognisedPage,
    error: ExecutionFailed,
  }),
  /** Answers with what the browser kept of each login, for the next browser that uses it. */
  Rpc.make("closeBrowser", {
    payload: { browserId: Schema.String },
    success: Schema.Array(
      Schema.Struct({ login: Schema.String, session: Schema.Redacted(Schema.String) }),
    ),
  }),
);
