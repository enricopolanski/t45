import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import type { Scope } from "effect/Scope";
import * as Stream from "effect/Stream";
import type { SqlClient } from "effect/sql/SqlClient";

/** Subscribe before the first read. Any number of commits during a read need only one reread. */
export const makeChanges = (sql: SqlClient) => {
  const watchers = new Set<(id?: string) => void>();
  const publishChange = (id?: string) =>
    sql.afterCommit(
      Effect.sync(() => {
        for (const notify of watchers) notify(id);
      }),
    );
  const watch = <A, E, R>(
    matches: (id: string) => boolean,
    read: Effect.Effect<A, E, R>,
    observe?: (notify: () => void) => Effect.Effect<void, never, Scope>,
  ) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const queue = yield* Queue.dropping<void>(1);
        const notify = (id?: string) => {
          if (id === undefined || matches(id)) Queue.offerUnsafe(queue, undefined);
        };
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            watchers.delete(notify);
            Queue.shutdownUnsafe(queue);
          }),
        );
        watchers.add(notify);
        if (observe) yield* observe(notify);
        return Stream.concat(
          Stream.fromEffect(read),
          Stream.fromQueue(queue).pipe(Stream.mapEffect(() => read)),
        );
      }),
    );
  return { watch, publishChange };
};
