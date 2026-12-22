import * as NodeCrypto from "@effect/platform-node-shared/NodeCrypto";
import * as PgClient from "@effect/sql-pg/PgClient";
import { DurableObject } from "cloudflare:workers";
import * as Clock from "effect/Clock";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as References from "effect/References";
import * as Scope from "effect/Scope";
import * as Socket from "effect/socket/Socket";
import * as SqlClient from "effect/sql/SqlClient";
import { FetchHttpClient, HttpEffect, HttpRouter, HttpServerRequest } from "effect/http";

import { Schedules, Wakeups } from "../src/automations/Schedules.ts";
import * as BuiltIns from "../src/BuiltIns.ts";
import { ChatRepository } from "../src/chats/ChatRepository.ts";
import { Restarts } from "../src/chats/Restarts.ts";
import * as ServerConfig from "../src/config.ts";
import * as BuildVersion from "../src/engine/BuildVersion.ts";
import { Engine } from "../src/engine/Engine.ts";
import * as Instance from "../src/Instance.ts";
import * as PerfTrace from "../src/PerfTrace.ts";
import { layerHandler } from "../src/runner/OwnApi.ts";
import { BenchmarkRepository } from "../src/benchmarks/BenchmarkRepository.ts";
import * as BenchmarkInstance from "../src/benchmarks/BenchmarkInstance.ts";
import { BenchmarkSandbox, type SandboxJob } from "../src/benchmarks/BenchmarkSandbox.ts";
import * as Export from "./Export.ts";
import * as Files from "./Files.ts";
import * as Import from "./Import.ts";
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
/** The version of the built-ins the instance last applied: the object's etag. */
const APPLIED_BUILT_INS = "appliedBuiltIns";

/** Reads the built-ins when their version is new to the instance, and remembers which it read. */
const builtInsSource = (state: DurableObjectState, env: Env, read: { etag?: string }) =>
  Layer.succeed(BuiltIns.Source, {
    read: Effect.promise(async () => {
      const object = await env.BUILT_INS.get(BUILT_INS_KEY);
      if (object === null || object.etag === state.storage.kv.get(APPLIED_BUILT_INS))
        return Option.none();
      read.etag = object.etag;
      return Option.some(await object.text());
    }),
  });

/**
 * How often the object wakes while a chat runs. Cloudflare evicts an object after 70 to 140 s with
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

/**
 * The object starts again on its alarm. A run it held can't continue: the Cloudflare runner keeps no
 * disk, and running it again from its first message could repeat what its tools did.
 */
const restartsEffect = (state: DurableObjectState) =>
  Clock.currentTimeMillis.pipe(Effect.flatMap((now) => wakeBy(state, now + WAKE_INTERVAL_MS)));

const restarts = (state: DurableObjectState) =>
  Layer.succeed(Restarts, {
    whileRunning: restartsEffect(state),
    continuesRunning: false,
  });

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

/** Builds the instance for as long as the object lives, and answers its API requests. */
const start = (state: DurableObjectState, env: Env, own: { handler?: Handler }) =>
  Effect.gen(function* () {
    if (!("BUILD_SHA" in env) && !isDevelopment(env))
      return yield* Effect.die(
        new Error("Set BUILD_SHA for a release, or T45_DEVELOPMENT=true locally."),
      );
    const scope = yield* Scope.make();
    const builtIns: { etag?: string } = {};
    const name = state.id.name ?? env.T45_INSTANCE;
    const schema = name.startsWith(DEV_INSTANCE_PREFIX)
      ? schemaNameFor("t45_inst", name.slice(DEV_INSTANCE_PREFIX.length))
      : undefined;
    const services = yield* Layer.buildWithScope(
      Instance.Dependencies.pipe(
        Layer.provideMerge(Postgres.layer(env.HYPERDRIVE, schema)),
        Layer.provideMerge(restarts(state)),
        Layer.provide(
          Layer.mergeAll(
            builtInsSource(state, env, builtIns),
            Files.chatDisks(env.FILES, name),
            Files.blobs(env.ATTACHMENTS),
            layerHandler((request) => own.handler!(request)),
            wakeups(state),
            BuildVersion.layerCommit,
          ),
        ),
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
        wakeWhileRunning: restartsEffect(state),
        execute: (job) =>
          Effect.gen(function* () {
            const id = yield* random.uuidV4();
            return yield* Effect.promise(() =>
              env.INSTANCE.getByName(`${BenchmarkInstance.INSTANCE_PREFIX}${id}`).benchmark(job),
            );
          }),
      }),
      Scope.provide(scope),
    );
    // Applied only once the instance started with them.
    if (builtIns.etag !== undefined) state.storage.kv.put(APPLIED_BUILT_INS, builtIns.etag);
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
        | ChatRepository
        | Engine
        | Schedules
        | BenchmarkRepository
        | PgClient.PgClient
        | SqlClient.SqlClient
      >
    | undefined;

  private started: Promise<void> | undefined;

  /** Starts the instance on its first request or alarm, unless an import is filling its database. */
  private ready() {
    if (Import.isImporting(this.ctx.storage)) return Promise.resolve(false);
    this.started ??= this.ctx.blockConcurrencyWhile(async () => {
      this.services = await Effect.runPromise(start(this.ctx, this.env, this.own));
    });
    return this.started.then(() => true);
  }

  override async fetch(request: Request) {
    if (!(await this.ready()))
      return new Response("This instance is being imported.", { status: 503 });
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
   * Waking up started the instance, which settled the runs it held. It starts the scheduled runs
   * now due and sends the charts' due timers, then wakes again for the next, or sooner while a chat
   * or a program runs.
   */
  override async alarm() {
    if (!(await this.ready())) return;
    const state = this.ctx;
    await Effect.runPromise(
      Effect.gen(function* () {
        const nextRun = yield* (yield* Schedules).runDue;
        const engine = yield* Engine;
        // Asks for its next wake-up itself.
        yield* engine.runDue;
        const running = yield* (yield* ChatRepository).owed;
        const hasRuns = yield* engine.hasRuns;
        const isBenchmarkRunning = yield* (yield* BenchmarkRepository).hasRunning;
        const now = yield* Clock.currentTimeMillis;
        const wakes = [
          ...(nextRun === null ? [] : [DateTime.toEpochMillis(nextRun)]),
          ...(running.length > 0 || hasRuns || isBenchmarkRunning ? [now + WAKE_INTERVAL_MS] : []),
        ];
        yield* Effect.logDebug("Woke on the alarm", { running: running.length, nextRun });
        if (wakes.length > 0) yield* wakeBy(state, Math.min(...wakes));
      }).pipe(Effect.provideContext(this.services!)),
    );
  }

  /** A private Durable Object RPC, invoked only for a fresh attempt. */
  async benchmark(job: typeof SandboxJob.Encoded) {
    if (!this.ctx.id.name?.startsWith(BenchmarkInstance.INSTANCE_PREFIX))
      throw new Error("Benchmark attempts require a disposable instance.");
    try {
      return await Effect.runPromise(
        BenchmarkInstance.execute(
          job,
          Postgres.layerDisposable(this.env.HYPERDRIVE),
          () => Effect.void,
        ).pipe(
          Effect.provide(
            Layer.mergeAll(
              BuildVersion.layerCommit.pipe(Layer.provideMerge(NodeCrypto.layer)),
              FetchHttpClient.layer,
              Path.layer,
              ConfigProvider.layer(configOf(this.env, this.ctx.id.name)),
            ),
          ),
        ),
      );
    } finally {
      await this.ctx.storage.deleteAll();
    }
  }

  /** One step of filling this instance's database from another's; it starts once activated. */
  transfer(request: Import.TransferRequest) {
    return Import.transfer(this.ctx.storage, request);
  }

  /** One page of reading this instance's database out, for a backup. */
  exportDatabase(request: Export.ExportRequest) {
    return Export.exportDatabase(
      this.ctx.storage,
      this.ctx.id.name ?? this.env.T45_INSTANCE,
      request,
    );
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
    const ready = await this.ready();
    let pingPgMs: number | null = null;
    let poolStats: unknown = null;
    if (ready && this.services !== undefined) {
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
