import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { HttpEffect, HttpRouter, HttpServerRequest } from "effect/http";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import type * as Scope from "effect/Scope";

import * as Instance from "../Instance.ts";
import { Source } from "../BuiltIns.ts";
import { Wakeups } from "../automations/Schedules.ts";
import { Restarts } from "../chats/Restarts.ts";
import * as OwnApi from "../runner/OwnApi.ts";
import { runAttempt } from "./BenchmarkAttempt.ts";
import { SandboxJob, SandboxResult } from "./BenchmarkSandbox.ts";
import * as Storage from "./BenchmarkStorage.ts";

export const INSTANCE_PREFIX = "benchmark-";
export type Handler = (request: Request) => Promise<Response>;

const decode = Schema.decodeUnknownEffect(SandboxJob);
const encode = Schema.encodeEffect(SandboxResult);

/** Hosts the ordinary T45 API on the disposable repositories for one attempt. */
export const execute = <R, E>(
  input: typeof SandboxJob.Encoded,
  database: Layer.Layer<SqlClient.SqlClient, E, R>,
  register: (handler: Handler) => Effect.Effect<void, never, Scope.Scope>,
) =>
  Effect.gen(function* () {
    const job = yield* decode(input);
    const random = yield* SecureRandom.SecureRandom;
    const digest = yield* Digest.Digest;
    const own: { handler?: Handler } = {};
    const services = yield* Layer.build(
      Layer.fresh(
        Instance.dependencies({ model: job.model, key: Redacted.make(job.key) }).pipe(
          Layer.provideMerge(database),
          Layer.provideMerge(
            Layer.succeed(Restarts, { whileRunning: Effect.void, continuesRunning: false }),
          ),
          Layer.provide(
            Layer.mergeAll(
              Storage.layer,
              OwnApi.layerHandler((request) => own.handler!(request)),
              Layer.succeed(Source, { read: Effect.succeedNone }),
              Layer.succeed(Wakeups, { wakeBy: () => Effect.void }),
            ),
          ),
        ),
      ),
    );
    const app = yield* HttpRouter.toHttpEffect(Layer.fresh(Instance.ToolRoutes)).pipe(
      Effect.map(Effect.provideContext(services)),
      Effect.provideContext(services),
    );
    own.handler = HttpEffect.toWebHandlerWith<
      never,
      Scope.Scope | HttpServerRequest.HttpServerRequest
    >(Context.empty())(
      app.pipe(
        Effect.provideService(SecureRandom.SecureRandom, random),
        Effect.provideService(Digest.Digest, digest),
      ),
    );
    yield* register(own.handler);
    return yield* runAttempt(job).pipe(Effect.provideContext(services), Effect.flatMap(encode));
  }).pipe(
    Effect.scoped,
    // The attempt's agents reach its API through the relay: on Cloudflare nothing at the server's
    // address routes to the attempt's instance.
    Effect.provide(
      ConfigProvider.layerAdd(ConfigProvider.fromUnknown({ IS_SERVER_URL_REACHABLE: false }), {
        asPrimary: true,
      }),
    ),
    Effect.orDie,
  );
