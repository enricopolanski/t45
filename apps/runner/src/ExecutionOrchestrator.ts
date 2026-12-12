import {
  type Form,
  Model,
  OpenCode,
  type OpenCodeClient,
  Session,
  SessionMessage,
} from "@opencode/client/effect";
import type { OpenCodeEvent } from "@opencode/protocol/groups/event";
import {
  AnswerInvalid,
  ExecutionFailed,
  type ExecutionRequest,
  type ExecutionUpdate,
  isSettled,
  QuestionGone,
  RunnerRpcs,
} from "@t45/contracts/resources/Runner";
import type * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Latch from "effect/Latch";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import type * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import type * as Scope from "effect/Scope";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as Struct from "effect/Struct";

import { applyCapabilities, type AgentSetup } from "./AgentSetup.ts";
import { isSummarizerSession, makeSummarizer } from "./Summarizer.ts";

/** Connects to the OpenCode a VM or container serves over HTTP, once it and its MCP servers are up. */
export const connectOverHttp = Effect.fnUntraced(function* (
  url: string,
  password: Redacted.Redacted,
  agent: AgentSetup,
) {
  const httpClient = (yield* HttpClient.HttpClient).pipe(
    HttpClient.mapRequest(HttpClientRequest.basicAuth("opencode", password)),
    HttpClient.transformResponse(
      Effect.map((response) => {
        if (!response.headers["content-type"]?.startsWith("text/event-stream")) return response;
        // Opencode sends heartbeats every 15, after 45 we kill the stream.
        return Object.defineProperty(response, "stream", {
          value: response.stream.pipe(Stream.timeout("45 seconds")),
        });
      }),
    ),
  );
  const client = yield* OpenCode.make({ baseUrl: url }).pipe(
    Effect.provideService(HttpClient.HttpClient, httpClient),
  );

  yield* client.server.info().pipe(
    Effect.retry(Schedule.spaced("250 millis")),
    Effect.timeout("1 minute"),
    Effect.catchTags({
      TimeoutError: () =>
        Effect.fail(
          new ExecutionFailed({ reason: "The agent's OpenCode didn't start within a minute." }),
        ),
    }),
  );
  // OpenCode answers before its MCP servers connect, and a turn started then finds no tools.
  // A disabled server never connects.
  const servers = Object.entries(agent.mcpServers)
    .filter(([, server]) => server.disabled !== true)
    .map(([name]) => name);
  if (servers.length > 0) {
    const unconnected = ({ data }: Effect.Success<ReturnType<typeof client.mcp.list>>) =>
      servers.flatMap((name) => {
        const status = data.find((server) => server.name === name)?.status;
        if (status?.status === "connected") return [];
        return [
          status === undefined
            ? `${name} (not started)`
            : "error" in status
              ? `${name} (${status.status}: ${status.error})`
              : `${name} (${status.status})`,
        ];
      });
    // A connected server's tools join OpenCode's tool registry only after a 100 ms debounce, with no
    // signal for it, so the servers must already have been connected one poll earlier.
    let wereConnected = false;
    yield* client.mcp.list().pipe(
      Effect.filterOrFail((listed) => {
        const areConnected = unconnected(listed).length === 0;
        const isSettled = areConnected && wereConnected;
        wereConnected = areConnected;
        return isSettled;
      }),
      Effect.retry(Schedule.spaced("500 millis")),
      Effect.timeout("1 minute"),
      Effect.catchTags({
        TimeoutError: () =>
          client.mcp.list().pipe(
            Effect.flatMap((listed) =>
              Effect.fail(
                new ExecutionFailed({
                  reason: `The agent's tools didn't connect within a minute: ${unconnected(listed).join(", ")}.`,
                }),
              ),
            ),
          ),
      }),
    );
  }
  return client;
});

type ConnectError = Effect.Error<ReturnType<typeof connectOverHttp>>;

/** The OpenCode an execution drives, served over HTTP or in-process; it never uses workspaces. */
export type OpencodeClient = Omit<OpenCodeClient, "workspace">;

class StreamEndedError extends Schema.TaggedError<StreamEndedError>()("StreamEndedError", {}) {}

const IGNORED = new Set([
  "session.inbox.enqueued",
  "session.inbox.cancelled",
  "session.inbox.delivery.changed",
  "session.tool.input.started",
  "session.tool.input.delta",
  "session.tool.input.ended",
  "session.tool.progress",
  "session.compaction.delta",
  "session.step.streamed",
  "session.viewed",
  "session.metadata.updated",
  "session.permissions",
  "session.usage.updated",
  "session.moved",
]);

const makePendingReads = (isInitial = false) => ({
  shouldListSessions: isInitial,
  shouldListForms: isInitial,
  touched: new Map<string, Set<string>>(),
});

const makeSessionReads = (sessionID: Session.ID) => ({
  sessionID,
  cursor: undefined as string | undefined,
  unfinished: new Set<string>(),
});

/**
 * Turns the events' hints into authoritative emits: the chat's sessions, each session's new or
 * changed messages and the open questions. It remembers what
 * it read so a pass only emits what changed, and tells when OpenCode has finished everything.
 */
const createOpencodeReader = (
  client: OpencodeClient,
  rootId: Session.ID,
  emit: (event: ExecutionUpdate) => Effect.Effect<void>,
  summarizer: Effect.Success<ReturnType<typeof makeSummarizer>> | null,
) => {
  const known = new Map<string, ReturnType<typeof makeSessionReads>>([
    [rootId, makeSessionReads(rootId)],
  ]);
  // Events only name what to read. Fold repeated hints into one batch, even during a slow read.
  const changed = Latch.makeUnsafe(true);
  let pending = makePendingReads(true);
  const observe = (event: OpenCodeEvent) => {
    const { type, data } = event;
    if (
      "sessionID" in data &&
      typeof data.sessionID === "string" &&
      summarizer?.isOwn(data.sessionID)
    )
      return Effect.void;
    if (type === "session.text.delta" || type === "session.reasoning.delta")
      return emit({
        _tag: "delta",
        sessionId: data.sessionID,
        messageId: data.assistantMessageID,
        ordinal: data.ordinal,
        kind: type === "session.text.delta" ? "text" : "reasoning",
        delta: data.delta,
      });
    return Effect.sync(() => {
      if (type.startsWith("form.")) pending.shouldListForms = true;
      else if (
        type === "session.created" ||
        type === "session.deleted" ||
        type === "session.renamed"
      )
        pending.shouldListSessions = true;
      else if (
        type.startsWith("session.") &&
        !IGNORED.has(type) &&
        "sessionID" in data &&
        typeof data.sessionID === "string"
      ) {
        const touched = pending.touched.get(data.sessionID) ?? new Set<string>();
        const id =
          ("assistantMessageID" in data ? data.assistantMessageID : undefined) ??
          ("inboxID" in data ? data.inboxID : undefined);
        if (typeof id === "string") touched.add(id);
        pending.touched.set(data.sessionID, touched);
      } else if (!type.startsWith("shell.")) return;
      // A shell event only needs the check for completion.
      changed.openUnsafe();
    });
  };

  // Per subagent session, the background launches (by tool call) and the reports that reached
  // its parent (by message); a session the agent continues launches again.
  const launches = new Map<string, Set<string>>();
  const reports = new Map<string, Set<string>>();
  const add = (map: Map<string, Set<string>>, child: string, id: string) =>
    map.set(child, (map.get(child) ?? new Set()).add(id));

  /** A VM is one chat's, so every session in it is the chat's. */
  const readSessionList = Effect.gen(function* () {
    // Without a cap on `limit`, one answer holds every session.
    const { data: listed } = yield* client.session.list({
      order: "asc",
      limit: Number.MAX_SAFE_INTEGER,
    });
    // The summarizer's sessions are the runner's, not the chat's.
    const sessions = listed.filter((info) => !isSummarizerSession(info));
    for (const { id } of sessions) if (!known.has(id)) known.set(id, makeSessionReads(id));
    yield* emit({ _tag: "sessions", sessions });
  });

  /** Pages forward from where the last pass stood, and reads again what may have changed. */
  const readSession = Effect.fnUntraced(function* (
    sessionId: string,
    touched: ReadonlySet<string> = new Set(),
  ) {
    const session = known.get(sessionId);
    if (!session) return;
    const { sessionID, unfinished } = session;
    const messages: Array<SessionMessage.Info> = [];
    while (true) {
      const { cursor } = session;
      const page = yield* client.message.list(
        cursor === undefined ? { sessionID, order: "asc" } : { sessionID, cursor },
      );
      messages.push(...page.data);
      if (page.cursor.next === undefined) break;
      session.cursor = page.cursor.next;
    }
    const read = new Set<string>(messages.map((message) => message.id));
    for (const id of new Set([...unfinished, ...touched])) {
      if (read.has(id)) continue;
      const message = yield* client.session.message
        .get({ sessionID, messageID: SessionMessage.ID.make(id) })
        .pipe(Effect.asSome, Effect.catchTags({ MessageNotFoundError: () => Effect.succeedNone }));
      if (Option.isSome(message)) messages.push(message.value);
    }
    if (messages.length === 0) return;
    for (const message of messages) {
      if (isSettled(message)) unfinished.delete(message.id);
      else unfinished.add(message.id);
      if (message.type === "assistant") {
        for (const part of message.content) {
          if (
            part.type !== "tool" ||
            part.name !== "subagent" ||
            part.state.status !== "completed" ||
            part.state.metadata?.["status"] !== "running"
          )
            continue;
          const child = part.state.metadata["sessionID"];
          if (typeof child === "string") add(launches, child, part.id);
        }
      } else if (message.type === "synthetic" && message.metadata?.["source"] === "subagent") {
        const child = message.metadata["childID"];
        if (typeof child === "string") add(reports, child, message.id);
      }
    }
    yield* emit({ _tag: "messages", sessionId: sessionID, messages });
    if (summarizer) yield* summarizer.observe(messages);
  });

  const readForms = Effect.gen(function* () {
    const forms: Array<Form.Info> = [];
    for (const { sessionID } of known.values()) {
      forms.push(...(yield* client.session.form.list({ sessionID })));
    }
    yield* emit({ _tag: "questions", forms });
  });

  /**
   * Every message sent and, by OpenCode's own account, nothing running or waiting and every
   * background subagent reported.
   */
  const isDone = Effect.gen(function* () {
    if (Object.keys(yield* client.session.active()).some((id) => !summarizer?.isOwn(id)))
      return false;
    const shells = yield* client.shell.list({});
    if (shells.data.some((shell) => shell.status === "running")) return false;
    for (const { sessionID } of known.values()) {
      const inbox = yield* client.session.inbox.list({ sessionID });
      if (inbox.length > 0) return false;
    }
    return [...launches].every(([child, ids]) => (reports.get(child)?.size ?? 0) >= ids.size);
  });

  const readUntilDone = Effect.gen(function* () {
    while (true) {
      yield* changed.await;
      changed.closeUnsafe();
      const batch = pending;
      pending = makePendingReads();
      if (batch.shouldListSessions || [...batch.touched.keys()].some((id) => !known.has(id)))
        yield* readSessionList;
      for (const [id, touched] of batch.touched) yield* readSession(id, touched);
      if (batch.shouldListForms) yield* readForms;
      if (!(yield* isDone)) continue;
      // Events naming OpenCode's last writes can arrive late.
      yield* readSessionList;
      for (const id of known.keys()) yield* readSession(id);
      yield* readForms;
      if (yield* isDone) {
        const info = yield* client.session.get({ sessionID: rootId });
        return info.outcome === "failed" ? ("failed" as const) : null;
      }
    }
  });

  return { observe, readUntilDone };
};

const isExecutionFailed = Schema.is(ExecutionFailed);

function describeClientError(cause: unknown, operation?: string): string {
  const summary =
    operation === undefined ? "The OpenCode request failed" : `OpenCode could not ${operation}`;
  if (HttpClientError.isHttpClientError(cause)) {
    // Keep diagnostic metadata without including request URLs, headers, or bodies.
    const status = cause.response === undefined ? "" : ` (HTTP ${cause.response.status})`;
    const detail =
      cause.reason._tag === "DecodeError"
        ? "The runner could not decode OpenCode’s response."
        : cause.reason._tag === "TransportError"
          ? "The runner could not connect to OpenCode."
          : `The ${cause.request.method} request raised ${cause.reason._tag}.`;
    return `${summary}${status}. ${detail}`;
  }
  if (Schema.isSchemaError(cause))
    return `${summary}. The request or response did not match its schema.`;
  return `${summary}. The runner log has the details.`;
}

class OpenCodeOperationFailed extends Schema.TaggedError<OpenCodeOperationFailed>()(
  "OpenCodeOperationFailed",
  { reason: Schema.String, cause: Schema.Defect() },
) {}

const runOpenCodeOperation = <A, E extends { readonly _tag: string }, R>(
  operation: string,
  effect: Effect.Effect<A, E, R>,
) =>
  effect.pipe(
    Effect.mapError(
      (error) =>
        new OpenCodeOperationFailed({
          cause: error,
          reason:
            error._tag === "ClientError" && "cause" in error
              ? describeClientError(error.cause, operation)
              : `OpenCode could not ${operation} (${error._tag}).`,
        }),
    ),
  );

/** The runner calls that drive an execution; scripts and relayed server requests are the runner's own. */
const ExecutionRpcs = RunnerRpcs.omit("runScript", "runScriptForFile", "respond");

export class SandboxError extends Schema.TaggedError<SandboxError>()("SandboxError", {
  operation: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `The sandbox's ${this.operation} failed: ${String(this.cause)}`;
  }
}

export const attempt = <A>(operation: string, run: () => Promise<A>) =>
  Effect.tryPromise({ try: run, catch: (cause) => new SandboxError({ operation, cause }) });

/** A started sandbox: its OpenCode, and how to add files and save its disk. */
export interface Sandbox {
  readonly opencode: OpencodeClient;
  readonly write: (path: string, content: Uint8Array) => Effect.Effect<void, SandboxError>;
  readonly save: Effect.Effect<Uint8Array, SandboxError>;
}

/**
 * Where executions run: microsandbox VMs for the local runner, Cloudflare containers for the
 * Worker. `start` gives an execution its sandbox, which lasts as long as the scope; `emit` receives
 * the execution's updates.
 */
export class Sandboxes extends Context.Service<
  Sandboxes,
  {
    readonly start: (
      request: ExecutionRequest,
      agent: AgentSetup,
      emit: (event: ExecutionUpdate) => Effect.Effect<void>,
    ) => Effect.Effect<
      Sandbox,
      SandboxError | ExecutionFailed | Config.ConfigError | ConnectError,
      Scope.Scope | HttpClient.HttpClient
    >;
  }
>()("@t45/runner/ExecutionOrchestrator/Sandboxes") {}

const missingQuestion = {
  FormAlreadySettledError: () => new QuestionGone(),
  FormNotFoundError: () => new QuestionGone(),
  SessionNotFoundError: () => new QuestionGone(),
};

const writeFiles = (sandbox: Sandbox, files: ExecutionRequest["files"]) =>
  Effect.forEach(Object.entries(files), ([path, content]) => sandbox.write(path, content), {
    discard: true,
  });

const prompt = (
  sandbox: Sandbox,
  sessionID: Session.ID,
  message: ExecutionRequest["messages"][number],
) => sandbox.opencode.session.prompt({ ...message, sessionID, delivery: "queue" });

/** The runner calls that drive OpenCode in the sandbox of each execution. */
export const makeExecutions = Effect.gen(function* () {
  const { start } = yield* Sandboxes;
  const activeExecutions = new Map<string, Sandbox>();

  const execute = Effect.fnUntraced(function* (
    request: ExecutionRequest,
    emit: (event: ExecutionUpdate) => Effect.Effect<void>,
  ) {
    const rootId = request.rootId;
    const agent = applyCapabilities(request);
    yield* emit({ _tag: "heartbeat" }).pipe(
      Effect.repeat(Schedule.spaced("15 seconds")),
      Effect.forkScoped,
    );
    const sandbox = yield* start(request, agent, emit);
    const opencodeClient = sandbox.opencode;

    const eventsStream = opencodeClient.event.subscribe();

    const model = Model.Ref.parse(request.agent.model);
    // The summarizer writes one sentence at a time, without the agent's effort variant.
    const summarizer =
      request.summarizerGoal === null
        ? null
        : yield* makeSummarizer(
            opencodeClient,
            Struct.omit(model, ["variant"]),
            request.summarizerGoal,
            emit,
          );
    const reader = createOpencodeReader(opencodeClient, rootId, emit, summarizer);

    /** Until OpenCode is done with every message; returns the rootId's outcome. */
    const startAndTrackSession = Effect.gen(function* () {
      yield* writeFiles(sandbox, request.files);
      yield* runOpenCodeOperation(
        "create the agent session",
        opencodeClient.session.create({
          id: rootId,
          title: request.title,
          model,
          // Session permissions override the agent's ones.
          // Allow tools without approval; commands and file access run safely inside the sandbox.
          permissions: [
            { action: "*", resource: "*", effect: "allow" },
            ...(request.allowQuestions
              ? []
              : [{ action: "question", resource: "*", effect: "deny" } as const]),
          ],
        }),
      );
      yield* runOpenCodeOperation(
        "switch the session to the requested model",
        opencodeClient.session.switchModel({ sessionID: rootId, model }),
      );
      for (const message of request.messages) {
        yield* runOpenCodeOperation("submit the input", prompt(sandbox, rootId, message));
      }
      // It stops with this scope, before the disk is saved.
      if (summarizer !== null) yield* Effect.forkScoped(summarizer.run);
      yield* Effect.acquireRelease(
        Effect.sync(() => activeExecutions.set(rootId, sandbox)),
        () =>
          Effect.sync(() => {
            if (activeExecutions.get(rootId) === sandbox) activeExecutions.delete(rootId);
          }),
      );
      return yield* reader.readUntilDone;
    });

    // Keep the subscription alive from `server.connected` through the final reads, then close it before saving the VM.
    const rootSessionOutcome = yield* Effect.scoped(
      Effect.gen(function* () {
        const [first, remaining] = yield* Stream.peel(eventsStream, Sink.head());
        if (Option.isNone(first) || first.value.type !== "server.connected")
          return yield* new StreamEndedError();
        const receive = remaining.pipe(
          Stream.runForEach(reader.observe),
          Effect.andThen(Effect.fail(new StreamEndedError())),
        );
        return yield* Effect.raceFirst(startAndTrackSession, receive);
      }),
    );
    yield* emit({
      _tag: "finished",
      outcome: rootSessionOutcome,
      disk: yield* sandbox.save,
    });
  });

  return ExecutionRpcs.of({
    execute: (request) =>
      Stream.callback((queue) =>
        execute(request, (event) => Queue.offer(queue, event).pipe(Effect.asVoid)).pipe(
          Effect.scoped,
          Effect.tapError((error) =>
            Effect.logError("An execution failed", { rootId: request.rootId, error }),
          ),
          Effect.mapError((error) =>
            isExecutionFailed(error)
              ? error
              : new ExecutionFailed({
                  reason:
                    error._tag === "OpenCodeOperationFailed"
                      ? error.reason
                      : error._tag === "ClientError"
                        ? describeClientError(error.cause)
                        : `The runner failed: ${"message" in error && error.message ? error.message : error._tag}.`,
                }),
          ),
          Effect.andThen(Queue.end(queue)),
        ),
      ),
    send: ({ rootId, message, files }) =>
      Effect.gen(function* () {
        const execution = activeExecutions.get(rootId);
        if (execution === undefined) return;
        yield* writeFiles(execution, files);
        yield* prompt(execution, rootId, message);
      }).pipe(Effect.orDie),
    cancel: ({ rootId, messageId }) =>
      Effect.suspend(() => {
        const execution = activeExecutions.get(rootId);
        if (execution === undefined) return Effect.void;
        return execution.opencode.session.inbox
          .cancel({ sessionID: rootId, inboxID: messageId })
          .pipe(Effect.orDie);
      }),
    answer: ({ rootId, sessionId, formId, answer, files }) =>
      Effect.gen(function* () {
        const execution = activeExecutions.get(rootId);
        if (execution === undefined) return yield* new QuestionGone();
        yield* writeFiles(execution, files).pipe(Effect.orDie);
        yield* execution.opencode.session.form
          .reply({ sessionID: sessionId, formID: formId, answer })
          .pipe(
            Effect.catchTags(
              {
                FormInvalidAnswerError: () => new AnswerInvalid(),
                ...missingQuestion,
              },
              Effect.die,
            ),
          );
      }),
    dismiss: ({ rootId, sessionId, formId }) =>
      Effect.suspend(() => {
        const execution = activeExecutions.get(rootId);
        if (execution === undefined) return new QuestionGone();
        return execution.opencode.session.form
          .cancel({ sessionID: sessionId, formID: formId })
          .pipe(Effect.catchTags(missingQuestion, Effect.die));
      }),
  });
});
