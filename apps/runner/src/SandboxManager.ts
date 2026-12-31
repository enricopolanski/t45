import { ATTACHMENT_MAX_FILE_BYTES } from "@t45/contracts/models/Attachment";
import { CAPABILITIES_DIR } from "@t45/contracts/models/Capability";
import { generateId } from "@t45/contracts/models/primitives";
import { ExecutionFailed, type ExecutionRequest } from "@t45/contracts/resources/Runner";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as Base64Url from "effect/encoding/Base64Url";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import {
  MicrosandboxError,
  type NetworkBuilder,
  NetworkPolicy,
  Sandbox as Microvm,
} from "microsandbox";
import {
  type AgentSetup,
  agentSetupFiles,
  secretPlaceholder,
  TOOL_TOKEN_ENV,
  TOOL_TOKEN_PLACEHOLDER,
} from "./AgentSetup.ts";
import { Browsers } from "./browser/Browsers.ts";
import { connectOverHttp, SandboxError, Sandboxes } from "./ExecutionOrchestrator.ts";
import { freePort } from "./freePort.ts";
import * as OpenCodeWorkerd from "./OpenCodeWorkerd.ts";
import { type Script, ScriptSandbox } from "./Scripts.ts";

type Agent = AgentSetup;

/** Built by `image/build-local.sh`. */
const IMAGE = "t45-agent:dev";

const GUEST_PORT = 4096;

const LIMITS = { cpus: 2, memoryMib: 2048, diskMib: 4096 };

/** The VM's writable layer, an ext4 file on the host, and the archive it travels in. */
const DISK = "disk.raw";
const ARCHIVE = "disk.tgz";

/** Agent setup is written again at every start. */
const STALE = ["/work/.opencode/skills", CAPABILITIES_DIR];

/** The SDK types its network setter loosely; this is what it hands the callback. */
type NetworkSettings = InstanceType<typeof NetworkBuilder>;

const sdk = <A>(operation: string, run: () => Promise<A>) =>
  Effect.tryPromise({ try: run, catch: (cause) => new SandboxError({ operation, cause }) });

/**
 * Outbound denied but for the provider on 443, or the public internet with DNS through the host,
 * plus the T45 server and the hosts the agent's capabilities name. TLS interception is on and each
 * credential is a secret bound to its hosts, so the VM holds only placeholders. OpenCode's port
 * binds to the host's loopback, so only the host reaches it.
 */
const sandboxNetwork =
  (
    providerKey: Redacted.Redacted,
    agent: Agent,
    hostPort: number,
    serverUrl: string,
    toolToken: Redacted.Redacted,
    secretValues: ReadonlyMap<string, Redacted.Redacted>,
  ) =>
  (settings: NetworkSettings) => {
    let policy = NetworkPolicy.builder().defaultEgress("deny").defaultIngress("allow");
    if (agent.permissions.network === "provider") {
      policy = policy.egress((rule) => rule.tcp().port(443).allowDomain(agent.provider.host));
    } else {
      policy = policy.egress((rule) => rule.udp().tcp().port(53).allowHost());
      policy = policy.egress((rule) => rule.allowPublic());
    }
    for (const host of agent.hosts) {
      policy = policy.egress((rule) => rule.tcp().port(443).allowDomain(host));
    }
    const endpoint = new URL(serverUrl);
    policy = policy.egress((rule) => {
      const target = rule
        .tcp()
        .port(Number(endpoint.port || (endpoint.protocol === "https:" ? 443 : 80)));
      return endpoint.hostname === "host.microsandbox.internal"
        ? target.allowHost()
        : target.allowDomain(endpoint.hostname);
    });
    let configured = settings
      .policyFromBuilder(policy)
      .secret((secret) =>
        secret
          .env(agent.provider.keyEnv)
          .value(Redacted.value(providerKey))
          .allow(agent.provider.host)
          .substituteInHeaderFields(["authorization", "x-api-key"]),
      )
      // Over plain HTTP no TLS identity vouches for the server, so its host alone decides.
      // Placeholders the agent reads (in a config file, its environment) end up in the
      // conversation, so the provider receives them unchanged instead of blocking the chat.
      .secret((secret) =>
        secret
          .env(TOOL_TOKEN_ENV)
          .value(Redacted.value(toolToken))
          .placeholder(TOOL_TOKEN_PLACEHOLDER)
          .allow(endpoint.hostname)
          .allowPlaceholderFor(agent.provider.host)
          .requireTlsIdentity(endpoint.protocol === "https:")
          .substituteInHeaderFields(["authorization"]),
      );
    for (const [name, hosts] of agent.secrets) {
      configured = configured.secret((secret) =>
        hosts.reduce(
          (entry, host) => entry.allow(host),
          secret
            .env(name)
            .value(Redacted.value(secretValues.get(name)!))
            .placeholder(secretPlaceholder(name))
            .allowPlaceholderFor(agent.provider.host)
            .substituteInHeaders(true),
        ),
      );
    }
    return configured.portBind("127.0.0.1", hostPort, GUEST_PORT).tls((tls) => tls);
  };

/** As root, making its folders. */
const write = (vm: Microvm, target: string, content: string | Uint8Array) => {
  const fs = vm.fs();
  return sdk("mkdir", () => fs.mkdir(target.slice(0, target.lastIndexOf("/")))).pipe(
    Effect.andThen(sdk("write", () => fs.write(target, content))),
  );
};

/** What a VM can't do although it's alive: run a script for longer, or write a file. */
const REFUSALS = new Set<unknown>(["execTimeout", "sandboxFsOps"]);
/** Anything else that fails in a VM that was created means that it died. */
const isVmGone = ({ operation, cause }: SandboxError) =>
  operation !== "create" && !(cause instanceof MicrosandboxError && REFUSALS.has(cause.code));

/** A script in a new VM without network, removed once it has run. */
const runScript = Effect.fn("SandboxManager.runScript")(
  function* ({ files, command: [program, ...args], outputPath }: Script) {
    const vm = yield* Effect.acquireRelease(
      sdk("create", () =>
        Microvm.builder(`calculation-${generateId()}`)
          .image(IMAGE)
          .pullPolicy("if-missing")
          .user("agent")
          .security("restricted")
          .cpus(1)
          .memory(512)
          .ephemeral(true)
          .network((settings) =>
            settings.policyFromBuilder(
              NetworkPolicy.builder().defaultEgress("deny").defaultIngress("deny"),
            ),
          )
          .create(),
      ),
      (vm) => sdk("remove", () => vm.destroy()).pipe(Effect.catch(Effect.logWarning)),
    );
    for (const [path, content] of files) yield* write(vm, path, content);
    const ran = yield* sdk("run script", () =>
      vm.execWith(program, (exec) => exec.args(args).cwd("/work").timeout(30_000)),
    );
    if (!ran.success)
      return yield* new ExecutionFailed({
        reason: `The calculation exited with code ${ran.code}.`,
      });
    if (outputPath === null) return { stdout: ran.stdout(), output: null };
    const fs = vm.fs();
    const output = yield* Effect.promise(async () => {
      const info = await fs.stat(outputPath);
      if (info.kind !== "file" || info.size === 0 || info.size > ATTACHMENT_MAX_FILE_BYTES)
        return null;
      // Hold at most the stated size even if the guest changes the file after stat.
      const bytes = new Uint8Array(info.size);
      let length = 0;
      await using stream = await fs.readStream(outputPath);
      for await (const chunk of stream) {
        bytes.set(chunk, length);
        length += chunk.byteLength;
      }
      return length === bytes.length ? bytes : null;
    }).pipe(Effect.catchDefect(() => Effect.succeed(null)));
    return { stdout: ran.stdout(), output };
  },
  Effect.scoped,
  Effect.mapError((error) =>
    error._tag === "ExecutionFailed"
      ? error
      : new ExecutionFailed({
          reason: error.message,
          ...(isVmGone(error) && { isSandboxGone: true }),
        }),
  ),
);

const writeAgentSetup = Effect.fn("SandboxManager.writeAgentSetup")(function* (
  vm: Microvm,
  agent: Agent,
) {
  const cleared = yield* sdk("setup", () =>
    vm.execWith("rm", (exec) => exec.args(["-rf", ...STALE]).user("root")),
  );
  if (!cleared.success) {
    return yield* new SandboxError({ operation: "setup", cause: cleared.stderr() });
  }
  for (const [path, content] of agentSetupFiles(agent)) yield* write(vm, path, content);
});

/**
 * A VM on the execution's disk, removed when its scope closes, with `opencode serve` launched in it
 * for the agent, and the execution's connection to it once it has booted.
 */
const start = Effect.fn("SandboxManager.start")(function* (
  { rootId, disk: saved, serverUrl, toolToken, providerKey }: ExecutionRequest,
  agent: Agent,
) {
  const runnerPort = yield* Config.Port("T45_RUNNER_PORT");
  const secretValues = new Map<string, Redacted.Redacted>();
  for (const name of agent.secrets.keys()) {
    secretValues.set(
      name,
      yield* Config.schema(Schema.Redacted(Schema.NonEmptyString), `CAPABILITY_SECRET_${name}`),
    );
  }
  const random = yield* SecureRandom.SecureRandom;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

  const onHost = (command: string, args: ReadonlyArray<string>) =>
    spawner.exitCode(ChildProcess.make(command, args, { stderr: "inherit" })).pipe(
      Effect.filterOrFail(
        (code) => code === 0,
        (code) => new SandboxError({ operation: command, cause: `It exited with ${code}.` }),
      ),
    );

  /** A sparse file the VM's scope removes after the VM: the saved disk, or a new one. */
  const prepareDisk = (saved: Uint8Array | null) =>
    Effect.gen(function* () {
      // Not /tmp, which is often memory.
      const directory = yield* fileSystem.makeTempDirectoryScoped({ directory: "/var/tmp" });
      const file = path.join(directory, DISK);
      const archive = path.join(directory, ARCHIVE);
      if (saved === null) {
        const lazy = ["-E", "lazy_itable_init=1,lazy_journal_init=1"];
        yield* onHost("mkfs.ext4", ["-q", "-m", "0", ...lazy, file, `${LIMITS.diskMib + 512}M`]);
      } else {
        yield* fileSystem.writeFile(archive, saved);
        yield* onHost("tar", ["-xzf", archive, "-C", directory]);
      }
      const save = onHost("tar", ["-cSzf", archive, "-C", directory, DISK]).pipe(
        Effect.andThen(fileSystem.readFile(archive)),
        Effect.mapError((cause) => new SandboxError({ operation: "save", cause })),
      );
      return { file, save };
    }).pipe(Effect.mapError((cause) => new SandboxError({ operation: "disk", cause })));

  const hostPort = yield* freePort;
  const disk = yield* prepareDisk(saved);
  const { vm, remove } = yield* Effect.acquireRelease(
    Effect.gen(function* () {
      const vm = yield* sdk("create", () =>
        // The port keeps one runner's VMs apart from another's on the same machine.
        Microvm.builder(`vm-${runnerPort}-${rootId}`)
          .image(IMAGE)
          .pullPolicy("if-missing")
          .user("agent")
          .security("restricted")
          .cpus(LIMITS.cpus)
          .memory(LIMITS.memoryMib)
          .rootDisk((root) => root.disk(disk.file).format("raw").fstype("ext4"))
          // Removed by microsandbox once it stops, including when this runner dies.
          .ephemeral(true)
          .replace()
          .network(sandboxNetwork(providerKey, agent, hostPort, serverUrl, toolToken, secretValues))
          .create(),
      );
      return { vm, remove: yield* Effect.cached(sdk("remove", () => vm.destroy())) };
    }),
    ({ remove }) =>
      remove.pipe(
        Effect.catch((error) => Effect.logWarning("Removing a VM failed", { rootId, error })),
      ),
  );
  yield* writeAgentSetup(vm, agent);
  const password = Redacted.make(Base64Url.encode(yield* random.randomBytes(24)));
  yield* sdk("serve", () =>
    vm.execDetachedWith("sh", (exec) =>
      exec
        .args([
          "-c",
          `cd /work && exec opencode serve --hostname 0.0.0.0 --port ${GUEST_PORT} >/tmp/opencode-serve.log 2>&1`,
        ])
        .env("OPENCODE_PASSWORD", Redacted.value(password))
        .envs(agent.environment),
    ),
  );
  return {
    opencode: yield* connectOverHttp(`http://127.0.0.1:${hostPort}`, password, agent),
    write: (path: string, content: Uint8Array) => write(vm, `/work/${path}`, content),
    // Only a removed VM has flushed its disk.
    save: remove.pipe(Effect.andThen(disk.save)),
  };
});

/**
 * Executions and scripts in microsandbox VMs on this machine, but for the executions of agents that
 * run without a container. An agent that works in a browser does so on that browser's VM.
 */
export const layer = Layer.mergeAll(
  Layer.effect(
    Sandboxes,
    Effect.gen(function* () {
      const context =
        yield* Effect.context<Exclude<Effect.Services<ReturnType<typeof start>>, Scope.Scope>>();
      const openCodeWorkerd = yield* OpenCodeWorkerd.make;
      const browsers = yield* Browsers;
      // Not the layer's own scope: each VM and its disk go when their execution ends.
      const services = Context.omit(Scope.Scope)(context);
      return {
        start: (request: ExecutionRequest, agent: Agent) => {
          const { browserId } = request;
          if (browserId !== undefined) return browsers.hostAgent(browserId, request);
          return request.agent.isContainerless
            ? openCodeWorkerd.start(request, agent)
            : start(request, agent).pipe(Effect.provideContext(services));
        },
      };
    }),
  ),
  Layer.succeed(ScriptSandbox, { run: runScript }),
);
