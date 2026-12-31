import { Form } from "@opencode/schema/form";
import { Session } from "@opencode/schema/session";
import { SessionMessage } from "@opencode/schema/session-message";
import { code } from "@t45/charts/programs";
import { programs } from "@t45/charts/programs/index";
import { isKeyRefusal } from "@t45/contracts/models/Provider";
import {
  type CapabilitySettings,
  ExecutionFailed,
  type ExecutionRequest,
  type ExecutionUpdate,
  type Message,
  type RunEvent,
  RunnerRpcs,
} from "@t45/contracts/resources/Runner";
import { serve } from "@t45/execution-engine/guest";
import { NotRunning } from "@t45/execution-engine/protocol";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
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

interface Execution {
  readonly request: ExecutionRequest;
  readonly messages: Array<Message>;
  readonly events: Queue.Queue<ExecutionUpdate, Cause.Done>;
  readonly ended: Deferred.Deferred<void>;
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
    cancels: [] as Array<Payload<"cancel">>,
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
    /** Waits until the chat's `execute` call ended: at once when none runs. */
    ended: (id: string) =>
      Effect.suspend(() => {
        const execution = running.get(rootSessionId(id));
        return execution === undefined ? Effect.void : Deferred.await(execution.ended);
      }),
  };

  const execute = (request: ExecutionRequest) =>
    Stream.unwrap(
      Effect.gen(function* () {
        fake.executions.push(request);
        if (fake.refuse !== null) return Stream.fail(new ExecutionFailed({ reason: fake.refuse }));
        const execution: Execution = {
          request,
          messages: [...request.messages],
          events: yield* Queue.unbounded<ExecutionUpdate, Cause.Done>(),
          ended: yield* Deferred.make<void>(),
        };
        running.set(request.rootId, execution);
        begin(execution);
        return Stream.fromQueue(execution.events).pipe(
          Stream.ensuring(
            Effect.suspend(() => {
              if (running.get(request.rootId) === execution) running.delete(request.rootId);
              return Deferred.succeed(execution.ended, undefined);
            }),
          ),
        );
      }),
    );

  /** A turn as the runner's own half of the capability answers it. */
  const runTurn = Effect.fnUntraced(function* (
    { request, canChangeKey }: Extract<CapabilitySettings, { _tag: "OpenCode" }>,
    update: (update: ExecutionUpdate) => void,
  ) {
    let isKeyRefused = false;
    let answer = "failed";
    yield* execute(request).pipe(
      Stream.runForEach((event) =>
        Effect.sync(() => {
          if (event._tag === "messages")
            for (const message of event.messages)
              if (message.type === "assistant")
                isKeyRefused = message.error !== undefined && isKeyRefusal(message.error);
          if (event._tag === "finished" && event.outcome === null) answer = "ended";
          else if (event._tag === "finished" && canChangeKey && isKeyRefused) {
            answer = "keyRefused";
            return;
          }
          update(event);
        }),
      ),
    );
    return answer;
  });
  /** Runs the program's own code here, whose messages reach T45 as from the real runner. */
  const runProgram = ({ code: bundle, input, capabilities }: Payload<"runProgram">) =>
    Stream.callback<RunEvent>((events) =>
      Effect.gen(function* () {
        const emitEvent = (event: RunEvent) => void Queue.offerUnsafe(events, event);
        const [name] = Object.entries(code).find(([, each]) => each === bundle)!;
        const runPromise = Effect.runPromiseWith(yield* Effect.context<never>());
        const call = (id: string): Effect.Effect<{ output: unknown } | { error: unknown }> => {
          const settings = capabilities.find((each) => each.id === id)?.settings;
          if (settings?._tag !== "OpenCode") return Effect.succeed({ output: {} });
          return runTurn(settings, (update) => emitEvent({ _tag: "Update", update })).pipe(
            Effect.map((output) => ({ output })),
            Effect.catchTags({
              ExecutionFailed: ({ reason }) => Effect.succeed({ error: reason }),
            }),
            // The sandbox died.
            Effect.catchDefect(() => {
              emitEvent({ _tag: "Lost" });
              return Effect.never;
            }),
          );
        };
        const { error, isCancelled } = yield* Effect.promise((signal) =>
          serve(programs[name as keyof typeof programs])({
            input,
            signal,
            receive: () => new Promise(() => {}),
            emit: async (tag, payload) =>
              emitEvent({ _tag: "Message", tag, payload: payload as Schema.Json, after: null }),
            call: (id) => runPromise(call(id), { signal }),
          }),
        );
        emitEvent(
          error !== undefined
            ? { _tag: "Failed", error }
            : { _tag: isCancelled === true ? "Cancelled" : "Ended" },
        );
      }),
    );

  const handlers = RunnerRpcs.of({
    runScriptForFile: () => Effect.succeed(new Uint8Array([1])),
    checkImplementation: () => Effect.succeed({ diagnostics: [], bundle: "" }),
    respond: () => Effect.void,
    execute,
    send: (payload) =>
      Effect.sync(() => {
        fake.sends.push(payload);
        const execution = running.get(payload.rootId);
        if (execution === undefined) return;
        execution.messages.push(payload.message);
        deliver(execution, payload.message);
      }),
    answer: (payload) => Effect.sync(() => void fake.answers.push(payload)),
    dismiss: () => Effect.void,
    cancel: (payload) => Effect.sync(() => void fake.cancels.push(payload)),
    runProgram,
    sendToProgram: () => Effect.fail(new NotRunning()),
    answerCall: () => Effect.void,
    // Its stream closes too, which ends it.
    stopProgram: () => Effect.void,
    runBrowserCommand: () => Effect.succeed(""),
    tryBrowserStep: ({ step }) => Effect.succeed({ answer: step.pages[0]!.answer, data: null }),
    closeBrowser: () => Effect.succeed([]),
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
