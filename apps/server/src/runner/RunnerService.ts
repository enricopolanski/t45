import { type ExecutionRequest, RunnerRpcs } from "@t45/contracts/resources/Runner";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import { RpcClient, RpcClientError, RpcSerialization } from "effect/rpc";
import type * as Rpc from "effect/rpc/Rpc";
import type * as RpcGroup from "effect/rpc/RpcGroup";

type RunnerRpc = RpcGroup.Rpcs<typeof RunnerRpcs>;
type Payload<Tag extends RunnerRpc["_tag"]> = Rpc.PayloadConstructor<
  Rpc.ExtractTag<RunnerRpc, Tag>
>;
/** An execution as this server names it: a call without its id would reach whichever its root holds. */
export type ExecutionAddress = Required<Pick<ExecutionRequest, "rootId" | "executionId">>;

/** A script runs for at most 30 seconds, once its sandbox, which may first pull its image, is up. */
const SCRIPT_DEADLINE = Duration.minutes(5);
/** Every other call hands the runner a message or lets an execution go. */
const CALL_DEADLINE = Duration.minutes(1);
/** A stream following an execution hears a heartbeat every 15 seconds while nothing else happens. */
const SILENCE_DEADLINE = Duration.minutes(1);

/** To whoever waits on it, a runner that doesn't answer in time is out of reach. */
const unanswered = () =>
  new RpcClientError.RpcClientError({
    reason: new RpcClientError.RpcClientDefect({
      message: "The runner didn't answer in time.",
      cause: null,
    }),
  });

const answeredWithin =
  (deadline: Duration.Duration) =>
  <A, E, R>(call: Effect.Effect<A, E, R>) =>
    Effect.timeoutOrElse(call, { duration: deadline, orElse: () => Effect.fail(unanswered()) });

const heardWithin = <A, E, R>(updates: Stream.Stream<A, E, R>) =>
  Stream.timeoutOrElse(updates, {
    duration: SILENCE_DEADLINE,
    orElse: () => Stream.fail(unanswered()),
  });

/**
 * The runner's calls, each with a deadline: a hung runner fails them as an unreachable one does,
 * so a script runs again and a turn follows its execution again, instead of holding its leaf.
 */
const make = Effect.gen(function* () {
  const client = yield* RpcClient.make(RunnerRpcs);
  return {
    runScript: (request: Payload<"runScript">) =>
      client.runScript(request).pipe(answeredWithin(SCRIPT_DEADLINE)),
    runScriptForFile: (request: Payload<"runScriptForFile">) =>
      client.runScriptForFile(request).pipe(answeredWithin(SCRIPT_DEADLINE)),
    execute: (request: Payload<"execute"> & ExecutionAddress) =>
      heardWithin(client.execute(request)),
    attach: (address: ExecutionAddress) => heardWithin(client.attach(address)),
    release: (address: ExecutionAddress) =>
      client.release(address).pipe(answeredWithin(CALL_DEADLINE)),
    send: (payload: Payload<"send"> & ExecutionAddress) =>
      client.send(payload).pipe(answeredWithin(CALL_DEADLINE)),
    answer: (payload: Payload<"answer"> & ExecutionAddress) =>
      client.answer(payload).pipe(answeredWithin(CALL_DEADLINE)),
    dismiss: (payload: Payload<"dismiss"> & ExecutionAddress) =>
      client.dismiss(payload).pipe(answeredWithin(CALL_DEADLINE)),
    respond: (payload: Payload<"respond"> & ExecutionAddress) =>
      client.respond(payload).pipe(answeredWithin(CALL_DEADLINE)),
  };
});

export class RunnerService extends Context.Service<RunnerService, Effect.Success<typeof make>>()(
  "t45/runner/RunnerService",
) {
  static get layer() {
    return layer;
  }
}

const layer = Layer.unwrap(
  Effect.gen(function* () {
    const url = yield* Config.schema(Schema.NonEmptyString, "RUNNER_URL");
    const token = yield* Config.schema(Schema.Redacted(Schema.NonEmptyString), "RUNNER_TOKEN");
    return Layer.effect(RunnerService, make).pipe(
      Layer.provide(
        RpcClient.layerProtocolHttp({
          url: `${url.replace(/\/+$/u, "")}/rpc`,
          transformClient: HttpClient.mapRequest(HttpClientRequest.bearerToken(token)),
        }),
      ),
      // As the runner's: VM disks travel as bytes.
      Layer.provide(RpcSerialization.layerSchemaBinary({ maxFrameSize: "unbounded" })),
    );
  }),
);
