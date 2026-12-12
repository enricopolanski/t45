// @effect-diagnostics globalConsole:off globalDate:off globalDateInEffect:off globalFetch:off cryptoRandomUUID:off cryptoRandomUUIDInEffect:off
import { Files } from "@cloudflare/sandbox";
import {
  ExecutionFailed,
  type ExecutionRequest,
  ExecutionUpdate,
} from "@t45/contracts/resources/Runner";
import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { FetchHttpClient } from "effect/http";

import {
  type AgentSetup,
  agentSetupFiles,
  OPENCODE_COMMAND,
  OPENCODE_PORT,
  secretPlaceholder,
  TOOL_TOKEN_ENV,
  TOOL_TOKEN_PLACEHOLDER,
} from "../src/AgentSetup.ts";
import {
  attempt,
  connectOverHttp,
  makeExecutions,
  type Sandbox,
  SandboxError,
  Sandboxes,
} from "../src/ExecutionOrchestrator.ts";
import { log, startContainer, stopContainer, toIsoTime, writeFiles } from "./container.ts";
import type { OpenCodeHost } from "./opencode-worker.ts";
import { decodeRequest, encodeRequest, type Payload } from "./protocol.ts";
import {
  fetchServerDirectly,
  relayToServer,
  type ServerRequest,
  type ServerResponse,
} from "./relay.ts";

/** Where the agent's tools reach T45: the outbound handler sends this origin on to the server. */
const SERVER_ORIGIN = "http://t45.internal";
/** Cloudflare re-signs intercepted HTTPS with this authority. */
const CA_PATH = "/etc/cloudflare/certs/cloudflare-containers-ca.crt";
const PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
/** What leaves an agent's container, and which credentials go to which host. */
type OutboundPolicy = {
  readonly rootId: string;
  readonly isOpen: boolean;
  readonly provider: AgentSetup["provider"];
  /** The run's key for the provider, which only the provider's host receives. */
  readonly providerKey: string;
  /** The hosts the agent's capabilities reach besides the provider. */
  readonly hosts: ReadonlyArray<string>;
  /** Each capability secret with the hosts it goes to. */
  readonly secrets: ReadonlyArray<readonly [string, ReadonlyArray<string>]>;
  /** Where the agent's requests to T45 go directly, with the run's tool token; null relays them. */
  readonly server: { readonly url: string; readonly toolToken: string } | null;
};

/** The running execution's way back to the server, and the relayed requests awaiting its answer. */
type ServerConnection = {
  readonly emit: (event: ExecutionUpdate) => Effect.Effect<void>;
  readonly toolToken: string;
  readonly pending: Map<string, Deferred.Deferred<ServerResponse>>;
};

const emptyResponse = (status: number) => ({ status, headers: {}, body: new Uint8Array() });

/**
 * Every HTTP request and every intercepted HTTPS request an agent's container sends. Credentials
 * stay here: the container holds placeholders, swapped for the real values only on the way to the
 * hosts they belong to. Requests to T45 go to the server directly when it is reachable, else back
 * over the execution's stream.
 */
export class Outbound extends WorkerEntrypoint<Env, OutboundPolicy> {
  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const policy = this.ctx.props;
    if (url.origin === SERVER_ORIGIN)
      return policy.server === null
        ? this.#relay(request)
        : fetchServerDirectly(request, policy.server.url, policy.server.toolToken);
    const isProvider = url.hostname === policy.provider.host;
    if (!policy.isOpen && !isProvider && !policy.hosts.includes(url.hostname))
      return new Response(`This agent can't reach ${url.hostname}.\n`, { status: 403 });
    const swaps = [
      ...(isProvider
        ? [[secretPlaceholder(policy.provider.keyEnv), policy.providerKey] as const]
        : []),
      ...policy.secrets
        .filter(([, hosts]) => hosts.includes(url.hostname))
        .map(
          ([name]) =>
            [secretPlaceholder(name), Reflect.get(this.env, `CAPABILITY_SECRET_${name}`)] as const,
        ),
    ];
    if (swaps.length === 0) return fetch(request);
    // Fetched with the container's scheme: a credential must not cross the internet in the clear.
    if (url.protocol !== "https:")
      return new Response("Credentials are only sent over HTTPS.\n", { status: 403 });
    const headers = new Headers();
    for (const [name, value] of request.headers) {
      let swapped = value;
      for (const [placeholder, secret] of swaps)
        if (typeof secret === "string") swapped = swapped.replaceAll(placeholder, secret);
      headers.set(name, swapped);
    }
    return fetch(new Request(request, { headers }));
  }

  #relay(request: Request) {
    const execution = this.env.EXECUTION.getByName(this.ctx.props.rootId);
    return relayToServer(request, (relayed) => execution.relay(relayed));
  }
}

/** One line per update, and the failure that ends an execution as its last line. */
const ExecutionLine = Schema.fromJsonString(
  Schema.toCodecJson(Schema.Union([ExecutionUpdate, ExecutionFailed])),
);
const encodeLine = Schema.encodeSync(ExecutionLine);
export const decodeLine = Schema.decodeUnknownEffect(ExecutionLine);

/**
 * One chat's container and its OpenCode, by the chat's root session id. The container lives for
 * one execution: the runner keeps no disk, so a chat can't continue in a later execution.
 */
export class Execution extends DurableObject<Env> {
  readonly #container: Container;
  readonly #executions;
  #server: ServerConnection | undefined;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.#container = ctx.container!;
    this.#executions = Effect.runSync(
      Effect.provideService(makeExecutions, Sandboxes, {
        start: (request, agent, emit) => this.#start(request, agent, emit),
      }),
    );
  }

  #start(
    request: ExecutionRequest,
    agent: AgentSetup,
    emit: (event: ExecutionUpdate) => Effect.Effect<void>,
  ) {
    return Effect.gen({ self: this }, function* () {
      const sandboxId = this.ctx.id.toString();
      const server: ServerConnection = {
        emit,
        toolToken: Redacted.value(request.toolToken),
        pending: new Map(),
      };
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          this.#server = server;
        }),
        () =>
          Effect.sync(() => {
            if (this.#server === server) this.#server = undefined;
            for (const reply of server.pending.values())
              Deferred.doneUnsafe(reply, Effect.succeed(emptyResponse(503)));
          }),
      );
      if (request.agent.isContainerless) {
        const host = this.#host(request.rootId);
        const refusal = yield* Effect.acquireRelease(
          attempt("start", () => host.start(encodeRequest(request))),
          () => Effect.promise(() => host.stop()),
        );
        if (refusal !== null) return yield* new ExecutionFailed({ reason: refusal });
        log("sandbox.start", {
          sandboxId,
          kind: "opencode-host",
          startedAt: toIsoTime(Date.now()),
        });
        return {
          // Its tools are OpenCode plugin tools, not MCP servers to wait for.
          opencode: yield* connectOverHttp("http://opencode", Redacted.make("none"), {
            ...agent,
            mcpServers: {},
          }),
          write: () =>
            Effect.fail(
              new SandboxError({
                operation: "write",
                cause: "A run without a container has no files.",
              }),
            ),
          save: Effect.succeed(new Uint8Array()),
        } satisfies Sandbox;
      }
      // A chat that ran before has a disk, empty when it ran here: its conversation is gone.
      if (request.disk !== null)
        return yield* new ExecutionFailed({
          reason:
            "This chat can't continue on the Cloudflare runner, which starts every execution in a new sandbox.",
        });
      const container = this.#container;
      const isOpen = agent.permissions.network === "open";
      const startedAt = Date.now();
      yield* Effect.acquireRelease(
        attempt("start", async () => startContainer(container, isOpen)),
        () =>
          Effect.promise(() =>
            stopContainer(container, sandboxId, startedAt, { kind: "execution" }),
          ),
      );
      // Register destruction before configuring interception, which can fail after boot.
      yield* attempt("configure outbound", async () => {
        const policy: OutboundPolicy = {
          rootId: request.rootId,
          isOpen,
          provider: agent.provider,
          providerKey: Redacted.value(request.providerKey),
          hosts: agent.hosts,
          secrets: [...agent.secrets],
          server: request.isServerUrlReachable
            ? { url: request.serverUrl, toolToken: server.toolToken }
            : null,
        };
        const outbound = this.ctx.exports.Outbound({ props: policy });
        await container.interceptAllOutboundHttp(outbound);
        // An open network goes out directly except where a credential must be added.
        const intercepted = isOpen
          ? [agent.provider.host, ...new Set(policy.secrets.flatMap(([, hosts]) => hosts))]
          : ["*"];
        for (const host of intercepted) await container.interceptOutboundHttps(host, outbound);
        log("sandbox.start", { sandboxId, kind: "execution", startedAt: toIsoTime(startedAt) });
      });
      // Node reads the authority from NODE_EXTRA_CA_CERTS; other programs from the system store.
      yield* attempt("trust", async () => {
        const process = await container.exec(
          [
            "sh",
            "-c",
            `[ ! -f ${CA_PATH} ] || { cp ${CA_PATH} /usr/local/share/ca-certificates/cloudflare-containers-ca.crt && update-ca-certificates; }`,
          ],
          { user: "root", stdout: "ignore", stderr: "ignore" },
        );
        const exitCode = await process.exitCode;
        if (exitCode !== 0) throw new Error(`It exited with ${exitCode}.`);
      });
      const files = new Files(container);
      yield* attempt("setup", () => writeFiles(files, agentSetupFiles(agent)));
      const password = crypto.randomUUID();
      yield* attempt("serve", () =>
        container.exec(["sh", "-c", OPENCODE_COMMAND], {
          env: {
            PATH,
            HOME: "/home/agent",
            NO_UPDATE_NOTIFIER: "1",
            NODE_EXTRA_CA_CERTS: CA_PATH,
            OPENCODE_PASSWORD: password,
            [agent.provider.keyEnv]: secretPlaceholder(agent.provider.keyEnv),
            [TOOL_TOKEN_ENV]: TOOL_TOKEN_PLACEHOLDER,
            ...Object.fromEntries(
              [...agent.secrets.keys()].map((name) => [name, secretPlaceholder(name)]),
            ),
            ...agent.environment,
          },
          stdout: "ignore",
          stderr: "ignore",
        }),
      );
      return {
        opencode: yield* connectOverHttp("http://opencode", Redacted.make(password), agent),
        write: (path: string, content: Uint8Array) =>
          attempt("write", () => writeFiles(files, [[`/work/${path}`, content]])),
        save: Effect.succeed(new Uint8Array()),
      } satisfies Sandbox;
    });
  }

  #host(rootId: string) {
    // Bound across Workers, so the binding's type doesn't know the class.
    return this.env.OPENCODE.getByName(rootId) as DurableObjectStub<OpenCodeHost>;
  }

  /** The execution's updates, one JSON line each; cancelling the stream stops the execution. */
  execute(encoded: string): ReadableStream<Uint8Array> {
    const request = decodeRequest(encoded);
    // The tools see T45 at SERVER_ORIGIN; the request keeps the server's own address for the
    // requests that go to it directly.
    const relocated = { ...request, context: { ...request.context, serverUrl: SERVER_ORIGIN } };
    const host = request.agent.isContainerless ? this.#host(request.rootId) : undefined;
    const encoder = new TextEncoder();
    const lines = this.#executions.execute(relocated).pipe(
      Stream.catch((failure) => Stream.make(failure)),
      Stream.map((update) => encoder.encode(`${encodeLine(update)}\n`)),
      Stream.provide(FetchHttpClient.layer),
      // The execution's OpenCode: an OpenCode host's when it has one, else its container's.
      Stream.provideService(FetchHttpClient.Fetch, ((
        input: RequestInfo | URL,
        init?: RequestInit,
      ) =>
        host
          ? host.fetch(new Request(input, init))
          : this.#container.getTcpPort(OPENCODE_PORT).fetch(input, init)) as typeof fetch),
    );
    return Stream.toReadableStream(lines);
  }

  async send(payload: Payload<"send">) {
    await Effect.runPromise(this.#executions.send(payload));
  }

  async cancel(payload: Payload<"cancel">) {
    await Effect.runPromise(this.#executions.cancel(payload));
  }

  /** The refusal's tag, or null when the answer went through. */
  answer(payload: Payload<"answer">) {
    return runForRefusal(this.#executions.answer(payload));
  }

  dismiss(payload: Payload<"dismiss">) {
    return runForRefusal(this.#executions.dismiss(payload));
  }

  /** Sends the agent's request to the server over the execution's stream and waits for its answer. */
  async relay(request: ServerRequest): Promise<ServerResponse> {
    const server = this.#server;
    if (server === undefined) return emptyResponse(503);
    const requestId = crypto.randomUUID();
    const headers = Object.fromEntries(
      Object.entries(request.headers).map(([name, value]) => [
        name,
        value.replaceAll(TOOL_TOKEN_PLACEHOLDER, server.toolToken),
      ]),
    );
    const reply = Deferred.makeUnsafe<ServerResponse>();
    server.pending.set(requestId, reply);
    try {
      return await Effect.runPromise(
        server.emit({ _tag: "serverRequest", requestId, ...request, headers }).pipe(
          Effect.andThen(Deferred.await(reply)),
          Effect.timeoutOrElse({
            duration: "10 minutes",
            orElse: () => Effect.succeed(emptyResponse(504)),
          }),
        ),
      );
    } finally {
      server.pending.delete(requestId);
    }
  }

  respond({ requestId, ...response }: Omit<Payload<"respond">, "rootId">) {
    const reply = this.#server?.pending.get(requestId);
    if (reply) Deferred.doneUnsafe(reply, Effect.succeed(response));
  }
}

const runForRefusal = <E extends { readonly _tag: string }>(effect: Effect.Effect<void, E>) =>
  Effect.runPromise(
    effect.pipe(
      Effect.match({
        onSuccess: () => null,
        onFailure: (error): E["_tag"] => error._tag,
      }),
    ),
  );
