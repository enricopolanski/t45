import * as Cause from "effect/Cause";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { HttpEffect, HttpRouter, HttpServerRequest } from "effect/http";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as Scope from "effect/Scope";

import * as Instance from "../Instance.ts";
import { Source } from "../BuiltIns.ts";
import { Wakeups } from "../automations/Schedules.ts";
import * as OwnApi from "../runner/OwnApi.ts";
import { runAttempt } from "./BenchmarkAttempt.ts";
import { holdOnFailure, makeFailedResult, SandboxJob, SandboxResult } from "./BenchmarkSandbox.ts";
import * as Storage from "./BenchmarkStorage.ts";
import { isDatabaseFailure } from "../persistence/DatabaseFailure.ts";

export const INSTANCE_PREFIX = "benchmark-";
export type Handler = (request: Request) => Promise<Response>;

const decode = Schema.decodeUnknownEffect(SandboxJob);
const encode = Schema.encodeEffect(SandboxResult);

/**
 * Makes the drop of the disposable databases on `database` that attempts left behind, as a process
 * that crashed hard leaves them. It drops them only the first time it runs, before the process made
 * databases of its own, so a process runs it before each of its attempts. Never where other
 * processes run attempts on the same database, as instances on Cloudflare do: theirs would go too.
 */
export const makeLeftoverDatabasesDrop = <E>(database: Layer.Layer<SqlClient.SqlClient, E>) =>
  Effect.cached(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const leftovers = yield* sql<{ readonly name: string }>`SELECT nspname AS name
        FROM pg_namespace WHERE nspname ~ ${"^t45_bench_[0-9a-f]{16}$"}`;
      // Each name matched the pattern above, so it needs no escaping.
      for (const { name } of leftovers)
        yield* sql.unsafe(`DROP SCHEMA IF EXISTS "${name}" CASCADE`);
    }).pipe(
      Effect.provide(database),
      // A failed drop leaves them to the next start instead of failing every attempt; an
      // interrupted one isn't kept, so the next attempt drops them.
      Effect.catchCauseIf(
        (cause) => !Cause.hasInterruptsOnly(cause),
        (cause) => Effect.logWarning("Dropping leftover benchmark databases failed", cause),
      ),
    ),
  );

/**
 * Hosts the ordinary T45 API on the disposable repositories for one attempt, and says what became
 * of it whatever failed it. Only an interruption, as by a stop, leaves it without a result.
 */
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
    return yield* runAttempt(job).pipe(
      Effect.provideContext(services),
      // In an instance that runs, what fails besides its database is what the case or its agent gives
      // it, as a step it can't create or an answer its database refuses. Another try would fail the
      // same way, so it isn't held.
      Effect.catchCauseIf(
        (cause) => !Cause.hasInterruptsOnly(cause) && !isDatabaseFailure(cause),
        (cause) =>
          Effect.as(
            Effect.logError("A benchmark case could not finish", cause),
            makeFailedResult(
              "The isolated instance could not finish this case. Check its starting state; the server log has the details.",
            ),
          ),
      ),
    );
  }).pipe(
    Effect.scoped,
    // What is left is T45's own: the instance could not start, as when its database could not be
    // made, or it lost that database once it ran.
    holdOnFailure,
    Effect.flatMap(encode),
    // The attempt's agents reach its API through the relay: on Cloudflare nothing at the server's
    // address routes to the attempt's instance.
    Effect.provide(
      ConfigProvider.layerAdd(ConfigProvider.fromUnknown({ IS_SERVER_URL_REACHABLE: false }), {
        asPrimary: true,
      }),
    ),
    Effect.orDie,
  );
