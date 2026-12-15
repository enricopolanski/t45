// @effect-diagnostics globalConsole:off globalDate:off globalDateInEffect:off globalTimers:off globalFetch:off cryptoRandomUUID:off cryptoRandomUUIDInEffect:off
import { Files } from "@cloudflare/sandbox";
import { Session } from "@opencode/client/effect";
import {
  ExecutionFailed,
  ExecutionRequest,
  ExecutionUnknown,
  ExecutionUpdate,
  type RunnerRpcs,
  SandboxUnavailable,
} from "@t45/contracts/resources/Runner";
import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import * as Cause from "effect/Cause";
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
  type End,
  type ExecutionAddress,
  makeExecutions,
  type Sandbox,
  SandboxError,
  Sandboxes,
  type ServerRequest,
  type ServerResponse,
} from "../src/ExecutionOrchestrator.ts";
import { log, toIsoTime, writeFiles } from "./container.ts";
import type { OpenCodeHost } from "./opencode-worker.ts";
import { fetchServerDirectly, relayToServer } from "./relay.ts";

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
  /** Acts for the run on T45, whichever way its requests go. */
  readonly toolToken: string;
  /** Where the agent's requests to T45 go directly; null relays them over the execution's stream. */
  readonly serverUrl: string | null;
};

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
      return policy.serverUrl === null
        ? this.#relay(request)
        : fetchServerDirectly(request, policy.serverUrl, policy.toolToken);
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
    const { rootId, toolToken } = this.ctx.props;
    const execution = this.env.EXECUTION.getByName(rootId);
    return relayToServer(request, toolToken, (relayed) => execution.relay(rootId, relayed));
  }
}
const attempt = <A>(operation: string, run: () => Promise<A>) =>
  Effect.tryPromise({ try: run, catch: (cause) => new SandboxError({ operation, cause }) });

/** Crosses into the Durable Object as JSON, which a binding call carries whatever the request holds. */
export const ExecutionRequestJson = Schema.fromJsonString(Schema.toCodecJson(ExecutionRequest));
const decodeRequest = Schema.decodeSync(ExecutionRequestJson);
const encodeRequest = Schema.encodeSync(ExecutionRequestJson);
const Failure = Schema.Union([ExecutionFailed, SandboxUnavailable, ExecutionUnknown]);
type Failure = typeof Failure.Type;
const isFailure = Schema.is(Failure);
/** One line per update, and the failure that ends an execution as its last line. */
const ExecutionLine = Schema.fromJsonString(
  Schema.toCodecJson(Schema.Union([ExecutionUpdate, Failure])),
);
const encodeLine = Schema.encodeSync(ExecutionLine);
const decodeLine = Schema.decodeUnknownEffect(ExecutionLine);
/** The update on a line, or the failure that ends the execution. */
export const readLine = (line: string) =>
  decodeLine(line).pipe(
    Effect.orDie,
    Effect.flatMap((read) => (isFailure(read) ? Effect.fail(read) : Effect.succeed(read))),
  );

/** How long a container outlives its object's memory, as long as the runner lets an execution nobody follows run. */
const UNATTENDED_MS = 10 * 60 * 1000;
/** Characters per stored piece of an end, well within a stored value's limit. */
const END_PIECE = 256 * 1024;

/**
 * What storage keeps of the execution, for an object that lost its memory: which one it is (null
 * without an id, as from an older server), and while it runs, its OpenCode's password (null on an
 * OpenCode host); once ended, its end in pieces.
 */
type Stored = {
  readonly rootId: string;
  readonly executionId: string | null;
  readonly password?: string | null;
  readonly end?: number;
};

/**
 * One chat's container and its OpenCode, by the chat's root session id. The container lives for
 * one execution: the runner keeps no disk, so a chat can't continue in a later execution. The
 * execution outlives the streams that follow it, and storage keeps what an object evicted from
 * memory needs to follow it again.
 */
export class Execution extends DurableObject<Env> {
  readonly #container: Container;
  readonly #executions;
  /** How the execution reaches an OpenCode host, when it runs on one instead of its container. */
  #opencodeFetch: typeof globalThis.fetch | undefined;
  /** The execution's OpenCode: an OpenCode host's when it has one, else its container's. */
  readonly #fetch = ((input: RequestInfo | URL, init?: RequestInit) =>
    this.#opencodeFetch === undefined
      ? this.#container.getTcpPort(OPENCODE_PORT).fetch(input, init)
      : this.#opencodeFetch(input, init)) as typeof fetch;
  /** Settles once every release the server asked for has run. */
  #releasesUnderWay: Promise<void> = Promise.resolve();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.#container = ctx.container!;
    this.#executions = Effect.runSync(
      Effect.provideService(
        makeExecutions((address, end) => Effect.promise(() => this.#keep(address, end))),
        Sandboxes,
        {
          // The object takes the root's next execution while releases still stop earlier ones: its
          // sandbox starts once every release under way is done, so none of them can stop it.
          // Wrapping the release in blockConcurrencyWhile instead holds back the I/O that a start
          // or teardown under way awaits, so the release would hang until the object resets.
          start: (request, agent) =>
            Effect.andThen(
              Effect.promise(() => this.#releasesUnderWay),
              () => this.#start(request, agent),
            ),
        },
      ),
    );
  }

  /** Storage keeps the end until the server releases it, or forgets everything once the runner lets go. */
  async #keep(address: ExecutionAddress, end: End | null) {
    if (end === null) {
      await this.ctx.storage.deleteAll();
      await this.ctx.storage.deleteAlarm();
      return;
    }
    const lines = Exit.isSuccess(end)
      ? end.value.map((update) => encodeLine(update)).join("\n")
      : encodeLine(Cause.squash(end.cause) as Failure);
    const pieces: Record<string, string> = {};
    for (let at = 0; at * END_PIECE < lines.length; at++)
      pieces[`end:${at}`] = lines.slice(at * END_PIECE, (at + 1) * END_PIECE);
    await this.#store(address, { ...pieces, end: Object.keys(pieces).length });
  }

  /**
   * Keeps the execution as it stands, in place of everything storage held: the end of one this
   * object lost from memory would pass for this one's.
   */
  async #store(
    { rootId, executionId }: ExecutionAddress,
    state: Pick<Stored, "password"> | Pick<Stored, "end">,
  ) {
    await this.ctx.storage.deleteAll();
    await this.ctx.storage.put({
      rootId,
      executionId: executionId ?? null,
      ...state,
    } satisfies Stored);
    await this.ctx.storage.setAlarm(Date.now() + UNATTENDED_MS);
  }

  /** Stops the container and says so in the log. */
  async #destroy(startedAt: number) {
    let isDestroyed = true;
    try {
      await this.#container.destroy();
    } catch (error) {
      isDestroyed = false;
      log("sandbox.destroy_failed", { sandboxId: this.ctx.id.toString(), error: String(error) });
    }
    log("sandbox.stop", {
      sandboxId: this.ctx.id.toString(),
      kind: "execution",
      isDestroyed,
      instance: INSTANCE,
      startedAt: toIsoTime(startedAt),
      stoppedAt: toIsoTime(Date.now()),
    });
  }

  /** The OpenCode host's sandbox: OpenCode's API reached through its binding. */
  #hostSandbox(rootId: string) {
    // Bound across Workers, so the binding's type doesn't know the class.
    const host = this.env.OPENCODE.getByName(rootId) as DurableObjectStub<OpenCodeHost>;
    const setOpencode = (fetch: typeof globalThis.fetch | undefined) => {
      this.#opencodeFetch = fetch;
    };
    return {
      host,
      connect: Effect.gen(function* () {
        yield* Effect.acquireRelease(
          Effect.sync(() =>
            setOpencode(((input: RequestInfo | URL, init?: RequestInit) =>
              host.fetch(new Request(input, init))) as typeof fetch),
          ),
          () => Effect.sync(() => setOpencode(undefined)),
        );
        return {
          // Its tools are OpenCode plugin tools, not MCP servers to wait for.
          opencode: yield* connectOverHttp("http://opencode", Redacted.make("none"), {}),
          // Not the sandbox's failure: it would go the same way on every try.
          write: () =>
            Effect.fail(
              new ExecutionFailed({ reason: "An agent without a container can't take files." }),
            ),
          save: Effect.succeed(new Uint8Array()),
        } satisfies Sandbox;
      }),
    };
  }

  /** The container's sandbox: its OpenCode, reached with `password` once it and `mcpServers` are up. */
  #containerSandbox(password: string, mcpServers: AgentSetup["mcpServers"]) {
    const files = new Files(this.#container);
    return Effect.map(
      connectOverHttp("http://opencode", Redacted.make(password), mcpServers),
      (opencode): Sandbox => ({
        opencode,
        write: (path, content) =>
          attempt("write", () => writeFiles(files, [[`/work/${path}`, content]])),
        save: Effect.succeed(new Uint8Array()),
      }),
    );
  }

  #start(request: ExecutionRequest, agent: AgentSetup) {
    const container = this.#container;
    const ctx = this.ctx;
    const sandboxId = ctx.id.toString();
    const isOpen = agent.permissions.network === "open";
    const policy: OutboundPolicy = {
      rootId: request.rootId,
      isOpen,
      provider: agent.provider,
      providerKey: Redacted.value(request.providerKey),
      hosts: agent.hosts,
      secrets: [...agent.secrets],
      toolToken: Redacted.value(request.toolToken),
      serverUrl: request.isServerUrlReachable ? request.serverUrl : null,
    };
    const keepRunning = (password: string | null) =>
      Effect.promise(() => this.#store(request, { password }));
    // An agent set to run without a container gets its OpenCode from an OpenCode host, which serves
    // OpenCode's API as a container does; the run reaches it the same way.
    if (request.agent.isContainerless) {
      const { host, connect } = this.#hostSandbox(request.rootId);
      return Effect.gen(function* () {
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
        yield* keepRunning(null);
        return yield* connect;
      });
    }
    const destroy = (startedAt: number) => Effect.promise(() => this.#destroy(startedAt));
    const sandboxOn = (password: string) => this.#containerSandbox(password, agent.mcpServers);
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
          // A container still running here is a leftover, as an object reset or a failed destroy
          // leaves one: launch and every earlier release already stopped what the object held.
          if (container.running) await container.destroy();
          container.start({
            image: container.images["agent"]!,
            enableInternet: isOpen,
            instance: INSTANCE,
          });
          // It outlives the object's memory as long as the runner lets an execution run unfollowed.
          await container.setInactivityTimeout(UNATTENDED_MS);
          const outbound = ctx.exports.Outbound({ props: policy });
          await container.interceptAllOutboundHttp(outbound);
          // An open network goes out directly except where a credential must be added.
          const intercepted = isOpen
            ? [agent.provider.host, ...new Set(policy.secrets.flatMap(([, hosts]) => hosts))]
            : ["*"];
          for (const host of intercepted) await container.interceptOutboundHttps(host, outbound);
          log("sandbox.start", { sandboxId, kind: "execution", startedAt: toIsoTime(startedAt) });
        }),
        () => destroy(startedAt),
      );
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
      yield* attempt("setup", () => writeFiles(new Files(container), agentSetupFiles(agent)));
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
      yield* keepRunning(password);
      return yield* sandboxOn(password);
    });
  }

  /** The updates as JSON lines, the failure that ends them as the last line. */
  #lines(updates: Stream.Stream<ExecutionUpdate, Failure>) {
    const encoder = new TextEncoder();
    return Stream.toReadableStream(
      updates.pipe(
        Stream.map((update) => encodeLine(update)),
        Stream.catch((failure) => Stream.make(encodeLine(failure))),
        Stream.map((line) => encoder.encode(`${line}\n`)),
      ),
    );
  }

  /** Runs on the execution's OpenCode, through fetch. */
  #withOpencode<A, E, R>(effect: Effect.Effect<A, E, R>) {
    return effect.pipe(
      Effect.provide(FetchHttpClient.layer),
      Effect.provideService(FetchHttpClient.Fetch, this.#fetch),
    );
  }

  /** Starts the execution and follows it; cancelling the stream only stops following it. */
  execute(encoded: string): ReadableStream<Uint8Array> {
    const request = decodeRequest(encoded);
    // The tools see T45 at SERVER_ORIGIN; the request keeps the server's own address for the
    // requests that go to it directly.
    const relocated = { ...request, context: { ...request.context, serverUrl: SERVER_ORIGIN } };
    return this.#lines(
      this.#executions.handlers
        .execute(relocated)
        .pipe(
          Stream.provide(FetchHttpClient.layer),
          Stream.provideService(FetchHttpClient.Fetch, this.#fetch),
        ),
    );
  }

  /** Follows the execution: from memory, or from what storage kept if the object was evicted. */
  attach(address: Payload<"attach">): ReadableStream<Uint8Array> {
    return this.#lines(
      this.#executions.handlers.attach(address).pipe(
        Stream.catchTag("ExecutionUnknown", (unknown) =>
          // In memory, the root's next execution has replaced it.
          this.#executions.holds({ rootId: address.rootId })
            ? Stream.fail(unknown)
            : Stream.unwrap(Effect.promise(() => this.#recover(address))),
        ),
      ),
    );
  }

  /** What storage kept of an execution the object no longer holds in memory. */
  async #recover(address: Payload<"attach">): Promise<Stream.Stream<ExecutionUpdate, Failure>> {
    const stored = (await this.ctx.storage.get(["executionId", "password", "end"])) as Map<
      keyof Stored,
      unknown
    >;
    if (stored.get("executionId") !== address.executionId)
      return Stream.fail(new ExecutionUnknown());
    const pieces = stored.get("end");
    if (typeof pieces === "number") {
      const keys = Array.from({ length: pieces }, (_, at) => `end:${at}`);
      const read = await this.ctx.storage.get<string>(keys);
      const lines = keys
        .map((key) => read.get(key) ?? "")
        .join("")
        .split("\n");
      return Stream.fromIterable(lines).pipe(Stream.mapEffect(readLine));
    }
    const password = stored.get("password");
    // Its OpenCode went with the container.
    if (password !== null && !this.#container.running) {
      await this.ctx.storage.deleteAll();
      return Stream.fail(new ExecutionUnknown());
    }
    const startedAt = Date.now();
    const connect =
      password === null
        ? this.#hostSandbox(address.rootId).connect
        : Effect.andThen(
            Effect.addFinalizer(() => Effect.promise(() => this.#destroy(startedAt))),
            // Its MCP servers connected when it started.
            this.#containerSandbox(password as string, {}),
          );
    await Effect.runPromise(this.#withOpencode(this.#executions.resume(address, connect)));
    return this.#executions.handlers.attach(address);
  }

  /** The server needs nothing more from the execution: it stops, and storage forgets it. */
  async release(address: Payload<"release">) {
    const released = (async () => {
      if (this.#executions.holds({ rootId: address.rootId })) {
        if (!this.#executions.holds(address)) return;
      } else {
        // An object that lost its memory knows the execution by what storage kept. While storage
        // names none, a container that runs is one whose start the loss cut short: it goes too.
        const storedId = await this.ctx.storage.get("executionId");
        if (storedId !== undefined && storedId !== address.executionId) return;
      }
      await Effect.runPromise(this.#executions.handlers.release(address));
      // One evicted from memory may still have the container running.
      if (this.#container.running) await this.#container.destroy();
      await this.ctx.storage.deleteAll();
      await this.ctx.storage.deleteAlarm();
    })();
    // A later release can end first, as one whose execution still waited to start does. A failed
    // one lets the next execution start too, which replaces a container left running.
    this.#releasesUnderWay = this.#releasesUnderWay.then(() => released).catch(() => undefined);
    await released;
  }

  /**
   * An object evicted from memory lets go of an execution nobody followed again, and of an end the
   * server never released; one that holds its execution leaves that to the runner's own deadlines.
   */
  override async alarm() {
    const rootId = await this.ctx.storage.get<Session.ID>("rootId");
    if (rootId !== undefined && this.#executions.holds({ rootId })) {
      await this.ctx.storage.setAlarm(Date.now() + UNATTENDED_MS);
      return;
    }
    if (this.#container.running) await this.#container.destroy();
    await this.ctx.storage.deleteAll();
  }

  async send(payload: Payload<"send">) {
    await Effect.runPromise(this.#executions.handlers.send(payload));
  }

  /** The refusal's tag, or null when the answer went through. */
  async answer(payload: Payload<"answer">) {
    return refusalOf(await Effect.runPromiseExit(this.#executions.handlers.answer(payload)));
  }

  async dismiss(payload: Payload<"dismiss">) {
    return refusalOf(await Effect.runPromiseExit(this.#executions.handlers.dismiss(payload)));
  }

  /** Passes the agent's request for T45 to the server over the stream following the execution. */
  async relay(rootId: string, request: ServerRequest): Promise<ServerResponse> {
    return Effect.runPromise(this.#executions.relay(rootId, request));
  }

  async respond(payload: Payload<"respond">) {
    await Effect.runPromise(this.#executions.handlers.respond(payload));
  }
}

const refusalOf = (exit: Exit.Exit<void, { readonly _tag: string }>) => {
  if (Exit.isSuccess(exit)) return null;
  const failure = Cause.findErrorOption(exit.cause);
  if (failure._tag === "None") throw Cause.squash(exit.cause);
  return failure.value._tag;
};
