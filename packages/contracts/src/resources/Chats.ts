import { Form } from "@opencode/schema/form";
import { Session } from "@opencode/schema/session";
import { SessionMessage } from "@opencode/schema/session-message";
import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

import { ChatAttachment, MESSAGE_MAX_ATTACHMENTS } from "../models/Attachment.ts";
import { ChartAutomationId } from "../models/ChartAutomation.ts";
import {
  Chat,
  ChatId,
  Input,
  InputId,
  InputPayload,
  MESSAGE_MAX_INPUT_CHARS,
  Refused,
  Report,
} from "../models/Chat.ts";
import { StringId, Title, TrimmedNonEmptyString } from "../models/primitives.ts";
import { AccessDenied } from "../auth/Authorization.ts";
import { NotFound } from "./errors.ts";
import { ResultRefused } from "../models/Automation.ts";

/**
 * What T45 keeps in the native user message an input becomes, under its `metadata`: the input as
 * it was sent, since the agent reads it rewritten.
 */
export const InputMetadata = Schema.Struct({ t45: InputPayload });
export type InputMetadata = typeof InputMetadata.Type;

const SessionId = Session.ID.check(Schema.isMaxLength(512));

/** One chat as its list shows it; `lastActivityAt` is its latest message, or its creation. */
export const ChatSummary = Schema.Struct({
  ...Chat.fields,
  agentName: Schema.NullOr(Schema.String),
  projectId: Schema.NullOr(StringId),
  projectName: Schema.NullOr(Schema.String),
});
export type ChatSummary = typeof ChatSummary.Type;

export const ChatList = Schema.Struct({ chats: Schema.Array(ChatSummary) });
export type ChatList = typeof ChatList.Type;

/** A session of the chat: its root, or a subagent session under it, which members only read. */
export const ChatSession = Session.Info.mapFields(Struct.pick(["id", "parentID", "title"]));
export type ChatSession = typeof ChatSession.Type;

/**
 * A message of a session exactly as OpenCode keeps it. `state` is T45's: `live` while OpenCode is
 * still writing it, `settled` once finished or its execution has ended.
 * Reads cut long tool output and text and say so with `isTruncated`; `chats.getMessage` returns
 * it whole.
 */
export const ChatMessage = Schema.Struct({
  sessionId: Session.ID,
  state: Schema.Literals(["live", "settled"]),
  isTruncated: Schema.Boolean,
  message: SessionMessage.Info,
});
export type ChatMessage = typeof ChatMessage.Type;

/** An input T45 saved that the agent hasn't taken up yet; a member can still cancel it. */
export const PendingInput = Schema.Struct({
  inputId: InputId,
  text: Schema.String,
  attachments: Schema.Array(ChatAttachment),
  createdAt: Input.fields.createdAt,
});
export type PendingInput = typeof PendingInput.Type;

/** A question an agent asked in one of the chat's sessions, waiting for an answer. */
export const Question = Schema.Struct({
  sessionId: Session.ID,
  form: Form.Info,
});
export type Question = typeof Question.Type;

/** What `chats.watch` streams for one session of a chat: a snapshot, then changes to it. */
export const ChatEvent = Schema.Union([
  Schema.TaggedStruct("snapshot", {
    chat: ChatSummary,
    sessions: Schema.Array(ChatSession),
    /** The session's latest messages, oldest first. */
    messages: Schema.Array(ChatMessage),
    /** Whether older messages exist; `chats.getHistory` pages them. */
    hasEarlier: Schema.Boolean,
    inputs: Schema.Array(PendingInput),
    questions: Schema.Array(Question),
  }),
  Schema.TaggedStruct("chat", { chat: ChatSummary }),
  Schema.TaggedStruct("sessions", { sessions: Schema.Array(ChatSession) }),
  /** Messages that were added or changed; each replaces the one with its id. */
  Schema.TaggedStruct("messages", { messages: Schema.Array(ChatMessage) }),
  /**
   * Streamed text for a part of a live assistant message: its `ordinal`-th part of `kind`, as
   * OpenCode numbers text and reasoning parts each on their own, not its position in `content`.
   */
  Schema.TaggedStruct("delta", {
    sessionId: Session.ID,
    messageId: SessionMessage.ID,
    ordinal: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
    kind: Schema.Literals(["text", "reasoning"]),
    delta: Schema.String,
  }),
  Schema.TaggedStruct("inputs", { inputs: Schema.Array(PendingInput) }),
  Schema.TaggedStruct("questions", { questions: Schema.Array(Question) }),
]);
export type ChatEvent = typeof ChatEvent.Type;

/** The page of a session's messages before `before`, oldest first. */
export const ChatHistory = Schema.Struct({
  messages: Schema.Array(ChatMessage),
  hasEarlier: Schema.Boolean,
});
export type ChatHistory = typeof ChatHistory.Type;

const ChatErrors = Schema.Union([Refused, NotFound, AccessDenied]);

/** The agents one chats with about something, and the conversations with them there, latest first. */
const AssistantChats = Schema.Struct({
  assistants: Schema.Array(Schema.Struct({ agentId: StringId, name: Schema.String })),
  chats: Schema.Array(
    Schema.Struct({ chatId: ChatId, agentId: StringId, title: Schema.NullOr(Schema.String) }),
  ),
});

const StepChatRef = Schema.Struct({ ticketId: StringId, stepId: StringId });

export const ChatTarget = Schema.Struct({
  agentId: StringId,
  name: Schema.String,
  projectId: Schema.NullOr(StringId),
});
export type ChatTarget = typeof ChatTarget.Type;

export const ReportProgress = Rpc.make("chats.report", {
  payload: { message: Report.fields.message },
  error: ChatErrors,
});

const runReportIn = (language: string) =>
  TrimmedNonEmptyString.annotate({
    description: `The report in ${language}: a Markdown recap of what you did and found, with short paragraphs, lists and labelled links, real newlines, not literal backslash-n sequences, and no enclosing code fence.`,
  });

/** A running agent's report of its run, which replaces the one it wrote before. */
export const WriteRunReport = Rpc.make("chats.writeRunReport", {
  payload: {
    content: runReportIn("English"),
    translations: Schema.Struct({ de: runReportIn("German"), it: runReportIn("Italian") }),
  },
  error: ChatErrors,
});

/** A running agent's result for the run that asked for one; checked against its automation's result schema. */
export const ReturnRunResult = Rpc.make("chats.returnRunResult", {
  payload: {
    result: Schema.Json.annotate({
      description: "Your result, matching the JSON Schema your input gave.",
    }),
  },
  error: Schema.Union([ChatErrors, ResultRefused]),
});

export const Chats = RpcGroup.make(
  Rpc.make("listTargets", { success: Schema.Array(ChatTarget), error: AccessDenied }),
  /**
   * The agents the current user chats with on a ticket step, its conversational members, and
   * their conversations there, latest first.
   */
  Rpc.make("getStepChat", {
    payload: Schema.Struct({ stepId: StringId }),
    success: AssistantChats,
    error: ChatErrors,
  }),
  /** The agents an admin edits a statechart automation's drawing with, and their conversations. */
  Rpc.make("getChartAutomationChat", {
    payload: Schema.Struct({ chartAutomationId: ChartAutomationId }),
    success: AssistantChats,
    error: ChatErrors,
  }),
  /** The page of a session's messages before `before`, its newest page when `before` is absent. */
  Rpc.make("getHistory", {
    payload: { chatId: ChatId, sessionId: SessionId, before: Schema.optional(SessionMessage.ID) },
    success: ChatHistory,
    error: ChatErrors,
  }),
  /** One message of a session, whole. */
  Rpc.make("getMessage", {
    payload: { chatId: ChatId, sessionId: SessionId, messageId: SessionMessage.ID },
    success: ChatMessage,
    error: ChatErrors,
  }),
  /**
   * Streams the chats the current user may open, latest activity first: the list, then again after it
   * changes.
   */
  Rpc.make("watchList", {
    success: ChatList,
    error: AccessDenied,
    stream: true,
  }),
  /**
   * Streams one session of a chat, its root when `sessionId` is absent: a snapshot, then every
   * change to it. Output an execution that didn't finish wrote is dropped with a new snapshot.
   */
  Rpc.make("watch", {
    payload: { chatId: ChatId, sessionId: Schema.optional(SessionId) },
    success: ChatEvent,
    error: ChatErrors,
    stream: true,
  }),
  /** An answer to an agent's question; files go with the answer's text fields, by field key. */
  Rpc.make("answer", {
    payload: {
      chatId: ChatId,
      sessionId: SessionId,
      formId: Form.ID,
      answers: Form.Answer,
      attachments: Schema.Record(Schema.String, Schema.Array(ChatAttachment)),
    },
    error: ChatErrors,
  }),
  Rpc.make("cancel", { payload: { chatId: ChatId, inputId: InputId }, error: ChatErrors }),
  Rpc.make("delete", { payload: { chatId: ChatId }, error: ChatErrors }),
  Rpc.make("dismiss", {
    payload: { chatId: ChatId, sessionId: SessionId, formId: Form.ID },
    error: ChatErrors,
  }),
  Rpc.make("rename", { payload: { chatId: ChatId, title: Title }, error: ChatErrors }),
  /**
   * A member's message to the chat's agent. T45 saves it before answering, and the chat's execution
   * delivers it; repeating it with the same `inputId` is a no-op, and with different
   * content an `input_conflict`. The first message starts the current user's chat with `agentId`.
   */
  Rpc.make("send", {
    payload: {
      chatId: ChatId,
      agentId: Schema.optional(StringId),
      projectId: Schema.optional(StringId),
      /** Holds a new conversation on a ticket step, whose tools its agent gets. */
      step: Schema.optional(StepChatRef),
      /** Holds a new conversation on a statechart automation, whose drawing its agent edits. */
      chartAutomationId: Schema.optional(ChartAutomationId),
      inputId: InputId,
      text: Schema.String.check(Schema.isMaxLength(MESSAGE_MAX_INPUT_CHARS)),
      attachments: InputPayload.fields.attachments.check(
        Schema.isMaxLength(MESSAGE_MAX_ATTACHMENTS),
      ),
    },
    error: ChatErrors,
  }),
  Rpc.make("stop", { payload: { chatId: ChatId }, error: ChatErrors }),
)
  .prefix("chats.")
  .add(ReportProgress, WriteRunReport, ReturnRunResult);
