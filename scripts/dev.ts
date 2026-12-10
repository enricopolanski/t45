#!/usr/bin/env node

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { Command, Flag } from "effect/cli";
import { ChildProcess } from "effect/process";

const PORTS = { server: 13773, runner: 8790, web: 5733 };
const BIND_HOSTS = ["localhost", "127.0.0.1", "::1", "0.0.0.0", "::"] as const;

class DevConfigurationError extends Schema.TaggedError<DevConfigurationError>()(
  "DevConfigurationError",
  { cause: Schema.Defect() },
) {
  override get message() {
    return "Invalid development configuration: check the server bind host/port and shared runner URL/token.";
  }
}

class DevProcessError extends Schema.TaggedError<DevProcessError>()("DevProcessError", {
  operation: Schema.Literals(["spawn", "wait-for-exit"]),
  cause: Schema.Defect(),
}) {
  override get message() {
    return `Development process operation "${this.operation}" failed.`;
  }
}

export const runDev = Effect.fnUntraced(function* (
  input: {
    readonly homeDir?: string | undefined;
    readonly host?: string | undefined;
    readonly port?: number | undefined;
    readonly runnerPort?: number | undefined;
    readonly webPort?: number | undefined;
    readonly dryRun?: boolean | undefined;
  },
  launch = { cwd: process.cwd(), env: process.env },
) {
  const baseEnv = {
    ...launch.env,
    ...(input.host !== undefined ? { HOST: input.host } : {}),
    ...(input.port !== undefined ? { PORT: String(input.port) } : {}),
    RUNNER_URL: launch.env.RUNNER_URL?.trim(),
    RUNNER_TOKEN: launch.env.RUNNER_TOKEN?.trim(),
  };
  const localRunner = !baseEnv.RUNNER_URL;
  const config = yield* Config.all({
    host: Config.schema(Schema.Literals(BIND_HOSTS), "HOST").pipe(Config.withDefault("127.0.0.1")),
    port: Config.Port("PORT").pipe(Config.option, Config.map(Option.getOrUndefined)),
    runnerUrl: localRunner ? Config.succeed(undefined) : Config.URL("RUNNER_URL"),
    runnerToken: localRunner
      ? Config.succeed(undefined)
      : Config.schema(Schema.NonEmptyString, "RUNNER_TOKEN").pipe(Config.map(Redacted.make)),
  }).pipe(
    Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: baseEnv }))),
    Effect.mapError((cause) => new DevConfigurationError({ cause })),
  );
  // Fixed ports: a second dev run on this machine fails on the busy port instead of moving.
  const ports = {
    server: config.port ?? PORTS.server,
    runner: input.runnerPort ?? PORTS.runner,
    web: input.webPort ?? PORTS.web,
  };
  const path = yield* Path.Path;
  // Ignore ambient DATA_DIR so a parent application cannot redirect dev into its live data.
  const homeDir = path.resolve(input.homeDir?.trim() || path.join(launch.cwd, ".t45"));
  const env: NodeJS.ProcessEnv = {
    ...baseEnv,
    DATA_DIR: homeDir,
    BUILT_INS_FILE:
      baseEnv.BUILT_INS_FILE ?? path.join(launch.cwd, "packages/capabilities/dist/built-ins.json"),
    HOST: config.host,
    PORT: String(ports.server),
    WEB_PORT: String(ports.web),
    LOG_REQUESTS: baseEnv.LOG_REQUESTS ?? "true",
  };
  if (localRunner) {
    const token = yield* (yield* SecureRandom.SecureRandom).uuidV4();
    env.T45_RUNNER_HOST = "127.0.0.1";
    env.T45_RUNNER_PORT = String(ports.runner);
    env.T45_RUNNER_TOKEN = token;
    env.RUNNER_URL = `http://127.0.0.1:${ports.runner}`;
    env.RUNNER_TOKEN = token;
  } else {
    env.RUNNER_URL = config.runnerUrl?.toString();
    env.RUNNER_TOKEN = config.runnerToken && Redacted.value(config.runnerToken);
  }

  yield* Effect.logInfo(
    `[dev-runner] serverPort=${ports.server} webPort=${ports.web} runnerUrl=${config.runnerUrl?.origin ?? env.RUNNER_URL} baseDir=${homeDir}`,
  );
  if (input.dryRun) return 0;

  yield* Effect.logInfo(
    "Sign in with any email, or open a browser with vp run browser --email <email>.",
  );

  const args = ["run", "--no-cache", "--filter=@t45/web", "--filter=t45"];
  if (localRunner) args.push("--filter=@t45/runner");
  args.push("--parallel", "dev");
  const child = yield* ChildProcess.make("vp", args, {
    cwd: launch.cwd,
    env,
    extendEnv: false,
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
    // Terminal signals reach Vite+ directly; the scope cleans it up on other interruptions.
    detached: false,
    forceKillAfter: "1500 millis",
  }).pipe(Effect.mapError((cause) => new DevProcessError({ operation: "spawn", cause })));
  return yield* child.exitCode.pipe(
    Effect.mapError((cause) => new DevProcessError({ operation: "wait-for-exit", cause })),
  );
});

const cli = Command.make("dev", {
  homeDir: Flag.String("home-dir").pipe(
    Flag.withDescription("State directory; defaults to this checkout's .t45."),
    Flag.optional,
    Flag.map(Option.getOrUndefined),
  ),
  host: Flag.String("host").pipe(
    Flag.withDescription("Server bind host: loopback or a wildcard."),
    Flag.optional,
    Flag.map(Option.getOrUndefined),
  ),
  port: Flag.Int("port").pipe(
    Flag.withSchema(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65535 }))),
    Flag.withDescription("Server port; defaults to 13773."),
    Flag.optional,
    Flag.map(Option.getOrUndefined),
  ),
  runnerPort: Flag.Int("runner-port").pipe(
    Flag.withSchema(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65535 }))),
    Flag.withDescription("Local runner port; defaults to 8790."),
    Flag.optional,
    Flag.map(Option.getOrUndefined),
  ),
  webPort: Flag.Int("web-port").pipe(
    Flag.withSchema(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65535 }))),
    Flag.withDescription("Web port; defaults to 5733."),
    Flag.optional,
    Flag.map(Option.getOrUndefined),
  ),
  dryRun: Flag.Boolean("dry-run").pipe(
    Flag.withDescription("Print the selected configuration without starting services."),
    Flag.withDefault(false),
  ),
}).pipe(
  Command.withDescription("Start the web, server, and agent runner together."),
  Command.withHandler((input) =>
    runDev(input).pipe(
      Effect.tap((exitCode) =>
        Effect.sync(() => {
          process.exitCode = exitCode;
        }),
      ),
    ),
  ),
);

if (import.meta.main) {
  Command.run(cli, { version: "0.0.0" }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layerSecureRandom,
        Logger.layer([Logger.consolePretty()]),
      ),
    ),
    NodeRuntime.runMain,
  );
}
