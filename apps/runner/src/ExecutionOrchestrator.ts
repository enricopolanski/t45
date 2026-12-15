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
  ExecutionUnknown,
  type ExecutionUpdate,
  isSettled,
  QuestionGone,
  RunnerRpcs,
  SandboxUnavailable,
} from "@t45/contracts/resources/Runner";
import * as Cause from "effect/Cause";
import type * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import type * as Redacted from "effect/Redacted";
import type * as Rpc from "effect/rpc/Rpc";
import type * as RpcGroup from "effect/rpc/RpcGroup";
import * as Schedule from "effect/Schedule";
import type * as Scope from "effect/Scope";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as Struct from "effect/Struct";
import type * as Take from "effect/Take";

import { applyCapabilities, type AgentSetup } from "./AgentSetup.ts";
import { isSummarizerSession, makeSummarizer } from "./Summarizer.ts";

/** Connects to the OpenCode a VM or container serves over HTTP, once it and its MCP servers are up. */
export const connectOverHttp = Effect.fnUntraced(function* (
  url: string,
  password: Redacted.Redacted,
  mcpServers: AgentSetup["mcpServers"],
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
  const servers = Object.entries(mcpServers)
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

/** What changed since the last pass and has to be fetched again: events only say where to look. */
class PendingReads {
  /** Each session's messages, with the message ids its events named. */
  readonly messagesToRead = new Map<string, Set<string>>();

  shouldReadSessionList: boolean;
  shouldReadQuestions: boolean;

  constructor(shouldReadSessionList = false, shouldReadQuestions = false) {
    this.shouldReadSessionList = shouldReadSessionList;
    this.shouldReadQuestions = shouldReadQuestions;
  }

  get isEmpty() {
    return (
      !this.shouldReadSessionList && !this.shouldReadQuestions && this.messagesToRead.size === 0
    );
  }

  add(event: OpenCodeEvent) {
    const type = event.type;
    if (type.startsWith("form.")) {
      this.shouldReadQuestions = true;
      return;
    }
    if (!type.startsWith("session.") || IGNORED.has(type)) return;
    if (!("sessionID" in event.data) || typeof event.data.sessionID !== "string") return;
    if (type === "session.created" || type === "session.deleted" || type === "session.renamed") {
      this.shouldReadSessionList = true;
      return;
    }
    const touched = this.messagesToRead.get(event.data.sessionID) ?? new Set<string>();
    const id =
      ("assistantMessageID" in event.data ? event.data.assistantMessageID : undefined) ??
      ("inboxID" in event.data ? event.data.inboxID : undefined);
    if (typeof id === "string") touched.add(id);
    this.messagesToRead.set(event.data.sessionID, touched);
  }
}

/**
 * Turns the events' hints into authoritative emits: the chat's sessions, each session's new or
 * changed messages and the open questions. It remembers what
 * it read so a pass only emits what changed, and tells when OpenCode has finished everything.
 */
const createOpencodeReader = (
  client: OpencodeClient,
  rootId: Session.ID,
  emit: (event: ExecutionUpdate) => Effect.Effect<void>,
  isSummarizer: (sessionId: string) => boolean,
) => {
  /** The root and every session listed since. */
  const known = new Set<string>([rootId]);
  /** Where paging each session's messages stood after the last read. */
  const cursors = new Map<string, string>();
  /** Per session, the messages still streaming, read again until they settle. */
  const unfinished = new Map<string, Set<string>>();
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
    for (const info of sessions) known.add(info.id);
    yield* emit({ _tag: "sessions", sessions });
  });

  /** Pages forward from where the last pass stood, and reads again what may have changed. */
  const readSession = Effect.fnUntraced(function* (
    sessionId: string,
    touched: ReadonlySet<string>,
  ) {
    const sessionID = Session.ID.make(sessionId);
    const messages: Array<SessionMessage.Info> = [];
    let cursor = cursors.get(sessionId);
    while (true) {
      const page = yield* client.message.list(
        cursor === undefined ? { sessionID, order: "asc" } : { sessionID, cursor },
      );
      messages.push(...page.data);
      if (page.cursor.next === undefined) break;
      cursor = page.cursor.next;
    }
    if (cursor !== undefined) cursors.set(sessionId, cursor);
    const pending = unfinished.get(sessionId) ?? new Set<string>();
    unfinished.set(sessionId, pending);
    const read = new Set<string>(messages.map((message) => message.id));
    for (const id of new Set([...pending, ...touched])) {
      if (read.has(id)) continue;
      const message = yield* client.session.message
        .get({ sessionID, messageID: SessionMessage.ID.make(id) })
        .pipe(Effect.asSome, Effect.catchTags({ MessageNotFoundError: () => Effect.succeedNone }));
      if (Option.isSome(message)) messages.push(message.value);
    }
    if (messages.length === 0) return;
    for (const message of messages) {
      if (isSettled(message)) pending.delete(message.id);
      else pending.add(message.id);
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
  });

  const readForms = Effect.gen(function* () {
    const forms: Array<Form.Info> = [];
    for (const sessionId of known) {
      forms.push(...(yield* client.session.form.list({ sessionID: sessionId })));
    }
    yield* emit({ _tag: "questions", forms });
  });

  /**
   * Every message sent and, by OpenCode's own account, nothing running or waiting and every
   * background subagent reported.
   */
  const isDone = Effect.gen(function* () {
    if (Object.keys(yield* client.session.active()).some((id) => !isSummarizer(id))) return false;
    const shells = yield* client.shell.list({});
    if (shells.data.some((shell) => shell.status === "running")) return false;
    for (const sessionId of known) {
      const inbox = yield* client.session.inbox.list({ sessionID: Session.ID.make(sessionId) });
      if (inbox.length > 0) return false;
    }
    return [...launches].every(([child, ids]) => (reports.get(child)?.size ?? 0) >= ids.size);
  });

  /** Everything the chat holds now, from its start, as for someone who saw none of it. */
  const readEverything = Effect.gen(function* () {
    cursors.clear();
    yield* readSessionList;
    for (const sessionId of known) yield* readSession(sessionId, new Set());
    yield* readForms;
  });

  return {
    known: known as ReadonlySet<string>,
    readSessionList,
    readSession,
    readForms,
    readEverything,
    isDone,
  };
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

const isOpenCodeOperationFailed = Schema.is(OpenCodeOperationFailed);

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

/** The runner calls that drive an execution; scripts are the runner's own. */
const ExecutionRpcs = RunnerRpcs.omit("runScript", "runScriptForFile");
type ExecutionRpc = RpcGroup.Rpcs<typeof ExecutionRpcs>;

export class SandboxError extends Schema.TaggedError<SandboxError>()("SandboxError", {
  operation: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `The sandbox's ${this.operation} failed: ${String(this.cause)}`;
  }
}

const isSandboxError = Schema.is(SandboxError);

/** A started sandbox: its OpenCode, and how to add files and save its disk. */
export interface Sandbox {
  readonly opencode: OpencodeClient;
  readonly write: (
    path: string,
    content: Uint8Array,
  ) => Effect.Effect<void, SandboxError | ExecutionFailed>;
  readonly save: Effect.Effect<Uint8Array, SandboxError>;
}

/**
 * Where executions run: microsandbox VMs for the local runner, Cloudflare containers for the
 * Worker. `start` gives an execution its sandbox, which lasts as long as the scope.
 */
export class Sandboxes extends Context.Service<
  Sandboxes,
  {
    readonly start: (
      request: ExecutionRequest,
      agent: AgentSetup,
    ) => Effect.Effect<
      Sandbox,
      SandboxError | ExecutionFailed | Config.ConfigError | ConnectError,
      Scope.Scope | HttpClient.HttpClient
    >;
  }
>()("@t45/runner/ExecutionOrchestrator/Sandboxes") {}

/**
 * How long an execution runs with nobody following it, and how long an end the server never
 * released is kept: longer than a server takes to restart and take its claims over.
 */
const UNATTENDED = Duration.minutes(10);
/** How often a follower hears from the runner while nothing else happens. */
const HEARTBEAT = Duration.seconds(15);
const HEARTBEAT_TAKE: Take.Take<ExecutionUpdate> = [{ _tag: "heartbeat" }];
/** How long a request the agent's tools sent for T45 waits for the server's answer. */
const RELAY_TIMEOUT = Duration.minutes(10);

/** A request for T45 from the agent's tools, passed to the server over a stream following the execution. */
export type ServerRequest = Omit<
  Extract<ExecutionUpdate, { _tag: "serverRequest" }>,
  "_tag" | "requestId"
>;
export type ServerResponse = Omit<
  Rpc.Payload<Rpc.ExtractTag<ExecutionRpc, "respond">>,
  keyof ExecutionAddress | "requestId"
>;

const emptyResponse = (status: number): ServerResponse => ({
  status,
  headers: {},
  body: new Uint8Array(),
});

/** Why an execution ended without finishing: what it ran failed, or its sandbox did. */
type Failure = ExecutionFailed | SandboxUnavailable;
/** What a follower of an ended execution receives: what it wrote, read in full, and its end; or why it failed. */
export type End = Exit.Exit<ReadonlyArray<ExecutionUpdate>, Failure>;

type Emit = (update: ExecutionUpdate) => Effect.Effect<void>;

/** The execution a call is about; one without an id, from an older server, means whichever its root holds. */
export type ExecutionAddress = Pick<ExecutionRequest, "rootId" | "executionId">;

/** One root's execution, from the call that starts it until the runner lets it go. */
interface Execution {
  readonly address: ExecutionAddress;
  /** Its updates for the streams following it; the last one ends them. */
  readonly updates: PubSub.PubSub<Take.Take<ExecutionUpdate, Failure>>;
  /** The agent's requests for T45 awaiting the server's answer, by request id. */
  readonly relayed: Map<string, Deferred.Deferred<ServerResponse>>;
  /** While its session runs: its OpenCode, how to add files, and how to have everything read again. */
  live: {
    readonly opencode: OpencodeClient;
    readonly writeFiles: (
      files: ExecutionRequest["files"],
    ) => Effect.Effect<void, SandboxError | ExecutionFailed>;
    readonly readAll: Effect.Effect<void>;
  } | null;
  end: End | null;
  fiber: Fiber.Fiber<unknown, unknown> | null;
  followers: number;
  /** Lets it go: once nobody follows it while it runs, and once it ended. */
  deadline: Fiber.Fiber<void> | null;
}

/** Why an execution failed, said for whoever reads the run. */
const failureOf = (error: { readonly _tag: string }): Failure =>
  isExecutionFailed(error)
    ? error
    : isSandboxError(error)
      ? new SandboxUnavailable({ reason: error.message })
      : new ExecutionFailed({
          reason: isOpenCodeOperationFailed(error)
            ? error.reason
            : error._tag === "ClientError" && "cause" in error
              ? describeClientError(error.cause)
              : `The runner failed: ${"message" in error && typeof error.message === "string" && error.message ? error.message : error._tag}.`,
        });

/**
 * The runner calls that drive OpenCode in the sandbox of each execution. `keep` holds an ended
 * execution's end where it outlasts the runner's memory, and is told (null) when the runner lets
 * the execution go.
 */
export const makeExecutions = (
  keep: (address: ExecutionAddress, end: End | null) => Effect.Effect<void> = () => Effect.void,
) =>
  Effect.gen(function* () {
    const { start } = yield* Sandboxes;
    const executions = new Map<string, Execution>();
    let relays = 0;

    const failRelayed = (execution: Execution) =>
      Effect.forEach(
        execution.relayed.values(),
        (answer) => Deferred.succeed(answer, emptyResponse(503)),
        { discard: true },
      );

    /** Stops the execution if it runs, waits until its sandbox is gone, and forgets its end. */
    const stop = (execution: Execution) =>
      Effect.gen(function* () {
        const { deadline, fiber } = execution;
        execution.deadline = null;
        if (deadline !== null) yield* Fiber.interrupt(deadline);
        if (fiber !== null) yield* Fiber.interrupt(fiber);
        yield* keep(execution.address, null);
      });

    /** The runner lets the execution go, unless the root's next one already took its place. */
    const forget = (execution: Execution) =>
      Effect.suspend(() => {
        const { rootId } = execution.address;
        if (executions.get(rootId) !== execution) return Effect.void;
        executions.delete(rootId);
        return stop(execution);
      });

    /** Lets the execution go after a while, unless someone follows it meanwhile while it runs. */
    const arm = (execution: Execution) =>
      Effect.gen(function* () {
        if (execution.deadline !== null) return;
        execution.deadline = yield* Effect.forkDetach(
          Effect.sleep(UNATTENDED).pipe(
            Effect.andThen(
              Effect.suspend(() => {
                execution.deadline = null;
                return forget(execution);
              }),
            ),
          ),
        );
      });
    const disarm = (execution: Execution) =>
      Effect.suspend(() => {
        const deadline = execution.deadline;
        execution.deadline = null;
        return deadline === null ? Effect.void : Fiber.interrupt(deadline).pipe(Effect.asVoid);
      });

    /** Tells the execution's followers how it ended, and keeps that until the runner lets it go. */
    const settle = (execution: Execution, exit: End) =>
      Effect.gen(function* () {
        execution.live = null;
        execution.fiber = null;
        yield* failRelayed(execution);
        // Stopped: the runner let it go.
        if (Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)) {
          yield* PubSub.publish(
            execution.updates,
            Exit.fail(new ExecutionFailed({ reason: "The execution was stopped." })),
          );
          return;
        }
        if (Exit.isFailure(exit))
          yield* Effect.logError("An execution failed", {
            ...execution.address,
            cause: exit.cause,
          });
        const end: End = Exit.isSuccess(exit)
          ? exit
          : Exit.fail(
              Option.getOrElse(
                Cause.findErrorOption(exit.cause),
                () =>
                  new ExecutionFailed({
                    reason: "The runner failed unexpectedly. The runner log has the details.",
                  }),
              ),
            );
        execution.end = end;
        yield* keep(execution.address, end);
        yield* PubSub.publish(execution.updates, Exit.asVoid(end));
        yield* arm(execution);
      });

    /**
     * Runs `body` as the root's execution in place of one still running; it outlives the calls
     * following it. `body` emits its updates and returns what a follower that joins after its end
     * receives. The runner holds the execution at once, so a call finds it while the one before it
     * still stops. Stopped itself meanwhile, it ends only after that one, so whoever waits for it
     * waits for both.
     */
    const launch = <E extends { readonly _tag: string }, R>(
      address: ExecutionAddress,
      body: (
        execution: Execution,
        emit: Emit,
      ) => Effect.Effect<ReadonlyArray<ExecutionUpdate>, E, R>,
    ) =>
      Effect.gen(function* () {
        const execution: Execution = {
          address,
          updates: yield* PubSub.unbounded<Take.Take<ExecutionUpdate, Failure>>(),
          relayed: new Map(),
          live: null,
          end: null,
          fiber: null,
          followers: 0,
          deadline: null,
        };
        const previous = executions.get(address.rootId);
        executions.set(address.rootId, execution);
        const emit: Emit = (update) =>
          PubSub.publish(execution.updates, [update]).pipe(Effect.asVoid);
        execution.fiber = yield* Effect.forkDetach(
          (previous === undefined ? Effect.void : Effect.uninterruptible(stop(previous))).pipe(
            Effect.andThen(body(execution, emit)),
            Effect.scoped,
            Effect.mapError(failureOf),
            Effect.onExit((exit) => settle(execution, exit)),
          ),
        );
        return execution;
      });

    /** The execution from where it stands, then its updates to its end; once ended, what it kept. */
    const follow = (execution: Execution, isJoining: boolean) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const subscription = yield* PubSub.subscribe(execution.updates);
          if (execution.end !== null)
            return Exit.isSuccess(execution.end)
              ? Stream.fromIterable(execution.end.value)
              : Stream.failCause(execution.end.cause);
          yield* Effect.acquireRelease(
            Effect.sync(() => void execution.followers++).pipe(Effect.andThen(disarm(execution))),
            () =>
              Effect.gen(function* () {
                execution.followers--;
                if (
                  execution.followers > 0 ||
                  execution.end !== null ||
                  executions.get(execution.address.rootId) !== execution
                )
                  return;
                // Nobody can answer the agent's requests for T45 now.
                yield* failRelayed(execution);
                yield* arm(execution);
              }),
          );
          if (isJoining && execution.live !== null) yield* execution.live.readAll;
          return Stream.fromSubscription(subscription).pipe(
            // A follower hears from the runner while nothing else happens, and nothing after the end.
            Stream.merge(Stream.tick(HEARTBEAT).pipe(Stream.as(HEARTBEAT_TAKE))),
            Stream.flattenTake,
          );
        }),
      );

    /**
     * Follows OpenCode's work in the sandbox until it is done, then reads everything for followers
     * that join after the end, saves the disk and finishes. `begin` starts the work once OpenCode's
     * events are heard; `isReadAllDue` reads everything first, for a session already under way.
     */
    const track = <E, R>(
      execution: Execution,
      emit: Emit,
      sandbox: Sandbox,
      summarizer: Effect.Success<ReturnType<typeof makeSummarizer>> | null,
      begin: Effect.Effect<void, E, R>,
      isReadAllDue: boolean,
    ) =>
      Effect.gen(function* () {
        const { rootId } = execution.address;
        const opencodeClient = sandbox.opencode;
        const mailbox = yield* Queue.unbounded<OpenCodeEvent | "readAll">();
        const isSummarizer = (sessionId: string) => summarizer?.isOwn(sessionId) ?? false;
        const reader = createOpencodeReader(
          opencodeClient,
          rootId,
          (event) =>
            event._tag === "messages" && summarizer !== null
              ? Effect.andThen(emit(event), summarizer.observe(event.messages))
              : emit(event),
          isSummarizer,
        );
        let pendingReads = new PendingReads(true, true);
        let isFullReadDue = isReadAllDue;
        const take = (mail: OpenCodeEvent | "readAll") => {
          if (mail === "readAll") isFullReadDue = true;
          else pendingReads.add(mail);
        };
        const writeFiles = (files: ExecutionRequest["files"]) =>
          Effect.forEach(Object.entries(files), ([path, content]) => sandbox.write(path, content), {
            discard: true,
          });

        /** Until OpenCode is done with every message; returns the rootId's outcome. */
        const trackSession = Effect.gen(function* () {
          yield* begin;
          execution.live = {
            opencode: opencodeClient,
            writeFiles,
            readAll: Queue.offer(mailbox, "readAll").pipe(Effect.asVoid),
          };
          while (true) {
            for (const mail of yield* Queue.clear(mailbox)) take(mail);
            if (isFullReadDue) {
              // Someone joined: everything again, which covers what was pending.
              isFullReadDue = false;
              yield* reader.readEverything;
            } else {
              if (
                pendingReads.shouldReadSessionList ||
                [...pendingReads.messagesToRead.keys()].some(
                  (sessionId) => !reader.known.has(sessionId),
                )
              )
                yield* reader.readSessionList;
              for (const [sessionId, touched] of pendingReads.messagesToRead) {
                if (reader.known.has(sessionId)) yield* reader.readSession(sessionId, touched);
              }
              if (pendingReads.shouldReadQuestions) yield* reader.readForms;
            }
            pendingReads = new PendingReads();
            if (yield* reader.isDone) {
              // Events naming OpenCode's last writes can arrive late.
              yield* reader.readSessionList;
              for (const sessionId of reader.known) yield* reader.readSession(sessionId, new Set());
              yield* reader.readForms;
              if (yield* reader.isDone) {
                const info = yield* opencodeClient.session.get({ sessionID: rootId });
                return info.outcome === "failed" ? ("failed" as const) : null;
              }
            }
            // Ignored events do not need another pass; a shell event reads nothing, but `done` asks about shells.
            while (true) {
              const mail = yield* Queue.take(mailbox);
              take(mail);
              if (
                isFullReadDue ||
                !pendingReads.isEmpty ||
                (mail !== "readAll" && mail.type.startsWith("shell."))
              )
                break;
            }
          }
        });

        /** OpenCode's events after the `server.connected` they open with, for the scope's life. */
        const subscribe = Effect.gen(function* () {
          const [first, remaining] = yield* Stream.peel(
            opencodeClient.event.subscribe(),
            Sink.head(),
          );
          if (Option.isNone(first) || first.value.type !== "server.connected")
            return yield* new StreamEndedError();
          return remaining;
        });
        const receive = (events: Effect.Success<typeof subscribe>) =>
          events.pipe(
            // The summarizer's own sessions never reach the chat.
            Stream.filter(
              (event) =>
                !("sessionID" in event.data) ||
                typeof event.data.sessionID !== "string" ||
                !isSummarizer(event.data.sessionID),
            ),
            Stream.runForEach((event) =>
              event.type === "session.text.delta" || event.type === "session.reasoning.delta"
                ? emit({
                    _tag: "delta",
                    sessionId: event.data.sessionID,
                    messageId: event.data.assistantMessageID,
                    ordinal: event.data.ordinal,
                    kind: event.type === "session.text.delta" ? "text" : "reasoning",
                    delta: event.data.delta,
                  })
                : Queue.offer(mailbox, event),
            ),
            // A stream cut short, as by a connection reset, ends as a closed one does.
            Effect.catchTags({ ClientError: () => Effect.void }),
          );
        // Events lost with a stream that ended, as a connection can, while the session went on:
        // subscribed again, everything is read again. Only an OpenCode that no longer answers, or a
        // session gone from it, ends it.
        const resubscribe = Effect.scoped(
          Effect.gen(function* () {
            const events = yield* subscribe;
            yield* opencodeClient.session.get({ sessionID: rootId }).pipe(
              Effect.catchTags({
                SessionNotFoundError: () =>
                  new ExecutionFailed({ reason: "The agent's session is gone from its sandbox." }),
              }),
            );
            yield* Queue.offer(mailbox, "readAll");
            yield* receive(events);
          }),
        );

        // Keep the subscription alive from `server.connected` through the final reads, then close it before saving the VM.
        const outcome = yield* Effect.scoped(
          Effect.gen(function* () {
            const events = yield* subscribe;
            return yield* Effect.raceFirst(
              trackSession,
              Effect.andThen(receive(events), Effect.forever(resubscribe)),
            );
          }),
        );
        execution.live = null;
        // A follower that joins after the end gets everything, read before the sandbox goes.
        const kept: Array<ExecutionUpdate> = [];
        yield* createOpencodeReader(
          opencodeClient,
          rootId,
          (update) => Effect.sync(() => void kept.push(update)),
          isSummarizer,
        ).readEverything;
        const finished: ExecutionUpdate = {
          _tag: "finished",
          outcome,
          disk: yield* sandbox.save,
        };
        yield* emit(finished);
        return [...kept, finished];
      });

    /** A new sandbox for the request, with its session started and followed to its end. */
    const run = (request: ExecutionRequest) => (execution: Execution, emit: Emit) =>
      Effect.gen(function* () {
        const rootId = request.rootId;
        // A capability that doesn't fit the agent, such as one binding what no execution has, says
        // why in the run's report.
        const agent = yield* Effect.try({
          try: () => applyCapabilities(request),
          catch: (error) =>
            new ExecutionFailed({ reason: error instanceof Error ? error.message : String(error) }),
        });
        const sandbox = yield* start(request, agent);
        const opencodeClient = sandbox.opencode;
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
        const begin = Effect.gen(function* () {
          for (const [path, content] of Object.entries(request.files))
            yield* sandbox.write(path, content);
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
            yield* runOpenCodeOperation(
              "submit the input",
              opencodeClient.session.prompt({ ...message, sessionID: rootId, delivery: "queue" }),
            );
          }
          // It stops with the events' scope, before the disk is saved.
          if (summarizer !== null) yield* Effect.forkScoped(summarizer.run);
        });
        return yield* track(execution, emit, sandbox, summarizer, begin, false);
      });

    /**
     * Follows a session a sandbox already runs, as when the runner lost track of it, from a full
     * read to its end; `connect` reaches the sandbox again.
     */
    const resume = <E extends { readonly _tag: string }, R>(
      address: ExecutionAddress,
      connect: Effect.Effect<Sandbox, E, R>,
    ) =>
      launch(address, (execution, emit) =>
        Effect.flatMap(connect, (sandbox) =>
          track(execution, emit, sandbox, null, Effect.void, true),
        ),
      );

    /** Passes a request for T45 from the agent's tools to the server over a stream following the execution, and waits for its answer. */
    const relay = (rootId: string, request: ServerRequest) =>
      Effect.gen(function* () {
        const execution = executions.get(rootId);
        // Nobody follows it to answer.
        if (execution === undefined || execution.followers === 0 || execution.live === null)
          return emptyResponse(503);
        const requestId = String(++relays);
        const answer = yield* Deferred.make<ServerResponse>();
        execution.relayed.set(requestId, answer);
        yield* PubSub.publish(execution.updates, [
          { _tag: "serverRequest", requestId, ...request },
        ]);
        return yield* Deferred.await(answer).pipe(
          Effect.timeoutOrElse({
            duration: RELAY_TIMEOUT,
            orElse: () => Effect.succeed(emptyResponse(504)),
          }),
          Effect.ensuring(Effect.sync(() => execution.relayed.delete(requestId))),
        );
      });

    /** The execution a call is about, while the runner holds it. */
    const findExecution = ({ rootId, executionId }: ExecutionAddress) => {
      const execution = executions.get(rootId);
      return executionId === undefined || execution?.address.executionId === executionId
        ? execution
        : undefined;
    };
    const liveOf = (address: ExecutionAddress) => findExecution(address)?.live ?? null;

    return {
      handlers: ExecutionRpcs.of({
        execute: (request) =>
          Stream.unwrap(
            Effect.map(
              // Not the whole request, whose disk and files the execution would keep in memory.
              launch(Struct.pick(request, ["rootId", "executionId"]), run(request)),
              (execution) => follow(execution, false),
            ),
          ),
        attach: (address) =>
          Stream.suspend((): Stream.Stream<ExecutionUpdate, Failure | ExecutionUnknown> => {
            const execution = findExecution(address);
            return execution === undefined
              ? Stream.fail(new ExecutionUnknown())
              : follow(execution, true);
          }),
        release: (address) =>
          Effect.suspend(() => {
            const execution = findExecution(address);
            return execution === undefined ? Effect.void : forget(execution);
          }),
        send: ({ message, files, ...address }) =>
          Effect.gen(function* () {
            const live = liveOf(address);
            if (live === null) return;
            yield* live.writeFiles(files);
            yield* live.opencode.session.prompt({
              ...message,
              sessionID: address.rootId,
              delivery: "queue",
            });
          }).pipe(Effect.orDie),
        answer: ({ sessionId, formId, answer, files, ...address }) =>
          Effect.gen(function* () {
            const live = liveOf(address);
            if (live === null) return yield* new QuestionGone();
            yield* live.writeFiles(files).pipe(Effect.orDie);
            yield* live.opencode.session.form
              .reply({ sessionID: sessionId, formID: formId, answer })
              .pipe(
                Effect.catchTags(
                  {
                    FormInvalidAnswerError: () => new AnswerInvalid(),
                    FormAlreadySettledError: () => new QuestionGone(),
                    FormNotFoundError: () => new QuestionGone(),
                    SessionNotFoundError: () => new QuestionGone(),
                  },
                  Effect.die,
                ),
              );
          }),
        dismiss: ({ sessionId, formId, ...address }) =>
          Effect.suspend(() => {
            const live = liveOf(address);
            if (live === null) return new QuestionGone();
            return live.opencode.session.form.cancel({ sessionID: sessionId, formID: formId }).pipe(
              Effect.catchTags(
                {
                  FormAlreadySettledError: () => new QuestionGone(),
                  FormNotFoundError: () => new QuestionGone(),
                  SessionNotFoundError: () => new QuestionGone(),
                },
                Effect.die,
              ),
            );
          }),
        respond: ({ requestId, status, headers, body, ...address }) =>
          Effect.suspend(() => {
            const answer = findExecution(address)?.relayed.get(requestId);
            return answer === undefined
              ? Effect.void
              : Deferred.succeed(answer, { status, headers, body }).pipe(Effect.asVoid);
          }),
      }),
      relay,
      resume,
      /** Whether the runner holds the execution, running or ended. */
      holds: (address: ExecutionAddress) => findExecution(address) !== undefined,
    };
  });
