// @effect-diagnostics nodeBuiltinImport:off
import * as NodeHttp from "node:http";

import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as RcMap from "effect/RcMap";
import * as References from "effect/References";
import * as Schema from "effect/Schema";
import type * as Types from "effect/Types";
import {
  FetchHttpClient,
  HttpClient,
  HttpRouter,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";

import * as BlobStore from "./attachments/BlobStore.ts";
import * as BuiltIns from "./BuiltIns.ts";
import * as ServerConfig from "./config.ts";
import * as HttpServer from "./http.ts";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as PgClient from "@effect/sql-pg/PgClient";
import * as BenchmarkInstance from "./benchmarks/BenchmarkInstance.ts";
import { BenchmarkSandbox } from "./benchmarks/BenchmarkSandbox.ts";
import * as ChatDisks from "./chats/ChatDisks.ts";
import * as Schedules from "./automations/Schedules.ts";
import * as Instance from "./Instance.ts";
import * as PostgresPersistence from "./persistence/Postgres.ts";
import * as OwnApi from "./runner/OwnApi.ts";
import * as Runtime from "./runtime/Runtime.ts";

/**
 * An instance keeps its database in PostgreSQL, chat disks and attachments in its data directory
 * (attachments in a bucket when one is configured), applies the built-ins file at every start, and
 * answers relayed agent requests over loopback.
 */
const InstanceDependencies = Schedules.layerNodeChecks.pipe(
  Layer.provideMerge(Instance.Dependencies),
  Layer.provideMerge(PostgresPersistence.layer),
  Layer.provide(
    Layer.mergeAll(
      BlobStore.layer,
      BuiltIns.layerFile,
      ChatDisks.layerDirectory,
      OwnApi.layerLoopback,
      Schedules.layerWakeupsNode,
    ),
  ),
);

const benchmarkInstances = new Map<string, BenchmarkInstance.Handler>();

const Benchmarks = Layer.effect(
  BenchmarkSandbox,
  Effect.gen(function* () {
    const random = yield* SecureRandom.SecureRandom;
    const databaseUrl = yield* ServerConfig.databaseUrl;
    const dropLeftoverDatabases = yield* BenchmarkInstance.makeLeftoverDatabasesDrop(
      PgClient.layer({
        url: databaseUrl,
        ...PostgresPersistence.sslOptionFor(databaseUrl),
        maxConnections: 1,
      }),
    );
    const context = yield* Effect.context<
      | SecureRandom.SecureRandom
      | Digest.Digest
      | FileSystem.FileSystem
      | Path.Path
      | HttpClient.HttpClient
    >();
    return BenchmarkSandbox.of({
      wakeWhileRunning: Effect.void,
      execute: (job) =>
        Effect.gen(function* () {
          // Before this process's first attempt, not as it starts: a second start that dies on the
          // busy port would drop the databases of the serving process's attempts.
          yield* dropLeftoverDatabases;
          const id = `${BenchmarkInstance.INSTANCE_PREFIX}${yield* random.uuidV4()}`;
          return yield* BenchmarkInstance.execute(
            job,
            PostgresPersistence.layerDisposable(databaseUrl, "t45_bench", 4),
            (handler) =>
              Effect.acquireRelease(
                Effect.sync(() => benchmarkInstances.set(id, handler)),
                () => Effect.sync(() => benchmarkInstances.delete(id)),
              ).pipe(Effect.asVoid),
          ).pipe(
            Effect.provide(
              ConfigProvider.layerAdd(ConfigProvider.fromUnknown({ TOOL_INSTANCE: id }), {
                asPrimary: true,
              }),
            ),
          );
        }).pipe(Effect.scoped, Effect.provideContext(context), Effect.orDie),
    });
  }),
);

const benchmarkRouting = HttpRouter.middleware(
  (httpEffect) =>
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const id = request.headers["x-instance-id"];
      if (id?.startsWith(BenchmarkInstance.INSTANCE_PREFIX) !== true) return yield* httpEffect;
      const handle = benchmarkInstances.get(id);
      if (handle === undefined) return HttpServerResponse.empty({ status: 404 });
      const web = yield* HttpServerRequest.toWeb(request);
      return HttpServerResponse.fromWeb(yield* Effect.promise(() => handle(web)));
    }),
  { global: true },
);

const Routes = Layer.merge(Instance.ApiRoutes, HttpServer.clientLayer);

const makeInstance = (dataDir: string, instanceId: string) =>
  // `fresh` builds the instance layer ex-novo, doesn't reuse existing
  Layer.build(Layer.fresh(InstanceDependencies)).pipe(
    Effect.flatMap((services) =>
      HttpRouter.toHttpEffect(Layer.fresh(Routes)).pipe(
        Effect.map(Effect.provideContext(services)),
        Effect.provideContext(services),
      ),
    ),
    Effect.provide(
      ConfigProvider.layerAdd(
        ConfigProvider.fromUnknown({ DATA_DIR: dataDir, TOOL_INSTANCE: instanceId }),
        {
          asPrimary: true,
        },
      ),
    ),
  );

/** Development only: serves a request carrying `x-instance-id` from that instance. */
const makeInstanceMiddleware = Effect.gen(function* () {
  const instancesDir = yield* ServerConfig.instancesDir;
  const instances = yield* RcMap.make({
    lookup: (instanceId: string) => makeInstance(`${instancesDir}/${instanceId}`, instanceId),
    idleTimeToLive: "10 minutes",
  });
  return (defaultInstance: Effect.Effect<HttpServerResponse.HttpServerResponse, Types.unhandled>) =>
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const instanceId = request.headers["x-instance-id"];
      if (instanceId === undefined || instanceId.startsWith(BenchmarkInstance.INSTANCE_PREFIX))
        return yield* defaultInstance;
      if (/^[\w-]{1,128}$/u.test(instanceId)) {
        return yield* Effect.flatten(RcMap.get(instances, instanceId));
      }
      return HttpServerResponse.text("Invalid x-instance-id", { status: 400 });
    });
});

const Server = Layer.unwrap(
  Effect.gen(function* () {
    const host = yield* ServerConfig.host;
    const port = yield* ServerConfig.port;
    const logLevel = yield* ServerConfig.logLevel;
    const logRequests = yield* ServerConfig.logRequests;
    // The runtime claims the database once the port is bound: a second server that dies on the
    // busy port never fences the one serving.
    const listening = yield* Deferred.make<void>();

    const ServedRoutes = Layer.unwrap(
      Effect.gen(function* () {
        const environment = yield* ServerConfig.environment;
        const InstanceMiddleware = HttpRouter.middleware(makeInstanceMiddleware, { global: true });
        return HttpRouter.serve(
          Layer.merge(
            benchmarkRouting,
            environment._tag === "development" ? Layer.merge(Routes, InstanceMiddleware) : Routes,
          ),
          { disableLogger: !logRequests },
        );
      }),
    ).pipe(
      Layer.tap(() =>
        Effect.andThen(
          Deferred.succeed(listening, undefined),
          Effect.logInfo("T45 server is ready", { host, port }),
        ),
      ),
    );
    return ServedRoutes.pipe(
      Layer.provideMerge(
        NodeHttpServer.layer(() => NodeHttp.createServer(), {
          host,
          port,
          gracefulShutdownTimeout: 0,
        }),
      ),
      Layer.provideMerge(InstanceDependencies),
      Layer.provideMerge(Benchmarks),
      Layer.provide(Logger.layer([Logger.consolePretty()])),
      Layer.provide(Layer.succeed(References.MinimumLogLevel, logLevel)),
      Layer.provide(Layer.succeed(HttpRouter.RouterConfig, { maxParamLength: 512 })),
      Layer.provide(Layer.succeed(Runtime.Serving, Deferred.await(listening))),
      Layer.provideMerge(FetchHttpClient.layer),
      Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
      Layer.provide(ServerConfig.layer),
    );
  }),
);

/** A server another one took over from stops serving: its caches and change feeds would go stale. */
class TakenOver extends Schema.TaggedError<TakenOver>()("TakenOver", { message: Schema.String }) {}

NodeRuntime.runMain(
  Effect.gen(function* () {
    const services = yield* Layer.build(Server);
    // It listens on the server's own database.
    yield* Effect.provideContext(Context.get(services, Runtime.Runtime).awaitTakeover, services);
    return yield* new TakenOver({
      message: "Another server took over the database; this one stops serving.",
    });
  }).pipe(Effect.scoped, Effect.withTracerEnabled(false)),
);
