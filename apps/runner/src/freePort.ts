import * as NodeSocketServer from "@effect/platform-node/NodeSocketServer";
import * as Effect from "effect/Effect";

import { SandboxError } from "./ExecutionOrchestrator.ts";

/** For what a VM serves to this machine. */
export const freePort = NodeSocketServer.make({ host: "127.0.0.1", port: 0 }).pipe(
  Effect.map(({ address }) => (address._tag === "UnixPathAddress" ? 0 : address.port)),
  Effect.scoped,
  Effect.mapError((cause) => new SandboxError({ operation: "port", cause })),
);
