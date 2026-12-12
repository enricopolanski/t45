import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";

/**
 * A worker reads its pending rows at startup and after commits. Wakeups can coalesce because
 * work is persisted by the writer and acknowledged by the receiver in their transactions.
 */
export const makeWorker = Effect.gen(function* () {
  const scope = yield* Effect.scope;
  const signals = yield* Queue.dropping<void>(1);
  const notify = () => {
    Queue.offerUnsafe(signals, undefined);
  };
  const wake = Effect.sync(notify);
  const start = (drain: Effect.Effect<void>) =>
    Queue.take(signals).pipe(
      Effect.andThen(drain),
      Effect.catchCauseIf(
        (cause) => !Cause.hasInterruptsOnly(cause),
        (cause) => Effect.logError("Processing pending work failed", { cause }),
      ),
      Effect.forever,
      Effect.forkIn(scope),
      Effect.andThen(wake),
    );
  return { notify, wake, start };
});
