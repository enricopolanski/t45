/**
 * The OpenCode Worker: for a run without a container, an OpenCode host per execution, which serves
 * OpenCode's API to the runner as a container does. Only the runner reaches it, through its binding;
 * the Worker answers nothing on its own route. Its tools reach T45 directly when the server is
 * reachable, else through the runner's execution.
 */
import { ExecutionRequestJson } from "@t45/contracts/resources/Runner";
import { DurableObject } from "cloudflare:workers";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";

import { fetchServerDirectly, relayToServer } from "./relay.ts";

interface OpenCodeEnv {
  readonly EXECUTION: DurableObjectNamespace<import("./execution.ts").Execution>;
}

const decodeRequest = Schema.decodeSync(ExecutionRequestJson);

/** One execution's OpenCode, by the execution's root session id. */
export class OpenCodeHost extends DurableObject<OpenCodeEnv> {
  #host:
    | { readonly fetch: (request: Request) => Promise<Response>; readonly scope: Scope.Closeable }
    | undefined;

  /**
   * Boots OpenCode for the execution, behind the `password` if there is one; answers why the run
   * needs a container instead, if it does.
   */
  async start(encoded: string, password?: string): Promise<string | null> {
    const request = decodeRequest(encoded);
    const toolToken = Redacted.value(request.toolToken);
    const fetchServer = ((input: RequestInfo | URL, init?: RequestInit) =>
      request.isServerUrlReachable
        ? fetchServerDirectly(new Request(input, init), request.serverUrl, toolToken)
        : relayToServer(new Request(input, init), (relayed) =>
            this.env.EXECUTION.getByName(request.rootId).relay(relayed),
          )) as typeof fetch;
    // OpenCode loads with the first run: compiling it at the Worker's startup costs more CPU than
    // Cloudflare allows a Worker to start with.
    const { startHost } = await import("./opencode-host.ts");
    const scope = Scope.makeUnsafe();
    return Effect.runPromise(
      startHost(this.ctx.storage, request, fetchServer, password).pipe(
        Scope.provide(scope),
        Effect.map(({ fetch }) => {
          this.#host = { fetch, scope };
          return null;
        }),
        Effect.onError((cause) => Scope.close(scope, Exit.failCause(cause))),
        Effect.catchTags({ ExecutionFailed: ({ reason }) => Effect.succeed(reason) }),
      ),
    );
  }

  override async fetch(request: Request): Promise<Response> {
    if (this.#host === undefined)
      return new Response("No run is starting here.\n", { status: 409 });
    return this.#host.fetch(request);
  }

  /** Closes OpenCode; its transcript leaves with it, as with a container. */
  async stop() {
    if (this.#host !== undefined) await Effect.runPromise(Scope.close(this.#host.scope, Exit.void));
    this.#host = undefined;
    await this.ctx.storage.deleteAll();
  }
}

export default {
  fetch: () => new Response("Not found\n", { status: 404 }),
} satisfies ExportedHandler;
