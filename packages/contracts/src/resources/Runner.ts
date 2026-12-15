import { Form } from "@opencode/schema/form";
import { Session } from "@opencode/schema/session";
import { SessionInbox } from "@opencode/schema/session-inbox";
import { SessionMessage } from "@opencode/schema/session-message";
import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

import { Agent, AGENT_SETUP_PATHS } from "../models/Agent.ts";
import { ATTACHMENT_MAX_FILE_BYTES } from "../models/Attachment.ts";
import { Capability } from "../models/Capability.ts";
import { FilesByPath, Translations, TrimmedNonEmptyString } from "../models/primitives.ts";
import { SkillSetup } from "../models/Skill.ts";

/** Files by their path under /work. */
const Files = Schema.Record(Schema.String, Schema.Uint8Array);

export const Message = Schema.Struct({
  id: SessionMessage.ID,
  ...Struct.pick(SessionInbox.UserPayload.fields, ["text", "metadata"]),
});
export type Message = typeof Message.Type;

/**
 * The most one request to the runner may carry: the Cloudflare runner refuses a larger body, so a
 * turn's request takes waiting messages only while they fit.
 */
export const RUNNER_REQUEST_MAX_BYTES = 64 * 1024 * 1024;

/**
 * The execution a request starts or a later call is about: its root session, and the id the server
 * chose for it. An older server sends no id and means whichever execution the root holds; it has no
 * `attach` or `release`, which always name one.
 */
const executionAddress = { rootId: Session.ID, executionId: Schema.optionalKey(Schema.String) };

export const ExecutionRequest = Schema.Struct({
  ...executionAddress,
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
  /** Trusted execution bindings used by declarations. */
  context: Schema.Record(Schema.String, Schema.String),
  /** Acts for the execution's member on the server; the VM only ever holds a placeholder. */
  toolToken: Schema.Redacted(Schema.String),
  /** One of the organization's keys for the model's provider; the VM only ever holds a placeholder. */
  providerKey: Schema.Redacted(Schema.String),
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
  /** Keeps a follower's connection from going idle while the agent waits. */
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
}) {}

/** The sandbox failed, before what it runs started or under it, rather than that itself: running it again may work. */
export class SandboxUnavailable extends Schema.TaggedError<SandboxUnavailable>()(
  "SandboxUnavailable",
  { reason: Schema.String },
) {}

/**
 * The runner lost touch with the execution, which may run on: on Cloudflare a deployment resets its
 * object, not its container. Following it again tells.
 */
export class ExecutionUnreachable extends Schema.TaggedError<ExecutionUnreachable>()(
  "ExecutionUnreachable",
  { reason: Schema.String },
) {}

/** The runner doesn't hold the execution: it never had it, lost it, or let it go. */
export class ExecutionUnknown extends Schema.TaggedError<ExecutionUnknown>()(
  "ExecutionUnknown",
  {},
) {}

export class QuestionGone extends Schema.TaggedError<QuestionGone>()("QuestionGone", {}) {}

export class AnswerInvalid extends Schema.TaggedError<AnswerInvalid>()("AnswerInvalid", {}) {}

const question = { ...executionAddress, sessionId: Session.ID, formId: Form.ID };

/**
 * One execution per root session at a time, each under an id of its own. The runner acts on the
 * execution a call names and no other: a call about one the root's next execution replaced, such as
 * a release that arrives late, finds none. An execution outlives the streams that follow it: a
 * stream cut short leaves it running, and the server follows it again with `attach`. One nobody
 * follows for a while stops, and an end the server never releases is forgotten.
 */
export const RunnerRpcs = RpcGroup.make(
  Rpc.make("runScript", {
    payload: ScriptRequest,
    success: ScriptOutputs,
    error: Schema.Union([ExecutionFailed, SandboxUnavailable]),
  }),
  Rpc.make("runScriptForFile", {
    payload: ScriptFileRequest,
    success: ScriptFileBytes,
    error: ExecutionFailed,
  }),
  /**
   * Starts the root's next execution and follows it to its end. One still running for the root
   * stops first: the release that stops it may still be on its way.
   */
  Rpc.make("execute", {
    payload: ExecutionRequest,
    success: ExecutionUpdate,
    error: Schema.Union([ExecutionFailed, SandboxUnavailable, ExecutionUnreachable]),
    stream: true,
  }),
  /**
   * Follows the execution from where it stands: what it wrote, read in full, then its updates to
   * its end. An ended one answers with what it wrote and its end, kept until released.
   */
  Rpc.make("attach", {
    payload: { rootId: Session.ID, executionId: Schema.String },
    success: ExecutionUpdate,
    error: Schema.Union([
      ExecutionFailed,
      SandboxUnavailable,
      ExecutionUnreachable,
      ExecutionUnknown,
    ]),
    stream: true,
  }),
  /** The server needs nothing more from the execution: it stops if it runs, and its end is forgotten. */
  Rpc.make("release", { payload: { rootId: Session.ID, executionId: Schema.String } }),
  Rpc.make("send", { payload: { ...executionAddress, message: Message, files: Files } }),
  Rpc.make("answer", {
    payload: { ...question, answer: Form.Answer, files: Files },
    error: Schema.Union([QuestionGone, AnswerInvalid]),
  }),
  Rpc.make("dismiss", { payload: question, error: QuestionGone }),
  Rpc.make("respond", {
    payload: {
      ...executionAddress,
      requestId: Schema.String,
      status: Schema.Int,
      headers: Schema.Record(Schema.String, Schema.String),
      body: Schema.Uint8Array,
    },
  }),
);
