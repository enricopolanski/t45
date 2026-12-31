// @effect-diagnostics globalConsole:off globalDate:off globalDateInEffect:off globalTimers:off globalFetch:off cryptoRandomUUID:off cryptoRandomUUIDInEffect:off
import { Files } from "@cloudflare/sandbox";
import {
  ExecutionFailed,
  type ExecutionRequest,
  ExecutionRequestJson,
  ExecutionUpdate,
  type RunnerRpcs,
} from "@t45/contracts/resources/Runner";
import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { FetchHttpClient } from "effect/http";
import type * as Rpc from "effect/rpc/Rpc";
import type * as RpcGroup from "effect/rpc/RpcGroup";

import {
  type AgentSetup,
  agentSetupFiles,
  secretPlaceholder,
  TOOL_TOKEN_ENV,
  TOOL_TOKEN_PLACEHOLDER,
} from "../src/AgentSetup.ts";
import {
  connectOverHttp,
  makeExecutions,
  type Sandbox,
  SandboxError,
  Sandboxes,
} from "../src/ExecutionOrchestrator.ts";
import { log, toIsoTime, writeFiles } from "./container.ts";
import type { OpenCodeHost } from "./opencode-worker.ts";
import {
  fetchServerDirectly,
  relayToServer,
  type ServerRequest,
  type ServerResponse,
} from "./relay.ts";

type RunnerRpc = RpcGroup.Rpcs<typeof RunnerRpcs>;
type Payload<Tag extends RunnerRpc["_tag"]> = Rpc.Payload<Rpc.ExtractTag<RunnerRpc, Tag>>;

const OPENCODE_PORT = 4096;
/** Where the agent's tools reach T45: the outbound handler sends this origin on to the server. */
const SERVER_ORIGIN = "http://t45.internal";
/** Cloudflare re-signs intercepted HTTPS with this authority. */
const CA_PATH = "/etc/cloudflare/certs/cloudflare-containers-ca.crt";
const PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
/** The largest container Cloudflare allows by default, so an agent never waits on CPU or memory. */
const INSTANCE = { vcpu: 4, memoryMib: 12_288, diskMb: 20_000 };
export const NO_BROWSER = "This runner has no browsers yet.";
/** How long a relayed request waits for the server's answer. */
const RELAY_TIMEOUT_MS = 10 * 60 * 1000;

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
  readonly pending: Map<string, (response: ServerResponse) => void>;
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
const attempt = <A>(operation: string, run: () => Promise<A>) =>
  Effect.tryPromise({ try: run, catch: (cause) => new SandboxError({ operation, cause }) });

/** Crosses into the Durable Object as JSON, which a binding call can always carry. */
const decodeRequest = Schema.decodeSync(ExecutionRequestJson);
const encodeRequest = Schema.encodeSync(ExecutionRequestJson);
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
  /** How the execution reaches an OpenCode host, when it runs on one instead of its container. */
  #opencodeFetch: typeof globalThis.fetch | undefined;
  #abort: AbortController | undefined;
  /** Resolves once the last execution's sandbox is gone. */
  #freed: Promise<void> | undefined;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.#container = ctx.container!;
    this.#executions = Effect.runSync(
      Effect.provideService(makeExecutions, Sandboxes, {
        start: (request, agent, emit) =>
          Effect.andThen(
            Effect.acquireRelease(
              Effect.sync(() => {
                const { promise, resolve } = Promise.withResolvers<void>();
                this.#freed = promise;
                return resolve;
              }),
              (resolve) => Effect.sync(resolve),
            ),
            this.#start(request, agent, emit),
          ),
      }),
    );
  }

  #start(
    request: ExecutionRequest,
    agent: AgentSetup,
    emit: (event: ExecutionUpdate) => Effect.Effect<void>,
  ) {
    const container = this.#container;
    const ctx = this.ctx;
    const sandboxId = ctx.id.toString();
    if (request.browserId !== undefined)
      return Effect.fail(new ExecutionFailed({ reason: NO_BROWSER }));
    const isOpen = agent.permissions.network === "open";
    const policy: OutboundPolicy = {
      rootId: request.rootId,
      isOpen,
      provider: agent.provider,
      providerKey: Redacted.value(request.providerKey),
      hosts: agent.hosts,
      secrets: [...agent.secrets],
      server: request.isServerUrlReachable
        ? { url: request.serverUrl, toolToken: Redacted.value(request.toolToken) }
        : null,
    };
    const setServer = (server: ServerConnection | undefined) => {
      this.#server = server;
    };
    // An agent set to run without a container gets its OpenCode from an OpenCode host, which serves
    // OpenCode's API as a container does; the run reaches it the same way.
    if (request.agent.isContainerless) {
      // Bound across Workers, so the binding's type doesn't know the class.
      const host = this.env.OPENCODE.getByName(request.rootId) as DurableObjectStub<OpenCodeHost>;
      const setOpencode = (fetch: typeof globalThis.fetch | undefined) => {
        this.#opencodeFetch = fetch;
      };
      return Effect.gen(function* () {
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            setServer({ emit, toolToken: Redacted.value(request.toolToken), pending: new Map() });
            setOpencode(((input: RequestInfo | URL, init?: RequestInit) =>
              host.fetch(new Request(input, init))) as typeof fetch);
          }),
          () =>
            Effect.sync(() => {
              setServer(undefined);
              setOpencode(undefined);
            }),
        );
        const refusal = yield* Effect.acquireRelease(
          // Its files go with its messages instead.
          attempt("start", () => host.start(encodeRequest({ ...request, files: {} }))),
          () => Effect.promise(() => host.stop()),
        );
        if (refusal !== null) return yield* new ExecutionFailed({ reason: refusal });
        log("sandbox.start", {
          sandboxId,
          kind: "opencode-host",
          startedAt: toIsoTime(Date.now()),
        });
        const sandbox: Sandbox = {
          // Its tools are OpenCode plugin tools, not MCP servers to wait for.
          opencode: yield* connectOverHttp("http://opencode", Redacted.make("none"), {
            ...agent,
            mcpServers: {},
          }),
          write: null,
          save: Effect.succeed(new Uint8Array()),
        };
        return sandbox;
      });
    }
    return Effect.gen(function* () {
      // A chat that ran before has a disk, empty when it ran here: its conversation is gone.
      if (request.disk !== null)
        return yield* new ExecutionFailed({
          reason:
            "This chat can't continue on the Cloudflare runner, which starts every execution in a new sandbox.",
        });
      const startedAt = Date.now();
      yield* Effect.acquireRelease(
        attempt("start", async () => {
          container.start({
            image: container.images["agent"]!,
            enableInternet: isOpen,
            instance: INSTANCE,
          });
          const outbound = ctx.exports.Outbound({ props: policy });
          await container.interceptAllOutboundHttp(outbound);
          // An open network goes out directly except where a credential must be added.
          const intercepted = isOpen
            ? [agent.provider.host, ...new Set(policy.secrets.flatMap(([, hosts]) => hosts))]
            : ["*"];
          for (const host of intercepted) await container.interceptOutboundHttps(host, outbound);
          log("sandbox.start", { sandboxId, kind: "execution", startedAt: toIsoTime(startedAt) });
        }),
        () =>
          Effect.promise(async () => {
            setServer(undefined);
            let isDestroyed = true;
            try {
              await container.destroy();
            } catch (error) {
              isDestroyed = false;
              log("sandbox.destroy_failed", { sandboxId, error: String(error) });
            }
            log("sandbox.stop", {
              sandboxId,
              kind: "execution",
              isDestroyed,
              instance: INSTANCE,
              startedAt: toIsoTime(startedAt),
              stoppedAt: toIsoTime(Date.now()),
            });
          }),
      );
      setServer({ emit, toolToken: Redacted.value(request.toolToken), pending: new Map() });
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
        container.exec(
          [
            "sh",
            "-c",
            `cd /work && exec opencode serve --hostname 0.0.0.0 --port ${OPENCODE_PORT} >/tmp/opencode-serve.log 2>&1`,
          ],
          {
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
          },
        ),
      );
      const sandbox: Sandbox = {
        opencode: yield* connectOverHttp("http://opencode", Redacted.make(password), agent),
        write: (path: string, content: Uint8Array) =>
          attempt("write", () => writeFiles(files, [[`/work/${path}`, content]])),
        save: Effect.succeed(new Uint8Array()),
      };
      return sandbox;
    });
  }

  /** The execution's updates, one JSON line each; cancelling the stream stops the execution. */
  execute(encoded: string): ReadableStream<Uint8Array> {
    const request = decodeRequest(encoded);
    // The tools see T45 at SERVER_ORIGIN; the request keeps the server's own address for the
    // requests that go to it directly.
    const relocated = { ...request, context: { ...request.context, serverUrl: SERVER_ORIGIN } };
    const encoder = new TextEncoder();
    const abort = new AbortController();
    this.#abort = abort;
    const lines = this.#executions.execute(relocated).pipe(
      Stream.map((update) => encodeLine(update)),
      Stream.catch((failure) => Stream.make(encodeLine(failure))),
      Stream.map((line) => encoder.encode(`${line}\n`)),
      Stream.provide(FetchHttpClient.layer),
      // The execution's OpenCode: an OpenCode host's when it has one, else its container's.
      Stream.provideService(FetchHttpClient.Fetch, ((
        input: RequestInfo | URL,
        init?: RequestInit,
      ) =>
        this.#opencodeFetch === undefined
          ? this.#container.getTcpPort(OPENCODE_PORT).fetch(input, init)
          : this.#opencodeFetch(input, init)) as typeof fetch),
    );
    return Stream.toReadableStreamWith(lines, Context.empty(), { signal: abort.signal });
  }

  /** Stops the execution, if it still runs, and returns once its sandbox is gone. */
  async stop() {
    this.#abort?.abort();
    await this.#freed;
  }

  async send(payload: Payload<"send">) {
    await Effect.runPromise(this.#executions.send(payload));
  }

  async cancel(payload: Payload<"cancel">) {
    await Effect.runPromise(this.#executions.cancel(payload));
  }

  /** The refusal's tag, or null when the answer went through. */
  async answer(payload: Payload<"answer">) {
    return refusalOf(await Effect.runPromiseExit(this.#executions.answer(payload)));
  }

  async dismiss(payload: Payload<"dismiss">) {
    return refusalOf(await Effect.runPromiseExit(this.#executions.dismiss(payload)));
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
    let timer: ReturnType<typeof setTimeout> | undefined;
    const answered = new Promise<ServerResponse>((resolve) => {
      server.pending.set(requestId, resolve);
      timer = setTimeout(() => resolve(emptyResponse(504)), RELAY_TIMEOUT_MS);
    });
    await Effect.runPromise(server.emit({ _tag: "serverRequest", requestId, ...request, headers }));
    try {
      return await answered;
    } finally {
      clearTimeout(timer);
      server.pending.delete(requestId);
    }
  }

  respond({ requestId, ...response }: Omit<Payload<"respond">, "rootId">) {
    this.#server?.pending.get(requestId)?.(response);
  }
}

const refusalOf = (exit: Exit.Exit<void, { readonly _tag: string }>) => {
  if (Exit.isSuccess(exit)) return null;
  const failure = Cause.findErrorOption(exit.cause);
  if (failure._tag === "None") throw Cause.squash(exit.cause);
  return failure.value._tag;
};
