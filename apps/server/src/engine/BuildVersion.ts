import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../config.ts";

/** The version of the running code. Every chart of a build shares it, and another build stops them. */
export class BuildVersion extends Context.Service<BuildVersion, string>()(
  "t45/engine/BuildVersion",
) {}

/**
 * The hash of the bundle that runs. The commit wouldn't do: a build of changed code that isn't
 * committed has the same one.
 */
export const layerFile = (path: string) =>
  Layer.effect(
    BuildVersion,
    Effect.gen(function* () {
      const digest = yield* Digest.Digest;
      const bundle = yield* (yield* FileSystem.FileSystem).readFile(path);
      return yield* digest.digestHex(Digest.sha256, bundle);
    }),
  );

/**
 * The commit of a release, for a platform where the code can't read its bundle. Without one, every
 * start counts as another build.
 */
export const layerCommit = Layer.effect(
  BuildVersion,
  Effect.gen(function* () {
    const environment = yield* ServerConfig.environment;
    if (environment._tag === "production") return environment.buildSha;
    return yield* (yield* SecureRandom.SecureRandom).uuidV4();
  }),
);
