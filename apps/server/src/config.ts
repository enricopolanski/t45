// @effect-diagnostics nodeBuiltinImport:off - Configuration recipes derive paths before services are built.
import * as NodePath from "node:path";

import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

export const logLevel = Config.LogLevel("LOG_LEVEL").pipe(Config.withDefault("Info"));
export const port = Config.Port("PORT").pipe(Config.withDefault(3773));
export const host = Config.String("HOST").pipe(Config.withDefault("127.0.0.1"));
export const logRequests = Config.Boolean("LOG_REQUESTS").pipe(Config.withDefault(false));
/** Address the agent VMs use to call this server. Override for a remote runner. */
export const serverUrl = Config.String("SERVER_URL").pipe(
  Config.orElse(() => port.pipe(Config.map((port) => `http://host.microsandbox.internal:${port}`))),
);
/**
 * Whether a Cloudflare runner reaches this server at `serverUrl`: its agents then call the server
 * directly instead of relaying their requests over the execution's stream.
 */
export const isServerUrlReachable = Config.Boolean("IS_SERVER_URL_REACHABLE").pipe(
  Config.withDefault(false),
);
export const toolInstance = Config.String("TOOL_INSTANCE").pipe(Config.withDefault(""));
export const builtInsFile = Config.String("BUILT_INS_FILE").pipe(Config.option);

const decodeClerkIssuer = (publishableKey: string) =>
  `https://${atob(publishableKey.replace(/^pk_(?:test|live)_/u, "")).replace(/\$$/u, "")}`;

export type Environment =
  | { readonly _tag: "development" }
  | {
      readonly _tag: "production";
      readonly buildSha: string;
      readonly clerkIssuer: string;
    };

export const environment = Config.String("BUILD_SHA").pipe(
  Config.option,
  Config.flatMap(
    Option.match({
      onNone: (): Config.Config<Environment> => Config.succeed({ _tag: "development" }),
      onSome: (buildSha): Config.Config<Environment> =>
        Config.String("AUTH_CLERK_PUBLISHABLE_KEY").pipe(
          Config.map((key) => ({
            _tag: "production",
            buildSha,
            clerkIssuer: decodeClerkIssuer(key),
          })),
        ),
    }),
  ),
);

/**
 * In release bundles the build replaces `process.env.BUILD_SHA` with the commit string, so
 * `environment` sees it even though the server's environment doesn't set it.
 */
export const layer = ConfigProvider.layerAdd(
  ConfigProvider.fromUnknown({ BUILD_SHA: process.env.BUILD_SHA }),
);

export const DEFAULT_DATABASE_URL = "postgres://t45:t45@127.0.0.1:5432/t45";
export const databaseUrl = Config.schema(
  Schema.Redacted(Schema.NonEmptyString),
  "DATABASE_URL",
).pipe(Config.withDefault(Redacted.make(DEFAULT_DATABASE_URL)));
export const databaseSchema = Config.schema(Schema.NonEmptyString, "DATABASE_SCHEMA").pipe(
  Config.option,
);
const dataDir = Config.schema(Schema.NonEmptyString, "DATA_DIR");
export const stateDir = dataDir.pipe(Config.map((dir) => NodePath.resolve(dir, "userdata")));
/** Each development instance keeps a whole `DATA_DIR` in here. */
export const instancesDir = dataDir.pipe(Config.map((dir) => NodePath.resolve(dir, "instances")));
export const attachmentsDir = stateDir.pipe(Config.map((dir) => NodePath.join(dir, "attachments")));

/**
 * The S3-compatible bucket (Cloudflare R2) that keeps attachment bytes, when all four variables are
 * set; none keeps them in `attachmentsDir`. Setting only some is a configuration error.
 */
export const attachmentsS3 = Config.all({
  endpoint: Config.option(Config.schema(Schema.NonEmptyString, "T45_ATTACHMENTS_S3_ENDPOINT")),
  bucket: Config.option(Config.schema(Schema.NonEmptyString, "T45_ATTACHMENTS_S3_BUCKET")),
  accessKeyId: Config.option(
    Config.schema(Schema.NonEmptyString, "T45_ATTACHMENTS_S3_ACCESS_KEY_ID"),
  ),
  secretAccessKey: Config.option(
    Config.schema(Schema.Redacted(Schema.NonEmptyString), "T45_ATTACHMENTS_S3_SECRET_ACCESS_KEY"),
  ),
}).pipe(
  Config.flatMap((settings) => {
    const complete = Option.all(settings);
    if (
      Option.isSome(complete) ||
      Object.values(settings).every((setting) => Option.isNone<unknown>(setting))
    ) {
      return Config.succeed(complete);
    }
    return Config.fail(
      new ConfigProvider.SourceError({
        message: "Set all four T45_ATTACHMENTS_S3_* variables, or none of them.",
      }),
    );
  }),
);

const isR2Endpoint = Schema.makeFilter((value: string) => {
  const url = URL.parse(value);
  return (
    url !== null &&
    url.protocol === "https:" &&
    url.hostname.endsWith(".r2.cloudflarestorage.com") &&
    url.origin === value.replace(/\/$/u, "")
  );
});
const decodeLocalRestoreAttachmentsR2 = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      endpoint: Schema.String.check(isR2Endpoint),
      bucket: Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/u)),
      accessKeyId: Schema.NonEmptyString,
      secretAccessKey: Schema.RedactedFromValue(Schema.NonEmptyString),
      sessionToken: Schema.optionalKey(Schema.RedactedFromValue(Schema.NonEmptyString)),
    }),
  ),
);

/** Source of missing attachment bytes when opening a local copy of a production database. */
export const localRestoreAttachmentsR2 = Config.schema(
  Schema.Redacted(Schema.String),
  "T45_LOCAL_RESTORE_ATTACHMENTS_R2",
).pipe(
  Config.option,
  Config.flatMap((raw) => {
    if (Option.isNone(raw)) return Config.succeed(Option.none());
    const source = decodeLocalRestoreAttachmentsR2(Redacted.value(raw.value));
    if (Option.isNone(source))
      return Config.fail(
        new ConfigProvider.SourceError({
          message:
            "T45_LOCAL_RESTORE_ATTACHMENTS_R2 needs JSON with an R2 endpoint, bucket, accessKeyId and secretAccessKey.",
        }),
      );
    return Config.all({ environment, host }).pipe(
      Config.flatMap(({ environment, host }) =>
        environment._tag === "production" && ["127.0.0.1", "::1", "localhost"].includes(host)
          ? Config.succeed(Option.some(source.value))
          : Config.fail(
              new ConfigProvider.SourceError({
                message:
                  "T45_LOCAL_RESTORE_ATTACHMENTS_R2 requires Clerk sign-in and a loopback host.",
              }),
            ),
      ),
    );
  }),
);

export const testLayer = (prefix: string) =>
  ConfigProvider.layer(
    Effect.gen(function* () {
      const filesystem = yield* FileSystem.FileSystem;
      const baseDir = yield* filesystem.makeTempDirectoryScoped({ prefix });
      return ConfigProvider.fromUnknown({
        LOG_LEVEL: "Error",
        PORT: 0,
        SERVER_URL: "http://127.0.0.1",
        HOST: "127.0.0.1",
        DATA_DIR: baseDir,
        LOG_REQUESTS: false,
      });
    }),
  );
