// @effect-diagnostics nodeBuiltinImport:off
import * as NodeHttp from "node:http";

import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import { RunnerRpcs } from "@t45/contracts/resources/Runner";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { FetchHttpClient, HttpRouter } from "effect/http";

import { makeExecutions } from "./ExecutionOrchestrator.ts";
import { makeRoutes } from "./RunnerRpc.ts";
import * as SandboxManager from "./SandboxManager.ts";
import { makeScripts } from "./Scripts.ts";

const handlers = RunnerRpcs.toLayer(
  Effect.gen(function* () {
    return RunnerRpcs.of({
      ...(yield* makeScripts),
      ...(yield* makeExecutions),
      // Microsandbox VMs reach the server themselves, so this runner relays no requests.
      respond: () => Effect.void,
    });
  }),
).pipe(Layer.provide(SandboxManager.layer));

const routes = makeRoutes(
  Config.schema(Schema.Redacted(Schema.NonEmptyString), "T45_RUNNER_TOKEN").pipe(
    Effect.map(Redacted.value),
  ),
  "unbounded",
);

const layer = HttpRouter.serve(routes).pipe(
  Layer.provide(handlers),
  Layer.provide(
    NodeHttpServer.layerConfig(() => NodeHttp.createServer(), {
      host: Config.schema(Schema.NonEmptyString, "T45_RUNNER_HOST"),
      port: Config.Port("T45_RUNNER_PORT"),
    }),
  ),
  Layer.provide(Layer.merge(FetchHttpClient.layer, NodeCrypto.layerSecureRandom)),
);

NodeRuntime.runMain(Layer.launch(layer).pipe(Effect.withTracerEnabled(false)));
