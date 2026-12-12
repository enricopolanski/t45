/**
 * What changed in which chat, as it happens, for the streams members have open: a chat's row, its
 * sessions, messages, inputs and questions, the text an agent is streaming, an input committed
 * for it, and its deletion.
 *
 * Each stream holds only the changes it asked for, and at most `BACKLOG` it hasn't sent: a client
 * that stops reading keeps its stream open, and its request, for as long as its connection lasts.
 * Past that, what the stream holds becomes one `missed`, and it reads everything again.
 */
import type { ChatId } from "@t45/contracts/models/Chat";
import type { ExecutionUpdate } from "@t45/contracts/resources/Runner";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

export type ChatChange = {
  readonly chatId: ChatId;
} & (
  | { readonly kind: "chat" }
  | { readonly kind: "sessions" }
  | {
      readonly kind: "messages";
      readonly sessionId: string;
      readonly messageIds: ReadonlyArray<string>;
    }
  | { readonly kind: "delta"; readonly event: Extract<ExecutionUpdate, { _tag: "delta" }> }
  | { readonly kind: "inputs" }
  | { readonly kind: "questions" }
  | { readonly kind: "posted" }
  | { readonly kind: "deleted" }
);

/** The stream fell too far behind and dropped what it held: read everything again. */
export interface Missed {
  readonly kind: "missed";
}

const MISSED: Missed = { kind: "missed" };

/** Changes one stream holds before it drops them for `missed`. */
const BACKLOG = 1_000;

interface Subscriber {
  readonly accepts: (change: ChatChange) => boolean;
  readonly queue: Queue.Queue<ChatChange | Missed>;
}

const make = () => {
  const subscribers = new Set<Subscriber>();
  const subscribe = Effect.fnUntraced(function* (
    accepts: Subscriber["accepts"],
    capacity = BACKLOG,
  ) {
    const queue = yield* Queue.dropping<ChatChange | Missed>(capacity);
    const subscriber = { accepts, queue };
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        subscribers.delete(subscriber);
        Queue.shutdownUnsafe(queue);
      }),
    );
    subscribers.add(subscriber);
    return Stream.fromQueue(queue);
  });

  return {
    subscribe,
    publish: (change: ChatChange) =>
      Effect.sync(() => {
        for (const { accepts, queue } of subscribers) {
          if (!accepts(change) || Queue.offerUnsafe(queue, change)) continue;
          while (Queue.sizeUnsafe(queue) > 0) Queue.takeUnsafe(queue);
          Queue.offerUnsafe(queue, MISSED);
        }
      }),
    /** Subscribe before the first read. A pending reread already covers later changes. */
    watch: <A, E, R>(accepts: Subscriber["accepts"], read: Effect.Effect<A, E, R>) =>
      Stream.unwrap(
        Effect.map(subscribe(accepts, 1), (events) =>
          Stream.concat(Stream.fromEffect(read), events.pipe(Stream.mapEffect(() => read))),
        ),
      ),
    /** Coalesce bursts of progress reports into one listing per second. */
    watchList: <A, E, R>(
      read: Effect.Effect<A, E, R>,
      include?: (chatId: ChatId) => Effect.Effect<boolean>,
    ) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const events = yield* subscribe(
            ({ kind }) =>
              kind === "chat" || kind === "posted" || (include === undefined && kind === "deleted"),
          );
          const relevant =
            include === undefined
              ? events
              : events.pipe(
                  Stream.filterEffect((change) =>
                    change.kind === "missed" ? Effect.succeed(true) : include(change.chatId),
                  ),
                );
          return Stream.concat(
            Stream.fromEffect(read),
            relevant.pipe(
              Stream.groupedWithin(BACKLOG, "1 second"),
              Stream.mapEffect(() => read),
            ),
          );
        }),
      ),
  };
};

export class ChatEvents extends Context.Service<ChatEvents, ReturnType<typeof make>>()(
  "t45/chats/ChatEvents",
) {}
export const layer = Layer.sync(ChatEvents, make);
