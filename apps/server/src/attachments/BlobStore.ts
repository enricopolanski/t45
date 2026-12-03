// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { AttachmentId } from "@t45/contracts/models/Attachment";
import { AwsClient } from "aws4fetch";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";

/**
 * Attachment bytes by blob key, the sha256 hex of the bytes, so identical uploads share one blob.
 * Bytes stored before blob keys are keyed by their attachment id. Blobs are never deleted: any
 * number of attachments may share one.
 */
export class BlobStore extends Context.Service<
  BlobStore,
  {
    /** The size of the stored bytes, or null when the store has none under `key`. */
    readonly readSize: (key: string) => Effect.Effect<number | null>;
    /**
     * Stores `body`, which must be `sizeBytes` long, under the sha256 hex of its bytes unless a
     * blob already has them, and answers that key. Bytes of another length store nothing.
     */
    readonly store: <E>(
      body: Stream.Stream<Uint8Array, E>,
      sizeBytes: number,
    ) => Effect.Effect<string, SizeMismatch | E>;
    /** The stored bytes and their size, or null when the store has none under `key`. */
    readonly read: (key: string) => Effect.Effect<StoredBytes | null>;
    /**
     * A short-lived link the browser can fetch the bytes from directly, answering with `response`'s
     * headers, or null when the bytes are only served through the app.
     */
    readonly link: (key: string, response: LinkResponse) => Effect.Effect<string | null>;
    /** Removes what uploads cut short before `before`, in epoch milliseconds, left behind. */
    readonly sweep: (before: number) => Effect.Effect<void>;
  }
>()("t45/attachments/BlobStore") {}

/** A body that wasn't the length its upload announced. */
export class SizeMismatch extends Schema.TaggedError<SizeMismatch>()("SizeMismatch", {
  received: Schema.Number,
}) {}

export interface LinkResponse {
  readonly contentType: string;
  readonly contentDisposition: string | null;
}

export interface StoredBytes {
  readonly sizeBytes: number;
  readonly stream: Stream.Stream<Uint8Array>;
}

/**
 * Blobs as files named by their key in the attachments directory. An upload's bytes arrive in a
 * `.part` file of their own first, so the key is known before anything is stored.
 */
const makeDirectoryStore = Effect.gen(function* () {
  const attachmentsDir = yield* ServerConfig.attachmentsDir;
  const fileSystem = yield* FileSystem.FileSystem;
  yield* fileSystem.makeDirectory(attachmentsDir, { recursive: true }).pipe(Effect.orDie);
  const pathOf = (key: string) => NodePath.join(attachmentsDir, key);
  const readSize = (key: string) =>
    fileSystem.stat(pathOf(key)).pipe(
      Effect.map((info) => Number(info.size)),
      Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(null)),
      Effect.orDie,
    );
  /** Writes the body to a `.part` file, then hands its key and path to `keep`; removes the file after. */
  const staged = <E, A>(
    body: Stream.Stream<Uint8Array, E>,
    sizeBytes: number,
    keep: (key: string, path: string) => Effect.Effect<A>,
  ) =>
    Effect.gen(function* () {
      const partPath = pathOf(`${NodeCrypto.randomUUID()}.part`);
      return yield* Effect.gen(function* () {
        const hash = NodeCrypto.createHash("sha256");
        let receivedBytes = 0;
        yield* Stream.run(
          body.pipe(
            Stream.takeWhile((chunk) => {
              receivedBytes += chunk.byteLength;
              return receivedBytes <= sizeBytes;
            }),
            Stream.tap((chunk) => Effect.sync(() => hash.update(chunk))),
          ),
          fileSystem.sink(partPath, { mode: 0o600 }),
        ).pipe(Effect.catchTags({ PlatformError: Effect.die }));
        if (receivedBytes !== sizeBytes)
          return yield* new SizeMismatch({ received: receivedBytes });
        const key = hash.digest("hex");
        return yield* keep(key, partPath);
      }).pipe(Effect.ensuring(fileSystem.remove(partPath, { force: true }).pipe(Effect.ignore)));
    });
  const sweep = Effect.fnUntraced(function* (before: number) {
    const entries = yield* fileSystem
      .readDirectory(attachmentsDir)
      .pipe(Effect.orElseSucceed(() => []));
    yield* Effect.forEach(
      entries,
      Effect.fnUntraced(function* (entry) {
        if (!entry.endsWith(".part")) return;
        const path = pathOf(entry);
        const info = yield* fileSystem.stat(path).pipe(Effect.option);
        const old = Option.exists(info, (stat) =>
          Option.exists(stat.mtime, (mtime) => mtime.getTime() < before),
        );
        if (old) yield* fileSystem.remove(path, { force: true }).pipe(Effect.orDie);
      }),
      { discard: true },
    );
  });
  const store = BlobStore.of({
    readSize,
    store: (body, sizeBytes) =>
      staged(body, sizeBytes, (key, path) =>
        Effect.gen(function* () {
          if ((yield* readSize(key)) === null)
            yield* fileSystem.rename(path, pathOf(key)).pipe(Effect.orDie);
          return key;
        }),
      ),
    read: Effect.fnUntraced(function* (key) {
      const sizeBytes = yield* readSize(key);
      if (sizeBytes === null) return null;
      return { sizeBytes, stream: fileSystem.stream(pathOf(key)).pipe(Stream.orDie) };
    }),
    link: () => Effect.succeed(null),
    sweep,
  });
  const keepRestoredBlob = (key: string, partPath: string) =>
    fileSystem.link(partPath, pathOf(key)).pipe(
      Effect.catchReason("PlatformError", "AlreadyExists", () => Effect.void),
      Effect.orDie,
    );
  return { store, staged, keepRestoredBlob };
});

const HOUR_SECONDS = 3600;

type AttachmentBucket = {
  readonly endpoint: string;
  readonly bucket: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: Redacted.Redacted<string>;
  readonly sessionToken?: Redacted.Redacted<string>;
};

function openAttachmentBucket(bucket: AttachmentBucket) {
  // R2 takes the region "auto". The client retries 5xx and 429 answers.
  const client = new AwsClient({
    accessKeyId: bucket.accessKeyId,
    secretAccessKey: Redacted.value(bucket.secretAccessKey),
    ...(bucket.sessionToken === undefined
      ? {}
      : { sessionToken: Redacted.value(bucket.sessionToken) }),
    service: "s3",
    region: "auto",
  });
  const bucketUrl = `${bucket.endpoint.replace(/\/+$/u, "")}/${bucket.bucket}`;
  // Some connections to the bucket never get past the handshake; a fresh attempt gets through.
  const send = (key: string, init: RequestInit) =>
    Effect.tryPromise((signal) => client.fetch(`${bucketUrl}/${key}`, { ...init, signal })).pipe(
      Effect.retry({ times: 5, schedule: Schedule.exponential("1 second") }),
      Effect.orDie,
    );
  const dieWithStatus = (response: Response, key: string) =>
    Effect.die(new Error(`The bucket answered ${response.status} for blob ${key}.`));

  const readSize = Effect.fnUntraced(function* (key: string) {
    const response = yield* send(key, { method: "HEAD" });
    if (response.status === 404) return null;
    if (response.status !== 200) return yield* dieWithStatus(response, key);
    return Number(response.headers.get("content-length"));
  });

  const read = Effect.fnUntraced(function* (key: string, options?: Pick<RequestInit, "redirect">) {
    const response = yield* send(key, { method: "GET", ...options });
    if (response.status === 404) return null;
    if (response.status !== 200) return yield* dieWithStatus(response, key);
    const sizeBytes = Number(response.headers.get("content-length"));
    const body = response.body;
    if (body === null) return { sizeBytes, stream: Stream.empty };
    return {
      sizeBytes,
      stream: Stream.fromReadableStream({
        evaluate: () => body,
        onError: (cause) => cause,
      }).pipe(Stream.orDie),
    };
  });
  return { client, bucketUrl, send, dieWithStatus, readSize, read };
}

/** Blobs as objects named by their key in an S3-compatible bucket, such as Cloudflare R2. */
export const layerS3 = (bucket: AttachmentBucket) =>
  Layer.effect(
    BlobStore,
    Effect.gen(function* () {
      const { store: directory, staged } = yield* makeDirectoryStore;
      const { client, bucketUrl, send, dieWithStatus, readSize, read } =
        openAttachmentBucket(bucket);

      return BlobStore.of({
        readSize,

        store: (body, sizeBytes) =>
          staged(body, sizeBytes, (key, path) =>
            Effect.gen(function* () {
              if ((yield* readSize(key)) !== null) return key;
              // A file-backed body streams from disk and is read afresh for each retry.
              const file = yield* Effect.promise(() => NodeFS.openAsBlob(path));
              // The key is the body's sha256, so a bucket that checks the payload hash refuses
              // bytes that don't match it.
              const response = yield* send(key, {
                method: "PUT",
                body: file,
                headers: { "x-amz-content-sha256": key },
              });
              if (response.status !== 200) return yield* dieWithStatus(response, key);
              return key;
            }),
          ),

        read: Effect.fnUntraced(function* (key) {
          // Transition: attachments stored before the bucket keep their bytes in the attachments
          // directory until scripts/move-attachments-to-s3.ts moves them, so a key that is still a
          // local file is read from there. Remove this once that backfill has run.
          const moving = yield* directory.read(key);
          if (moving !== null) return moving;
          return yield* read(key);
        }),

        link: Effect.fnUntraced(function* (key, response) {
          if ((yield* directory.readSize(key)) !== null) return null;
          const url = new URL(`${bucketUrl}/${key}`);
          url.searchParams.set("X-Amz-Expires", String(2 * HOUR_SECONDS));
          url.searchParams.set("response-content-type", response.contentType);
          if (response.contentDisposition !== null) {
            url.searchParams.set("response-content-disposition", response.contentDisposition);
          }
          url.searchParams.set("response-cache-control", `private, max-age=${HOUR_SECONDS}`);
          // Signed as of the start of the hour, so the link stays the same for that hour and the
          // browser reuses its cached bytes; it is valid for at least another hour.
          const now = yield* Clock.currentTimeMillis;
          const signedAt = DateTime.makeUnsafe(now - (now % (HOUR_SECONDS * 1000)));
          const signed = yield* Effect.promise(() =>
            client.sign(url.toString(), {
              method: "GET",
              aws: {
                signQuery: true,
                datetime: DateTime.formatIso(signedAt).replace(/[:-]|\.\d{3}/gu, ""),
              },
            }),
          );
          return signed.url;
        }),

        sweep: directory.sweep,
      });
    }),
  );

const isAttachmentId = Schema.is(AttachmentId);
const isBlobDigest = (key: string) => /^[\da-f]{64}$/u.test(key);

/**
 * A local production restore uses R2 only to fill gaps in its attachment directory. The server
 * serves the cached bytes through its normal attachment authorization and stores uploads locally.
 */
const layerLocalRestore = (bucket: AttachmentBucket) =>
  Layer.effect(
    BlobStore,
    Effect.gen(function* () {
      const { store, staged, keepRestoredBlob } = yield* makeDirectoryStore;
      const { read } = openAttachmentBucket(bucket);
      return BlobStore.of({
        ...store,
        read: Effect.fnUntraced(function* (key) {
          const hasDigest = isBlobDigest(key);
          if (!hasDigest && !isAttachmentId(key)) return null;
          const local = yield* store.read(key);
          if (local !== null) return local;
          const remote = yield* read(key, { redirect: "error" });
          if (remote === null) return null;
          if (!Number.isSafeInteger(remote.sizeBytes) || remote.sizeBytes < 0)
            return yield* Effect.die(new Error("R2 gave an invalid restored attachment size."));
          yield* staged(remote.stream, remote.sizeBytes, (digest, partPath) =>
            hasDigest && digest !== key
              ? Effect.die(new Error("A restored attachment did not match its stored digest."))
              : keepRestoredBlob(key, partPath),
          ).pipe(Effect.orDie);
          return yield* store.read(key);
        }),
      });
    }),
  );

/** An explicit local restore takes precedence over the deployment's writable attachment bucket. */
export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const restore = yield* ServerConfig.localRestoreAttachmentsR2;
    if (Option.isSome(restore)) return layerLocalRestore(restore.value);
    const bucket = yield* ServerConfig.attachmentsS3;
    return Option.isSome(bucket)
      ? layerS3(bucket.value)
      : Layer.effect(
          BlobStore,
          Effect.map(makeDirectoryStore, ({ store }) => store),
        );
  }),
);
