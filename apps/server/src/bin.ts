// @effect-diagnostics nodeBuiltinImport:off
import * as NodeHttp from "node:http";

import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as RcMap from "effect/RcMap";
import * as References from "effect/References";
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
import * as BenchmarkInstance from "./benchmarks/BenchmarkInstance.ts";
import { BenchmarkSandbox } from "./benchmarks/BenchmarkSandbox.ts";
import * as ChatDisks from "./chats/ChatDisks.ts";
import * as Restarts from "./chats/Restarts.ts";
import * as Schedules from "./automations/Schedules.ts";
import * as BuildVersion from "./engine/BuildVersion.ts";
import * as Instance from "./Instance.ts";
import * as PostgresPersistence from "./persistence/Postgres.ts";
import * as OwnApi from "./runner/OwnApi.ts";

/**
 * An instance keeps its database in PostgreSQL, chat disks and attachments in its data directory
 * (attachments in a bucket when one is configured), applies the built-ins file at every start, and
 * answers relayed agent requests over loopback.
 */
const InstanceDependencies = Schedules.layerNodeChecks.pipe(
  Layer.provideMerge(Instance.Dependencies),
  Layer.provideMerge(PostgresPersistence.layer),
  // The benchmarks read whether a run found running at start continues, as chats do.
  Layer.provideMerge(Restarts.layerNode),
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
    const context = yield* Effect.context<
      | BuildVersion.BuildVersion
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
    ).pipe(Layer.tap(() => Effect.logInfo("T45 server is ready", { host, port })));
    const HttpServerLayer = NodeHttpServer.layer(() => NodeHttp.createServer(), {
      host,
      port,
      gracefulShutdownTimeout: 0,
    });
    // Fails on a busy port before the instance starts: that would end the runs of the server there.
    yield* Effect.scoped(Layer.build(HttpServerLayer));
    return ServedRoutes.pipe(
      Layer.provideMerge(HttpServerLayer),
      Layer.provideMerge(InstanceDependencies),
      Layer.provideMerge(Benchmarks),
      Layer.provide(BuildVersion.layerFile(import.meta.filename)),
      Layer.provide(Logger.layer([Logger.consolePretty()])),
      Layer.provide(Layer.succeed(References.MinimumLogLevel, logLevel)),
      Layer.provide(Layer.succeed(HttpRouter.RouterConfig, { maxParamLength: 512 })),
      Layer.provideMerge(FetchHttpClient.layer),
      Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
      Layer.provide(ServerConfig.layer),
    );
  }),
);

NodeRuntime.runMain(Layer.launch(Server).pipe(Effect.withTracerEnabled(false)));
