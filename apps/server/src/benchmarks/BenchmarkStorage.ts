import * as Crypto from "effect/Crypto";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import { BlobStore, SizeMismatch } from "../attachments/BlobStore.ts";
import { ChatDisks } from "../chats/ChatDisks.ts";

const blobs = Layer.effect(
  BlobStore,
  Effect.gen(function* () {
    const crypto = yield* Crypto.Crypto;
    const bytes = new Map<string, Uint8Array>();
    return BlobStore.of({
      readSize: (key) => Effect.sync(() => bytes.get(key)?.byteLength ?? null),
      read: (key) =>
        Effect.sync(() => {
          const file = bytes.get(key);
          return file === undefined
            ? null
            : { sizeBytes: file.byteLength, stream: Stream.succeed(file) };
        }),
      store: (body, sizeBytes) =>
        Effect.gen(function* () {
          let received = 0;
          const file = yield* Stream.mkUint8Array(
            body.pipe(
              Stream.takeWhile((chunk) => {
                received += chunk.byteLength;
                return received <= sizeBytes;
              }),
            ),
          );
          if (received !== sizeBytes) return yield* new SizeMismatch({ received });
          const key = yield* crypto.randomUUIDv4().pipe(Effect.orDie);
          bytes.set(key, file);
          return key;
        }),
      link: () => Effect.succeed(null),
      sweep: () => Effect.void,
    });
  }),
);

// Each attempt has one initial turn. Its transcript is retained by the benchmark, and
// the execution disk has no later consumer.
export const layer = Layer.merge(
  blobs,
  Layer.succeed(ChatDisks, {
    read: () => Effect.succeed(null),
    save: () => Effect.void,
    remove: () => Effect.void,
  }),
);
