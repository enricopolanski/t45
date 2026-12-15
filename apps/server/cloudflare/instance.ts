import * as NodeCrypto from "@effect/platform-node-shared/NodeCrypto";
import * as PgClient from "@effect/sql-pg/PgClient";
import { DurableObject } from "cloudflare:workers";
import * as Clock from "effect/Clock";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import * as References from "effect/References";
import * as Scope from "effect/Scope";
import * as Socket from "effect/socket/Socket";
import * as SqlClient from "effect/sql/SqlClient";
import { FetchHttpClient, HttpEffect, HttpRouter, HttpServerRequest } from "effect/http";

import { Schedules, Wakeups } from "../src/automations/Schedules.ts";
import * as BuiltIns from "../src/BuiltIns.ts";
import * as ServerConfig from "../src/config.ts";
import * as Instance from "../src/Instance.ts";
import * as PerfTrace from "../src/PerfTrace.ts";
import { layerHandler } from "../src/runner/OwnApi.ts";
import { Runtime } from "../src/runtime/Runtime.ts";
import { BenchmarkRepository } from "../src/benchmarks/BenchmarkRepository.ts";
import * as BenchmarkInstance from "../src/benchmarks/BenchmarkInstance.ts";
import {
  BenchmarkSandbox,
  makeFailedResult,
  type SandboxJob,
} from "../src/benchmarks/BenchmarkSandbox.ts";
import * as Files from "./Files.ts";
import * as Postgres from "./Postgres.ts";
import { schemaNameFor } from "../src/persistence/Postgres.ts";

/** Names the object of a development instance, chosen by `x-instance-id` as on Node. */
export const DEV_INSTANCE_PREFIX = "instance:";

/**
 * Local development only, set with `--var T45_DEVELOPMENT:true`: anyone signs in with a typed email
 * and `x-instance-id` picks an instance. Without it, the Worker needs a release's BUILD_SHA.
 */
export const isDevelopment = (env: Env) => Reflect.get(env, "T45_DEVELOPMENT") === "true";

type Handler = (request: Request, context?: Context.Context<never>) => Promise<Response>;

/** The browser's WebSocket, accepted by the object, for the RPC route's upgrade to take over. */
class AcceptedSocket extends Context.Service<AcceptedSocket, WebSocket>()(
  "t45/cloudflare/instance/AcceptedSocket",
) {}

/** A request that brings an accepted socket upgrades to it: workerd's requests can't upgrade. */
const upgrade = HttpRouter.middleware(
  (httpEffect) =>
    Effect.gen(function* () {
      const accepted = yield* Effect.serviceOption(AcceptedSocket);
      if (accepted._tag === "None") return yield* httpEffect;
      const request = yield* HttpServerRequest.HttpServerRequest;
      const upgraded: HttpServerRequest.HttpServerRequest = Object.create(request, {
        upgrade: { value: Socket.fromWebSocket(Effect.succeed(accepted.value)) },
      });
      return yield* httpEffect.pipe(
        Effect.provideService(HttpServerRequest.HttpServerRequest, upgraded),
      );
    }),
  { global: true },
);

/** The deployment's built-ins, uploaded beside each release; an instance applies each version once. */
const BUILT_INS_KEY = "built-ins.json";

/** The uploaded built-ins, whose object's etag is their version. */
const builtInsSource = (env: Env) =>
  BuiltIns.layerOncePerVersion(
    Effect.promise(async () => {
      const object = await env.BUILT_INS.get(BUILT_INS_KEY);
      return object === null
        ? null
        : { version: object.etag, json: Effect.promise(() => object.text()) };
    }),
  );

/**
 * How often the object wakes while an agent works. Cloudflare evicts an object after 70 to 140 s with
 * no incoming request or event, and a run's stream to the runner goes with it; a 20-minute run held
 * with this interval. After a restart it brings the object back.
 */
const WAKE_INTERVAL_MS = 30_000;

/** The object has one alarm, for running chats and scheduled runs: it keeps the earliest. */
const wakeBy = (state: DurableObjectState, at: number) =>
  Effect.promise(async () => {
    const alarm = await state.storage.getAlarm();
    if (alarm === null || alarm > at) await state.storage.setAlarm(at);
  });

/** Wakes the object again shortly, as work it holds needs it alive: its alarm also restarts it. */
const wakeSoon = (state: DurableObjectState) =>
  Clock.currentTimeMillis.pipe(Effect.flatMap((now) => wakeBy(state, now + WAKE_INTERVAL_MS)));

const wakeups = (state: DurableObjectState) =>
  Layer.succeed(Wakeups, { wakeBy: (at) => wakeBy(state, DateTime.toEpochMillis(at)) });

const configOf = (env: Env, name: string) =>
  ConfigProvider.fromUnknown({
    ...Object.fromEntries(Object.entries(env).filter(([, value]) => typeof value === "string")),
    TOOL_INSTANCE: name.startsWith(DEV_INSTANCE_PREFIX)
      ? name.slice(DEV_INSTANCE_PREFIX.length)
      : "",
  });

const LogLevel = Layer.unwrap(
  Effect.map(ServerConfig.logLevel, (level) => Layer.succeed(References.MinimumLogLevel, level)),
);

/** The most Cloudflare takes as the arguments of a Durable Object call. */
const CALL_MAX_BYTES = 32 * 1024 * 1024;
/** The most a call adds around one value, such as its length. */
const FRAMING_BYTES = 16;

/**
 * The bytes `value` takes in a Durable Object call, rounded up: a text takes one for each character,
 * or two once it holds one past Latin-1.
 */
const countCallBytes = (value: unknown): number => {
  if (typeof value === "string")
    return FRAMING_BYTES + value.length * (/[\u{100}-\u{10ffff}]/u.test(value) ? 2 : 1);
  if (typeof value !== "object" || value === null) return FRAMING_BYTES;
  const parts: ReadonlyArray<unknown> = Array.isArray(value) ? value : Object.entries(value).flat();
  return parts.reduce<number>((total, each) => total + countCallBytes(each), FRAMING_BYTES);
};

/** Builds the instance for as long as the object lives, and answers its API requests. */
const start = (state: DurableObjectState, env: Env, own: { handler?: Handler }) =>
  Effect.gen(function* () {
    if (!("BUILD_SHA" in env) && !isDevelopment(env))
      return yield* Effect.die(
        new Error("Set BUILD_SHA for a release, or T45_DEVELOPMENT=true locally."),
      );
    const scope = yield* Scope.make();
    const name = state.id.name ?? env.T45_INSTANCE;
    const schema = name.startsWith(DEV_INSTANCE_PREFIX)
      ? schemaNameFor("t45_inst", name.slice(DEV_INSTANCE_PREFIX.length))
      : undefined;
    const services = yield* Layer.buildWithScope(
      Instance.Dependencies.pipe(
        Layer.provide(
          Layer.mergeAll(
            builtInsSource(env),
            Files.chatDisks(env.FILES, name),
            Files.blobs(env.ATTACHMENTS),
            layerHandler((request) => own.handler!(request)),
            wakeups(state),
          ),
        ),
        Layer.provideMerge(Postgres.layer(env.HYPERDRIVE, schema)),
        Layer.provideMerge(Layer.mergeAll(FetchHttpClient.layer, NodeCrypto.layer, Path.layer)),
        Layer.provideMerge(Layer.merge(Logger.layer([Logger.consoleJson]), LogLevel)),
        Layer.provideMerge(PerfTrace.layer),
        Layer.provide(ConfigProvider.layer(configOf(env, name))),
      ),
      scope,
    );
    const random = Context.get(services, SecureRandom.SecureRandom);
    const app = yield* HttpRouter.toHttpEffect(Layer.merge(Instance.ApiRoutes, upgrade)).pipe(
      Effect.map(Effect.provideContext(services)),
      Effect.provideContext(services),
      Effect.provideService(BenchmarkSandbox, {
        wakeWhileRunning: wakeSoon(state),
        execute: (job) =>
          Effect.gen(function* () {
            const bytes = countCallBytes(job);
            // Cloudflare would refuse the call on every try, so the attempt fails and its run goes on.
            if (bytes > CALL_MAX_BYTES)
              return makeFailedResult(
                `The case and its candidate's setup come to ${Math.ceil((bytes / 1024 / 1024) * 10) / 10} MiB as they are sent, more than the 32 MiB an attempt takes. Give the case smaller files, or its candidate fewer capabilities.`,
              );
            const id = yield* random.uuidV4();
            const attempt = env.INSTANCE.getByName(`${BenchmarkInstance.INSTANCE_PREFIX}${id}`);
            // A stopped run stops its attempt in its own object, which otherwise runs on.
            return yield* Effect.promise(() => attempt.benchmark(job)).pipe(
              Effect.onInterrupt(() => Effect.promise(() => attempt.abortBenchmark())),
            );
          }),
      }),
      Scope.provide(scope),
    );
    own.handler = HttpEffect.toWebHandlerWith<
      never,
      Scope.Scope | HttpServerRequest.HttpServerRequest
    >(Context.empty())(app);
    return services;
  }).pipe(Effect.tapCause((cause) => Effect.logError("The instance failed to start", cause)));

/** One T45 instance: its database, live watches and background work, behind its API. */
export class InstanceObject extends DurableObject<Env> {
  private readonly own: { handler?: Handler } = {};
  private services:
    | Context.Context<
        Runtime | Schedules | BenchmarkRepository | PgClient.PgClient | SqlClient.SqlClient
      >
    | undefined;

  private started: Promise<void> | undefined;
  /** Stops the attempt a disposable instance runs, while it runs. */
  #stopAttempt: (() => Promise<void>) | undefined;

  /** Starts the instance on its first request or alarm. */
  private ready() {
    this.started ??= this.ctx.blockConcurrencyWhile(async () => {
      this.services = await Effect.runPromise(start(this.ctx, this.env, this.own));
    });
    return this.started;
  }

  override async fetch(request: Request) {
    await this.ready();
    const handler = this.own.handler!;
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") return handler(request);
    const { 0: client, 1: server } = new WebSocketPair();
    server.accept();
    // The socket outlives the upgrade request, so the RPC runs on a request of its own.
    void handler(
      new Request(request.url, { headers: request.headers }),
      Context.make(AcceptedSocket, server),
    );
    return new Response(null, { status: 101, webSocket: client });
  }

  /**
   * Waking up started the instance, whose dispatcher takes up the turns and claims now due. It
   * starts the scheduled runs now due, then wakes again for the next due time, or sooner while an
   * agent works.
   */
  override async alarm() {
    await this.ready();
    const state = this.ctx;
    await Effect.runPromise(
      Effect.gen(function* () {
        const runtime = yield* Runtime;
        const nextRun = yield* (yield* Schedules).runDue;
        const nextTurn = yield* runtime.nextWakeAt;
        const isWorking =
          (yield* runtime.isWorking) || (yield* (yield* BenchmarkRepository).hasRunning);
        const now = yield* Clock.currentTimeMillis;
        const wakes = [
          ...(nextRun === null ? [] : [DateTime.toEpochMillis(nextRun)]),
          ...(nextTurn === null ? [] : [nextTurn]),
          ...(isWorking ? [now + WAKE_INTERVAL_MS] : []),
        ];
        yield* Effect.logDebug("Woke on the alarm", { isWorking, nextRun, nextTurn });
        if (wakes.length > 0)
          yield* Effect.promise(() => state.storage.setAlarm(Math.min(...wakes)));
      }).pipe(Effect.provideContext(this.services!)),
    );
  }

  /**
   * A private Durable Object RPC, invoked only for a fresh attempt. Its result says whatever failed
   * the attempt, so it rejects only when the object itself fails, as when it is reset.
   */
  async benchmark(job: typeof SandboxJob.Encoded) {
    if (!this.ctx.id.name?.startsWith(BenchmarkInstance.INSTANCE_PREFIX))
      throw new Error("Benchmark attempts require a disposable instance.");
    try {
      const attempt = Effect.runFork(
        BenchmarkInstance.execute(
          job,
          Postgres.layerDisposable(this.env.HYPERDRIVE),
          () => Effect.void,
        ).pipe(
          Effect.provide(
            Layer.mergeAll(
              FetchHttpClient.layer,
              NodeCrypto.layer,
              Path.layer,
              ConfigProvider.layer(configOf(this.env, this.ctx.id.name)),
            ),
          ),
        ),
      );
      this.#stopAttempt = () => Effect.runPromise(Fiber.interrupt(attempt)).then(() => undefined);
      return await Effect.runPromise(Fiber.join(attempt));
    } finally {
      this.#stopAttempt = undefined;
      await this.ctx.storage.deleteAll();
    }
  }

  /** A private Durable Object RPC: the run this attempt belongs to was stopped. */
  async abortBenchmark() {
    await this.#stopAttempt?.();
  }

  /** Records browser-side RPC timings sent by the web app. */
  recordClientTraces(entries: ReadonlyArray<unknown>) {
    PerfTrace.recordClientTraces(entries);
    return { ok: true };
  }

  /** Reads or clears recent end-to-end latency traces and pings Postgres via Hyperdrive. */
  async debugTraces(request: { readonly op?: "read" | "clear"; readonly colo?: string }) {
    if (request.op === "clear") {
      PerfTrace.clearTraces();
      return { cleared: true };
    }
    await this.ready();
    let pingPgMs: number | null = null;
    let poolStats: unknown = null;
    if (this.services !== undefined) {
      const diagnostics = await Effect.runPromise(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const pg = yield* PgClient.PgClient;
          const stats = yield* pg.poolStats;
          const t0 = yield* Clock.currentTimeNanos;
          yield* sql`SELECT 1 AS ok`;
          const t1 = yield* Clock.currentTimeNanos;
          return { pingPgMs: Math.round((Number(t1 - t0) / 1e6) * 10) / 10, poolStats: stats };
        }).pipe(Effect.provideContext(this.services)),
      );
      pingPgMs = diagnostics.pingPgMs;
      poolStats = diagnostics.poolStats;
    }
    return {
      instance: this.ctx.id.name ?? this.env.T45_INSTANCE,
      edgeColo: request.colo ?? null,
      pingPgMs,
      poolStats,
      ...PerfTrace.snapshotTraces(),
    };
  }
}
