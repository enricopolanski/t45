import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

/**
 * What happens to a conversation or benchmark run that was running when its instance stopped: the
 * instance starts again, then continues it or settles it as interrupted. A chart that was running
 * goes on from its saved state, and hears that its programs are lost.
 */
export class Restarts extends Context.Service<
  Restarts,
  {
    /** Makes sure the instance starts again, should it stop while a chat or a program runs. */
    readonly whileRunning: Effect.Effect<void>;
    /**
     * Whether a conversation or benchmark run found running at start runs again, or ends as
     * interrupted.
     */
    readonly continuesRunning: boolean;
  }
>()("t45/chats/Restarts") {}

/**
 * Whoever runs a Node server starts it again: a conversation continues from its saved disk, a
 * benchmark run with the attempts it has not recorded.
 */
export const layerNode = Layer.succeed(Restarts, {
  whileRunning: Effect.void,
  continuesRunning: true,
});
