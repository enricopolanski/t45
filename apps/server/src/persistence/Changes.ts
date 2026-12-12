import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import type { Scope } from "effect/Scope";
import * as Stream from "effect/Stream";
import type { SqlClient } from "effect/sql/SqlClient";

/** Notify scoped observers synchronously after the outer transaction commits. */
export const makeChangeFeed = <Args extends ReadonlyArray<unknown>>(sql: SqlClient) => {
  const watchers = new Set<(...args: Args) => void>();
  const observeChanges = (notify: (...args: Args) => void) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        watchers.add(notify);
      }),
      () =>
        Effect.sync(() => {
          watchers.delete(notify);
        }),
    );
  const publishChange = (...args: Args) =>
    sql.afterCommit(
      Effect.sync(() => {
        for (const notify of watchers) notify(...args);
      }),
    );
  return { observeChanges, publishChange };
};

/** Subscribe before the first read. Any number of commits during a read need only one reread. */
export const makeChanges = (sql: SqlClient) => {
  const { observeChanges, publishChange } = makeChangeFeed<[id?: string]>(sql);
  const watch = <A, E, R>(
    matches: (id: string) => boolean,
    read: Effect.Effect<A, E, R>,
    observe?: (notify: () => void) => Effect.Effect<void, never, Scope>,
  ) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const queue = yield* Effect.acquireRelease(Queue.dropping<void>(1), Queue.shutdown);
        const notify = (id?: string) => {
          if (id === undefined || matches(id)) Queue.offerUnsafe(queue, undefined);
        };
        yield* observeChanges(notify);
        if (observe) yield* observe(notify);
        return Stream.concat(
          Stream.fromEffect(read),
          Stream.fromQueue(queue).pipe(Stream.mapEffect(() => read)),
        );
      }),
    );
  return { watch, publishChange };
};
