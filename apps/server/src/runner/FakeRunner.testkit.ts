import { Form } from "@opencode/schema/form";
import { Session } from "@opencode/schema/session";
import { SessionMessage } from "@opencode/schema/session-message";
import {
  type Message,
  type ExecutionRequest,
  ExecutionUnknown,
  type ExecutionUpdate,
  QuestionGone,
  RunnerRpcs,
} from "@t45/contracts/resources/Runner";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import type * as Rpc from "effect/rpc/Rpc";
import type * as RpcGroup from "effect/rpc/RpcGroup";
import * as RpcTest from "effect/rpc/RpcTest";

import { rootSessionId } from "../chats/ChatIds.ts";
import { RunnerService } from "./RunnerService.ts";

type RunnerRpc = RpcGroup.Rpcs<typeof RunnerRpcs>;
type Payload<Tag extends RunnerRpc["_tag"]> = Rpc.Payload<Rpc.ExtractTag<RunnerRpc, Tag>>;

/** An execution outlives the stream following it, until T45 releases it or starts another. */
interface Execution {
  readonly request: ExecutionRequest;
  readonly messages: Array<Message>;
  readonly events: Queue.Queue<ExecutionUpdate, Cause.Done>;
}

const NOW = 1_790_000_000_000;
const decodeSession = Schema.decodeUnknownSync(Session.Info);
const decodeMessage = Schema.decodeUnknownSync(SessionMessage.Info);

/** A runner at the contract's level: tests script what its executions emit and read what T45 sent it. */
const make = () => {
  const running = new Map<string, Execution>();
  let next = 1;

  const executionOf = (chatId: string) => {
    const execution = running.get(rootSessionId(chatId));
    if (execution === undefined) throw new Error(`No execution for ${chatId}.`);
    return execution;
  };
  const emit = (execution: Execution, event: ExecutionUpdate) =>
    void Queue.offerUnsafe(execution.events, event);
  const write = (execution: Execution, message: unknown) =>
    emit(execution, {
      _tag: "messages",
      sessionId: execution.request.rootId,
      messages: [decodeMessage(message)],
    });
  const deliver = (execution: Execution, message: Message) => {
    if (!fake.hold) write(execution, { ...message, type: "user", time: { created: NOW } });
  };
  /** As in a new VM: the root session, then each message the agent takes. */
  const begin = (execution: Execution) => {
    const { rootId, title } = execution.request;
    const info = decodeSession({
      id: rootId,
      title,
      projectID: "global",
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      time: { created: NOW, updated: NOW },
      location: { directory: "/work" },
    });
    emit(execution, { _tag: "sessions", sessions: [info] });
    for (const message of execution.messages) deliver(execution, message);
  };

  const fake = {
    /** Set to keep messages from the agent: they stay pending. */
    hold: false,
    /** Set to fail each execution with this reason. */
    refuse: null as string | null,
    /** Every execution T45 asked for, refused ones included. */
    executions: [] as Array<Payload<"execute">>,
    sends: [] as Array<Payload<"send">>,
    answers: [] as Array<Payload<"answer">>,
    emit: (id: string, event: ExecutionUpdate) => emit(executionOf(id), event),
    /** The agent writes a reply in the root, unfinished while `streaming`. Returns its id. */
    reply: (
      id: string,
      text: string,
      options: { readonly streaming?: boolean; readonly parts?: number } = {},
    ) => {
      const messageId = `msg_a${String(next++)}`;
      write(executionOf(id), {
        id: messageId,
        type: "assistant",
        agent: "build",
        model: { providerID: "opencode-go", id: "test-model" },
        content: Array.from({ length: options.parts ?? 1 }, () => ({ type: "text", text })),
        time: options.streaming === true ? { created: NOW } : { created: NOW, completed: NOW },
      });
      return messageId;
    },
    /** The agent asks a question in the root. Returns its form's id. */
    ask: (id: string) => {
      const execution = executionOf(id);
      const form = Form.Info.make({
        id: Form.ID.make(`frm_${String(next++)}`),
        sessionID: execution.request.rootId,
        title: "Which year?",
        fields: [{ key: "year", type: "string" }],
      });
      emit(execution, { _tag: "questions", forms: [form] });
      return form.id;
    },
    fail: (id: string) =>
      void Queue.failCauseUnsafe(executionOf(id).events, Cause.die("The sandbox was lost.")),
    finish: (
      id: string,
      {
        outcome = null,
        disk = new Uint8Array(),
      }: { readonly outcome?: "failed" | null; readonly disk?: Uint8Array } = {},
    ) => {
      const execution = executionOf(id);
      emit(execution, { _tag: "finished", outcome, disk });
      Queue.endUnsafe(execution.events);
    },
  };
  /** The execution a call names, while the runner holds it. */
  const findExecution = (address: Pick<ExecutionRequest, "rootId" | "executionId">) => {
    const execution = running.get(address.rootId);
    return execution?.request.executionId === address.executionId ? execution : undefined;
  };
  /** Its events stop; a stream following it ends. */
  const end = (execution: Execution | undefined) => {
    if (execution === undefined) return;
    running.delete(execution.request.rootId);
    Queue.endUnsafe(execution.events);
  };

  const handlers = RunnerRpcs.of({
    runScript: () => Effect.succeed({}),
    runScriptForFile: () => Effect.succeed(new Uint8Array([1])),
    respond: () => Effect.void,
    execute: (request) =>
      Stream.unwrap(
        Effect.gen(function* () {
          fake.executions.push(request);
          if (fake.refuse !== null) {
            return Stream.die(fake.refuse);
          }
          end(running.get(request.rootId));
          const execution: Execution = {
            request,
            messages: [...request.messages],
            events: yield* Queue.unbounded<ExecutionUpdate, Cause.Done>(),
          };
          running.set(request.rootId, execution);
          begin(execution);
          return Stream.fromQueue(execution.events);
        }),
      ),
    attach: (address) => {
      const execution = findExecution(address);
      return execution === undefined
        ? Stream.fail(new ExecutionUnknown())
        : Stream.fromQueue(execution.events);
    },
    release: (address) => Effect.sync(() => end(findExecution(address))),
    send: (payload) =>
      Effect.sync(() => {
        fake.sends.push(payload);
        const execution = findExecution(payload);
        if (execution === undefined) return;
        execution.messages.push(payload.message);
        deliver(execution, payload.message);
      }),
    answer: (payload) =>
      Effect.suspend(() => {
        fake.answers.push(payload);
        return findExecution(payload) === undefined ? Effect.fail(new QuestionGone()) : Effect.void;
      }),
    dismiss: (payload) =>
      Effect.suspend(() =>
        findExecution(payload) === undefined ? Effect.fail(new QuestionGone()) : Effect.void,
      ),
  });

  return { fake, handlers };
};

export class FakeRunner extends Context.Service<FakeRunner, ReturnType<typeof make>["fake"]>()(
  "t45/runner/FakeRunner.testkit/FakeRunner",
) {}

/** The fake as the RunnerService, over an in-memory RPC client. */
export const layer = Layer.unwrap(
  Effect.sync(() => {
    const { fake, handlers } = make();
    return Layer.effect(RunnerService, RpcTest.makeClient(RunnerRpcs)).pipe(
      Layer.provide(RunnerRpcs.toLayer(handlers)),
      Layer.merge(Layer.succeed(FakeRunner, fake)),
    );
  }),
);
