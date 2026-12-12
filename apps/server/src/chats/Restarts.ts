import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

/**
 * The instance host schedules wakeups and determines whether a benchmark can resume.
 * Chat recovery is independent of the host.
 */
export class Restarts extends Context.Service<
  Restarts,
  {
    /** Makes sure the instance starts again, should it stop while a chat runs. */
    readonly whileRunning: Effect.Effect<void>;
    /** Whether to continue a benchmark after a restart. */
    readonly continuesRunning: boolean;
  }
>()("t45/chats/Restarts") {}

/**
 * Whoever runs a Node server starts it again. A benchmark can run any unrecorded attempts.
 */
export const layerNode = Layer.succeed(Restarts, {
  whileRunning: Effect.void,
  continuesRunning: true,
});
