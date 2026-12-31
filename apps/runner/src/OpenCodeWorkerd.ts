/**
 * OpenCode for runs without a container on this machine: the Worker that the Cloudflare runner uses,
 * in a workerd process of its own for each execution.
 */
import { ExecutionFailed, ExecutionRequestJson } from "@t45/contracts/resources/Runner";
import type { ExecutionRequest } from "@t45/contracts/resources/Runner";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as FileSystem from "effect/FileSystem";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import { buildOpenCodeWorker } from "../scripts/build-opencode-worker.ts";
import type { AgentSetup } from "./AgentSetup.ts";
import { connectOverHttp, type Sandbox, SandboxError } from "./ExecutionOrchestrator.ts";
import { serveWorkerd } from "./programs/serveWorkerd.ts";

/** In KiB, the memory of a VM. */
const DATA_LIMIT = 2 * 1024 * 1024;

/** OpenCode calls its provider, and its tools the server, which can be on this machine. */
const configOf = (chunks: readonly string[]) => `
using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
  services = [
    (name = "main", worker = .main),
    (name = "internet", network = (allow = ["public", "private"], tlsOptions = (trustBrowserCas = true))),
    (name = "storage", disk = (writable = true)),
  ],
  sockets = [(name = "http", http = (), service = "main")],
);
const main :Workerd.Worker = (
  modules = [${["worker.js", ...chunks.map((chunk) => `chunks/${chunk}`)]
    .map((path) => `(name = "${path}", esModule = embed "${path}")`)
    .join(", ")}],
  bindings = [(name = "OPENCODE", durableObjectNamespace = "OpenCodeHost")],
  durableObjectNamespaces = [(className = "OpenCodeHost", uniqueKey = "opencode", enableSql = true)],
  durableObjectStorage = (localDisk = "storage"),
  compatibilityDate = "2026-11-19",
);
`;

const encodeRequest = Schema.encodeSync(ExecutionRequestJson);
const decodeRefusal = HttpClientResponse.schemaBodyJson(Schema.NullOr(Schema.String));

const failure = (operation: string) =>
  Effect.mapError((cause: unknown) => new SandboxError({ operation, cause }));

export const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t45-opencode-" });
  /** Built for the first run, as most runners never have one. */
  const build = yield* Effect.tryPromise(() =>
    buildOpenCodeWorker("opencode-local.ts", directory),
  ).pipe(
    Effect.andThen(fileSystem.readDirectory(path.join(directory, "chunks"))),
    Effect.andThen((chunks) =>
      fileSystem.writeFileString(path.join(directory, "config.capnp"), configOf(chunks)),
    ),
    failure("build"),
    Effect.uninterruptible,
    Effect.cached,
  );

  /** Starts OpenCode for an execution; the scope ends its process. */
  const start = Effect.fn("OpenCodeWorkerd.start")(function* (
    request: ExecutionRequest,
    agent: AgentSetup,
  ) {
    yield* build;
    // OpenCode's database needs a file, which lasts as long as the process.
    const storage = yield* fileSystem
      .makeTempDirectoryScoped({ prefix: "t45-opencode-run-" })
      .pipe(failure("start"));
    const port = yield* serveWorkerd(directory, DATA_LIMIT, [
      `--directory-path=storage=${storage}`,
    ]).pipe(failure("start"));
    const url = `http://127.0.0.1:${port}`;
    const password = Base64Url.encode(yield* random.randomBytes(24));
    const execution = encodeRequest({
      ...request,
      // They go with its messages instead.
      files: {},
      // The name that only VMs know this machine by.
      serverUrl: request.serverUrl.replace("host.microsandbox.internal", "127.0.0.1"),
      isServerUrlReachable: true,
    });
    const refusal = yield* HttpClientRequest.post(`${url}/start`).pipe(
      HttpClientRequest.bodyJsonUnsafe({ execution, password }),
      HttpClient.execute,
      Effect.flatMap(decodeRefusal),
      failure("start"),
    );
    if (refusal !== null) return yield* new ExecutionFailed({ reason: refusal });
    return {
      // Its tools are OpenCode plugin tools, not MCP servers to wait for.
      opencode: yield* connectOverHttp(url, Redacted.make(password), { ...agent, mcpServers: {} }),
      write: null,
      save: Effect.succeed(new Uint8Array()),
    } satisfies Sandbox;
  });
  return { start };
});
