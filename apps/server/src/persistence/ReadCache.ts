import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as SqlClient from "effect/sql/SqlClient";

/** Long enough to keep clicks off the database; only writes that bypass the repositories wait it out. */
const TTL_MS = 60_000;

/**
 * Rows read on most requests and written rarely, kept by the repository that writes them: every
 * write goes through the one server instance, so a write empties the cache before it runs and again
 * once it commits. A read that overlaps a write is returned but not kept, so a row read before a
 * commit never outlives it; reads inside a transaction skip the cache.
 */
export const make = <K, V>(sql: SqlClient.SqlClient) => {
  const entries = new Map<K, { readonly value: V; readonly expiresAt: number }>();
  let generation = 0;
  const clear = Effect.sync(() => {
    generation++;
    entries.clear();
  });
  return {
    get: <E, R>(key: K, load: Effect.Effect<V, E, R>) =>
      Effect.gen(function* () {
        // A transaction reads its own writes, which aren't committed yet: it neither reads nor keeps them.
        if (Option.isSome(yield* Effect.serviceOption(sql.transactionService))) return yield* load;
        const now = yield* Clock.currentTimeMillis;
        const cached = entries.get(key);
        if (cached !== undefined && cached.expiresAt > now) return cached.value;
        const started = generation;
        const value = yield* load;
        if (started === generation) entries.set(key, { value, expiresAt: now + TTL_MS });
        return value;
      }),
    /** Runs `write`, emptying the cache around it. */
    writing: <A, E, R>(write: Effect.Effect<A, E, R>) =>
      clear.pipe(
        Effect.andThen(write),
        Effect.tap(() => sql.afterCommit(clear)),
      ),
  };
};
