// @effect-diagnostics nodeBuiltinImport:off - Passes requests on as they come, streams included.
/**
 * Where an agent on the browser's machine reaches its model and T45. The sandbox could swap the
 * placeholders for the keys itself, but only by opening up all HTTPS of the machine: websites would
 * then see its connections, and no longer Chromium's.
 */
import * as NodeHttp from "node:http";
import * as NodeHttps from "node:https";

import type { ExecutionRequest } from "@t45/contracts/resources/Runner";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";

import { type AgentSetup, secretPlaceholder, TOOL_TOKEN_PLACEHOLDER } from "../AgentSetup.ts";

type Passenger = {
  readonly provider: AgentSetup["provider"];
  readonly request: Pick<ExecutionRequest, "providerKey" | "serverUrl" | "toolToken">;
};

/** What the paths of requests to the model start with. All others go to T45. */
const MODEL = "/model/";

const routeOf = (path: string, { provider, request }: Passenger) =>
  path.startsWith(MODEL)
    ? {
        url: new URL(`https://${provider.host}${provider.path}/${path.slice(MODEL.length)}`),
        placeholder: secretPlaceholder(provider.keyEnv),
        secret: request.providerKey,
      }
    : {
        // The name that only VMs know this machine by.
        url: new URL(path, request.serverUrl.replace("host.microsandbox.internal", "127.0.0.1")),
        placeholder: TOOL_TOKEN_PLACEHOLDER,
        secret: request.toolToken,
      };

/** One for each machine, on a port of its own. The scope closes it. */
export const makeRelay = Effect.gen(function* () {
  let passenger: Passenger | null = null;
  const server = yield* Effect.acquireRelease(
    Effect.callback<NodeHttp.Server>((resume) => {
      const server = NodeHttp.createServer((incoming, answer) => {
        const { method, url: path = "", headers } = incoming;
        const refuse = (status: number) => answer.writeHead(status).end();
        // Only pages in the browser say where they come from, and this isn't for them.
        if (passenger === null || headers.origin !== undefined) return refuse(403);
        if (!path.startsWith(MODEL) && !path.startsWith("/api/")) return refuse(404);
        const { url, placeholder, secret } = routeOf(path, passenger);
        const { host: _host, connection: _connection, ...rest } = headers;
        const { request } = url.protocol === "https:" ? NodeHttps : NodeHttp;
        const outgoing = request(url, {
          method,
          headers: Object.fromEntries(
            Object.entries(rest).map(([name, value]) => [
              name,
              typeof value === "string"
                ? value.replaceAll(placeholder, () => Redacted.value(secret))
                : value,
            ]),
          ),
        });
        outgoing.on("response", (response) => {
          answer.writeHead(response.statusCode!, response.headers);
          response.on("error", () => answer.destroy());
          response.pipe(answer);
        });
        outgoing.on("error", () => (answer.headersSent ? answer.destroy() : refuse(502)));
        answer.on("close", () => outgoing.destroy());
        incoming.pipe(outgoing);
      });
      server.listen(0, "127.0.0.1", () => resume(Effect.succeed(server)));
    }),
    (server) =>
      Effect.sync(() => {
        server.close();
        server.closeAllConnections();
      }),
  );
  const { port } = server.address() as { readonly port: number };
  return {
    port,
    url: `http://host.microsandbox.internal:${port}`,
    /** Lets this agent through, until the scope closes. */
    carry: (next: Passenger) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          passenger = next;
        }),
        () =>
          Effect.sync(() => {
            passenger = null;
          }),
      ),
  };
});
