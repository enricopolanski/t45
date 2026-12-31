// @effect-diagnostics nodeBuiltinImport:off
/**
 * The browsers of statecharts: one for each run, in a VM of its own, which stays open on its page
 * between the run's steps. Steps send it commands of Playwright CLI, which runs in that VM too. An
 * agent that a step hands the page to works on the same VM, with the same Playwright CLI, but as
 * another user: it can't look into the browser, which knows the login's password.
 */
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import { BROWSERLESS } from "@t45/capabilities/browser";
import { Browser as BrowserCapability } from "@t45/charts/capabilities/Browser";
import {
  type BrowserCommand,
  type BrowserStep,
  DEFAULT_WAIT_SECONDS,
  fillIn,
  getWebsite,
  type KnownPage,
  opensWebsite,
  type Reading,
  readCommand,
} from "@t45/contracts/models/BrowserStep";
import { generateId } from "@t45/contracts/models/primitives";
import {
  type BrowserLogin,
  type BrowserWork,
  ExecutionFailed,
  type ExecutionRequest,
  type StuckPage,
} from "@t45/contracts/resources/Runner";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Fiber from "effect/Fiber";
import type * as HttpClient from "effect/http/HttpClient";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import { build } from "esbuild";
import { type NetworkBuilder, NetworkPolicy, Sandbox as Microvm } from "microsandbox";

import {
  agentSetupFiles,
  applyCapabilities,
  secretPlaceholder,
  TOOL_TOKEN_ENV,
  TOOL_TOKEN_PLACEHOLDER,
} from "../AgentSetup.ts";
import { connectOverHttp, type Sandbox, SandboxError } from "../ExecutionOrchestrator.ts";
import { freePort } from "../freePort.ts";
import { implementationOf } from "../programs/Capabilities.ts";
import type { InPage, Recognised } from "./page.ts";
import { makeRelay } from "./Relay.ts";
import { makeTurns } from "./Turns.ts";
import { TURNS_SOCKET } from "./turnsSocket.ts";

/** Same image as the agents', which has Chromium and Playwright CLI. */
const IMAGE = "t45-agent:dev";
/** Where Playwright CLI keeps its files, such as screenshots, for whoever works on the VM. */
const FOLDER = "/tmp/browser";
/** The agents' user, another than the browser's. */
const AGENT = "node";
const AGENT_HOME = `/home/${AGENT}`;
const OPENCODE_PORT = 4096;
const MINUTE = 60_000;
/** A run that needs its browser no longer closes it. This is for one that waits, such as for a person. */
const IDLE_TIME = "30 minutes";
/** How long Cloudflare's check may take in Browserless, and in how many browsers in all. */
const CHECK_MS = 20_000;
const MAX_BROWSERS = 3;
/** For what isn't always there, such as a cookie notice. */
const IF_THERE_MS = 2500;
/** What an agent gets to read of a page at once. */
const MAX_OUTPUT_LENGTH = 24_000;

/**
 * A VM checks its own IPv6 address for a second or two after it started. Chromium takes the end of
 * that for a change of network, and drops what it loads.
 */
const AWAIT_NETWORK = String.raw`while grep -qE ' [4-7c-f][0-9a-f] +eth0$' /proc/net/if_inet6; do sleep 0.05; done`;

const CHROME_PORT = 9222;
/**
 * Chrome as people have it, on a screen that nobody sees. Playwright CLI only connects to it:
 * opened by Playwright, it would tell websites that a program drives it.
 */
const OPEN_CHROME = `exec xvfb-run -s "-screen 0 1366x900x24" google-chrome-stable --user-data-dir=/home/agent/chrome --remote-debugging-port=${CHROME_PORT} --no-first-run --no-default-browser-check --no-sandbox --disable-dev-shm-usage --window-size=1366,900 about:blank >/tmp/chrome.log 2>&1`;
const AWAIT_CHROME = `until (: </dev/tcp/127.0.0.1/${CHROME_PORT}) 2>/dev/null; do sleep 0.05; done`;

/** What Playwright CLI is told to type for the password, and shows wherever a page shows that. */
const PASSWORD = "LOGIN_PASSWORD";

/** The agents' Playwright CLI, for the run's browser alone. The real one comes after it. */
const AGENT_CLI = `#!/bin/sh
case "$*" in *${PASSWORD}*) echo "You can't sign in: a step of the statechart does that." >&2; exit 1 ;; esac
case "$1" in open | attach | detach | close | close-all | kill-all | delete-data)
  echo "The browser is open, and stays so for the next step." >&2; exit 1 ;;
esac
exec /usr/local/bin/playwright-cli "$@"
`;
/** Leaves nothing of the agent before, and gives the next one Playwright CLI's way to the browser. */
const MAKE_ROOM = `
pkill -9 -u ${AGENT}
find /tmp -user ${AGENT} -delete
rm -rf ${FOLDER}/.playwright-cli
find /work /opt/t45 ${AGENT_HOME} -mindepth 1 -delete
chmod 777 /work /opt/t45
mkdir -p ${AGENT_HOME}/.cache ${AGENT_HOME}/bin
ln -s /home/agent/.cache/ms-playwright ${AGENT_HOME}/.cache/ms-playwright
cat >${AGENT_HOME}/bin/playwright-cli && chmod 755 ${AGENT_HOME}/bin/playwright-cli && chown -R ${AGENT} ${AGENT_HOME}
`;

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeTurn = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ id: Schema.String, address: Schema.String })),
);
const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

const fail = (reason: string) => new ExecutionFailed({ reason });
/** The VM can't do its work. What a page or a command says is no such failure. */
const sdk = <A>(run: () => Promise<A>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) =>
      new ExecutionFailed({
        reason: `The browser broke down: ${String(cause)}`,
        isSandboxGone: true,
      }),
  });

/** The SDK types its network setter loosely; this is what it hands the callback. */
type NetworkSettings = InstanceType<typeof NetworkBuilder>;

type Kind = NonNullable<BrowserStep["browser"]>;
type Browser = {
  readonly kind: Kind;
  readonly login: BrowserLogin | null;
  /** A command of Playwright CLI, as a shell would pass it on. */
  readonly run: (...args: readonly string[]) => Effect.Effect<string, ExecutionFailed>;
  readonly read: (path: string) => Effect.Effect<string, ExecutionFailed>;
  /** Runs something of Playwright CLI's own that opens pages only for itself. */
  readonly withoutTurns: <A>(
    work: Effect.Effect<A, ExecutionFailed>,
  ) => Effect.Effect<A, ExecutionFailed>;
  /** Has an agent work beside the browser, until the scope closes. */
  readonly hostAgent: (
    request: ExecutionRequest,
  ) => Effect.Effect<Sandbox, AgentError, HttpClient.HttpClient | Scope.Scope>;
  readonly close: Effect.Effect<void>;
};
type AgentError = ExecutionFailed | Effect.Error<ReturnType<typeof connectOverHttp>>;
type Holder = {
  /** One thing at a time in a browser. */
  readonly one: Semaphore.Semaphore;
  browser?: Browser;
  /** What its browsers kept of each login. */
  readonly sessions: Map<string, Redacted.Redacted>;
  idle?: Fiber.Fiber<void>;
};

/** What goes wrong in a command, as Playwright CLI says it, without how it got there. */
const readError = (printed: string) => {
  const output = NodeUtil.stripVTControlCharacters(printed);
  // A command that it can't read, after how to write one.
  const [, misread] = /^error: (.+)$/mu.exec(output) ?? [];
  // It tries until time is up, and says each time what is in the way.
  const obstacle = [
    ...output.matchAll(/- (<.+ intercepts pointer events|element is (?:not|out).+)$/gmu),
  ]
    .at(-1)?.[1]
    ?.replace(/(?: from (<.+) subtree)? intercepts pointer events/u, (_, around?: string) =>
      around === undefined ? " lies over it" : ` in ${around} lies over it`,
    );
  const [problem = ""] = output
    .replace(/^### Error\s+/u, "")
    .replace(/^(?:\w*Error: )?(?:\w+\.\w+: )?/u, "")
    .split(/\nCall log:|\n\n/u);
  const reason = misread?.startsWith("too many arguments")
    ? "it has too many parts. What has spaces in it needs quotes around it."
    : misread;
  return (reason ?? obstacle ?? problem).replace(/\s+/gu, " ").trim().slice(0, 300);
};

const call = <Name extends keyof InPage>(
  browser: Browser,
  name: Name,
  ...args: Parameters<InPage[Name]> extends [unknown, ...infer Rest] ? Rest : never
) =>
  browser
    .run(
      "--raw",
      "run-code",
      `async page => (await page.t45.${name}(${["page", ...args.map((arg) => encodeJson(arg))].join(", ")})) ?? null`,
    )
    .pipe(
      Effect.flatMap(decodeJson),
      Effect.catchTags({ SchemaError: () => fail("The page couldn't be read.") }),
      Effect.map((value) => value as Awaited<ReturnType<InPage[Name]>>),
    );

const isWebAddress = (address: string) =>
  /^https?:\/\/[^/]/u.test(address) && URL.canParse(address);
/** Fits a value into a locator or selector, where it stands in quotes. */
const escapeQuotes = (value: string) => value.replace(/[\\'"`]/gu, String.raw`\$&`);

const fillReading = (reading: Reading, data: unknown): Reading => {
  if (!("of" in reading)) return reading;
  const of = fillIn(reading.of, data, escapeQuotes);
  return reading.read === "list" && reading.each
    ? { ...reading, of, each: Record.map(reading.each, (one) => fillReading(one, data)) }
    : { ...reading, of };
};
/** A page that the step knows, with the data that its signs and readings name. */
const fillPage = ({ when, reads, ...page }: KnownPage, data: unknown): KnownPage => ({
  ...page,
  ...(when && {
    when: {
      ...when,
      ...(when.address !== undefined && { address: fillIn(when.address, data) }),
      ...(when.says !== undefined && { says: fillIn(when.says, data) }),
      ...(when.shows !== undefined && { shows: fillIn(when.shows, data, escapeQuotes) }),
      ...(when.butNot && { butNot: when.butNot.map((text) => fillIn(text, data)) }),
    },
  }),
  ...(reads && { reads: Record.map(reads, (reading) => fillReading(reading, data)) }),
});

/** Why the page isn't one of those that the step knows, by what it looked for. */
function tellMissing(
  { address, lacking }: Extract<Recognised, { readonly address: string }>,
  pages: readonly KnownPage[],
) {
  if (lacking !== null)
    return `The page for "${lacking.answer}" was there on ${address}, but without anything to read as "${lacking.field}".`;
  const signs = pages.flatMap(({ when: { address, says, shows } = {} }) => {
    const all = [
      ...(says === undefined ? [] : [`the text "${says}"`]),
      ...(shows === undefined ? [] : [`the element ${shows}`]),
      ...(address === undefined ? [] : [`an address with "${address}"`]),
    ];
    return all.length === 0 ? [] : [all.join(" and ")];
  });
  return `${address} didn't show in time: ${signs.join(", or ")}.`;
}

const make = Effect.gen(function* () {
  const token = yield* Config.schema(
    Schema.Redacted(Schema.NonEmptyString),
    `CAPABILITY_SECRET_${BROWSERLESS.secret}`,
  ).pipe(Config.option);
  const random = yield* SecureRandom.SecureRandom;
  const scope = yield* Effect.scope;
  const turns = yield* makeTurns;
  const holders = new Map<string, Holder>();
  const page = yield* Effect.cached(
    Effect.promise(() =>
      build({
        entryPoints: [NodePath.join(import.meta.dirname, "page.ts")],
        bundle: true,
        platform: "node",
        format: "cjs",
        write: false,
      }),
    ).pipe(Effect.map(({ outputFiles }) => outputFiles[0]!.text)),
  );

  const createVm = (kind: Kind, agentPort: number, relayPort: number) =>
    sdk(() => {
      const vm = Microvm.builder(`browser-${generateId()}`)
        .image(IMAGE)
        .pullPolicy("if-missing")
        .user("agent")
        .security("restricted")
        .ephemeral(true);
      // Only this machine reaches the agent's OpenCode, whose port is bound to its loopback.
      const policy = NetworkPolicy.builder()
        .defaultEgress("deny")
        .defaultIngress("allow")
        .egress((rule) => rule.tcp().port(relayPort).allowHost());
      if (kind === "own")
        return vm
          .cpus(2)
          .memory(3072)
          .network((settings: NetworkSettings) =>
            settings
              .policyFromBuilder(
                policy
                  .egress((rule) => rule.udp().tcp().port(53).allowHost())
                  .egress((rule) => rule.allowPublic()),
              )
              .portBind("127.0.0.1", agentPort, OPENCODE_PORT),
          )
          .create();
      // The browser is elsewhere: Playwright CLI and agents run here. The token is put in on the way out.
      return vm
        .cpus(2)
        .memory(2048)
        .network((settings: NetworkSettings) =>
          settings
            .policyFromBuilder(
              policy.egress((rule) => rule.tcp().port(443).allowDomain(BROWSERLESS.host)),
            )
            .portBind("127.0.0.1", agentPort, OPENCODE_PORT)
            .secret((secret) =>
              secret
                .env(BROWSERLESS.secret)
                .value(Redacted.value(Option.getOrThrow(token)))
                .placeholder(BROWSERLESS.secret)
                .allow(BROWSERLESS.host)
                .substituteInHeaders(true),
            )
            .tls((tls) => tls),
        )
        .create();
    });

  const open = Effect.fnUntraced(function* (
    browserId: string,
    kind: Kind,
    login: BrowserLogin | null,
    session: Redacted.Redacted | null,
  ) {
    if (kind === "browserless" && Option.isNone(token))
      return yield* fail("This T45 has no key for Browserless.");
    const browserScope = yield* Scope.fork(scope);
    const close = Scope.close(browserScope, Exit.void);
    return yield* Effect.gen(function* () {
      const agentPort = yield* freePort.pipe(Effect.mapError(({ message }) => fail(message)));
      const relay = yield* makeRelay;
      const vm = yield* Effect.acquireRelease(createVm(kind, agentPort, relay.port), (vm) =>
        sdk(() => vm.destroy()).pipe(Effect.catch(Effect.logWarning)),
      );
      const exec = (command: string, args: readonly string[]) =>
        sdk(() =>
          vm.execWith(command, (exec) =>
            exec
              .args([...args])
              .cwd(FOLDER)
              .timeout(30 * MINUTE),
          ),
        );
      const run: Browser["run"] = (...args) =>
        Effect.flatMap(exec("playwright-cli", args), (ran) =>
          ran.success ? Effect.succeed(ran.stdout()) : fail(readError(ran.stdout() + ran.stderr())),
        );
      const write = (name: string, content: string) =>
        sdk(() => vm.fs().write(`${FOLDER}/${name}`, content));

      yield* sdk(() => vm.execWith("mkdir", (exec) => exec.args([FOLDER])));
      yield* write("page.cjs", yield* page);
      yield* write(
        "config.json",
        encodeJson({
          browser: {
            initPage: [`${FOLDER}/page.cjs`],
            isolated: false,
            ...(kind === "own"
              ? { cdpEndpoint: `http://127.0.0.1:${CHROME_PORT}` }
              : {
                  contextOptions: { viewport: { width: 1366, height: 900 } },
                  cdpEndpoint: BROWSERLESS.endpoint,
                  cdpHeaders: { Authorization: `Bearer ${BROWSERLESS.secret}` },
                }),
          },
          // A page may have to wait for its turn. Once it's opened, page.ts gives it a minute.
          timeouts: { navigation: 30 * MINUTE },
          ...(login && { secrets: { [PASSWORD]: Redacted.value(login.password) } }),
        }),
      );
      if (kind === "own") {
        yield* sdk(() => vm.execDetachedWith("sh", (exec) => exec.args(["-c", OPEN_CHROME])));
        const isOpen = yield* exec("timeout", ["30", "bash", "-c", AWAIT_CHROME]);
        if (!isOpen.success) return yield* fail("Chrome didn't open.");
      }
      yield* Effect.all(
        [
          // Agents, who are another user, use what it makes, such as its socket.
          exec("sh", ["-c", "umask 0; exec playwright-cli open --config=config.json"]).pipe(
            Effect.filterOrFail(
              (ran) => ran.success,
              (ran) => fail(readError(ran.stdout() + ran.stderr())),
            ),
          ),
          exec("sh", ["-c", AWAIT_NETWORK]),
        ],
        { concurrency: 2 },
      );

      const asking = yield* sdk(() =>
        vm.execStreamWith("node", (exec) =>
          exec
            .args([
              "-e",
              `const s=require("node:net").connect("${TURNS_SOCKET}");process.stdin.pipe(s);s.pipe(process.stdout)`,
            ])
            .stdinPipe(),
        ),
      );
      const answer = yield* sdk(() => asking.takeStdin());
      let isFree = false;
      const waitForTurn = Effect.fnUntraced(function* (line: string) {
        const { id, address } = yield* decodeTurn(line);
        if (!isFree) yield* turns.wait(browserId, address);
        yield* sdk(() => answer!.write(`${id}\n`));
      });
      yield* Effect.gen(function* () {
        const decoder = new TextDecoder();
        let rest = "";
        while (true) {
          const event = yield* sdk(() => asking.recv());
          if (event === null) return;
          if (event.kind !== "stdout") continue;
          const lines = `${rest}${decoder.decode(event.data, { stream: true })}`.split("\n");
          rest = lines.pop()!;
          for (const line of lines)
            yield* waitForTurn(line).pipe(
              Effect.catchCause(Effect.logWarning),
              Effect.forkIn(browserScope),
            );
        }
      }).pipe(Effect.catch(Effect.logDebug), Effect.forkIn(browserScope));

      const withoutTurns: Browser["withoutTurns"] = (work) =>
        Effect.suspend(() => {
          isFree = true;
          return Effect.ensuring(
            work,
            Effect.sync(() => {
              isFree = false;
            }),
          );
        });
      if (session !== null) {
        yield* write("session.json", Redacted.value(session));
        yield* withoutTurns(run("state-load", "session.json"));
      }
      // Nobody who works here later may read them.
      yield* exec("rm", ["-f", "config.json", "session.json"]);

      const hostAgent: Browser["hostAgent"] = Effect.fnUntraced(function* (request) {
        const agent = applyCapabilities(request, relay.url);
        if (agent.secrets.size > 0)
          return yield* fail(
            `In a statechart's browser, an agent can't use capabilities with a key of their own (${[...agent.secrets.keys()].join(", ")}).`,
          );
        yield* relay.carry({ provider: agent.provider, request });
        const put = (path: string, content: string | Uint8Array) =>
          sdk(async () => {
            const files = vm.fs();
            await files.mkdir(path.slice(0, path.lastIndexOf("/")));
            await files.write(path, content);
          });
        yield* sdk(() =>
          vm.execWith("sh", (exec) =>
            exec.args(["-c", MAKE_ROOM]).user("root").stdinBytes(Buffer.from(AGENT_CLI)),
          ),
        );
        for (const [path, content] of agentSetupFiles(agent)) yield* put(path, content);
        const password = Redacted.make(Base64Url.encode(yield* random.randomBytes(24)));
        yield* Effect.acquireRelease(
          sdk(() =>
            vm.execDetachedWith("sh", (exec) =>
              exec
                .args([
                  "-c",
                  `PATH=${AGENT_HOME}/bin:$PATH exec opencode serve --hostname 0.0.0.0 --port ${OPENCODE_PORT} >/tmp/opencode-serve.log 2>&1`,
                ])
                .user(AGENT)
                .cwd("/work")
                .envs({
                  HOME: AGENT_HOME,
                  OPENCODE_PASSWORD: Redacted.value(password),
                  [agent.provider.keyEnv]: secretPlaceholder(agent.provider.keyEnv),
                  [TOOL_TOKEN_ENV]: TOOL_TOKEN_PLACEHOLDER,
                  ...agent.environment,
                }),
            ),
          ),
          () =>
            sdk(() =>
              vm.execWith("pkill", (exec) => exec.args(["-9", "-u", AGENT]).user("root")),
            ).pipe(Effect.catch(Effect.logDebug)),
        );
        return {
          opencode: yield* connectOverHttp(`http://127.0.0.1:${agentPort}`, password, agent),
          write: (path: string, content: Uint8Array) =>
            put(`/work/${path}`, content).pipe(
              Effect.mapError((cause) => new SandboxError({ operation: "write", cause })),
            ),
          // The next agent starts afresh, so nothing of this one's disk is kept.
          save: Effect.succeed(new Uint8Array()),
        };
      });
      return {
        kind,
        login,
        run,
        read: (path) => Effect.map(exec("cat", [path]), (ran) => ran.stdout()),
        withoutTurns,
        hostAgent,
        close,
      } satisfies Browser;
    }).pipe(
      Scope.provide(browserScope),
      Effect.onError(() => close),
    );
  });

  /** Closes the holder's browser, and keeps what it had of its login. */
  const leave = Effect.fnUntraced(function* (holder: Holder) {
    const { browser } = holder;
    if (browser === undefined) return;
    delete holder.browser;
    if (browser.login !== null)
      yield* browser.withoutTurns(browser.run("state-save", "session.json")).pipe(
        Effect.andThen(browser.read("session.json")),
        Effect.map((session) => holder.sessions.set(browser.login!.name, Redacted.make(session))),
        Effect.timeout("30 seconds"),
        Effect.catch(Effect.logWarning),
      );
    yield* browser.close;
  });

  const end = Effect.fnUntraced(function* (browserId: string) {
    const holder = holders.get(browserId);
    if (holder === undefined) return [];
    holders.delete(browserId);
    if (holder.idle) yield* Effect.forkIn(Fiber.interrupt(holder.idle), scope);
    yield* holder.one.withPermit(leave(holder));
    yield* turns.leave(browserId);
    return [...holder.sessions].map(([login, session]) => ({ login, session }));
  });

  /** Has the browser of this id for itself, until the scope closes. */
  const hold = Effect.fnUntraced(function* (browserId: string) {
    const holder: Holder = holders.get(browserId) ?? {
      one: yield* Semaphore.make(1),
      sessions: new Map(),
    };
    holders.set(browserId, holder);
    if (holder.idle) yield* Fiber.interrupt(holder.idle);
    yield* Effect.addFinalizer(() =>
      Effect.gen(function* () {
        holder.idle = yield* end(browserId).pipe(
          Effect.delay(IDLE_TIME),
          Effect.asVoid,
          Effect.forkIn(scope),
        );
      }),
    );
    yield* Effect.acquireRelease(holder.one.take(1), () => holder.one.release(1));
    return holder;
  });

  /** Works in the browser of this id, one thing at a time. */
  const work = <A>(
    browserId: string,
    use: (holder: Holder) => Effect.Effect<A, ExecutionFailed>,
  ): Effect.Effect<A, ExecutionFailed> =>
    hold(browserId).pipe(
      Effect.flatMap((holder) =>
        use(holder).pipe(
          Effect.tapError(({ isSandboxGone }) =>
            Effect.suspend(() => {
              const { browser } = holder;
              if (!isSandboxGone || browser === undefined) return Effect.void;
              delete holder.browser;
              return browser.close;
            }),
          ),
        ),
      ),
      Effect.scoped,
    );

  const perform = Effect.fnUntraced(function* (
    browser: Browser,
    { name, options, args }: Pick<BrowserCommand, "name" | "options" | "args">,
  ) {
    const [address] = args;
    const opens = (name === "goto" || name === "tab-new") && address !== undefined;
    if (opens && !isWebAddress(address)) return yield* fail(`"${address}" isn't a web address.`);
    if (browser.login !== null && args.some((arg) => arg.includes(PASSWORD))) {
      const { name: login, website } = browser.login;
      const at = yield* call(browser, "getAddress");
      if (![at, website].every(isWebAddress) || getWebsite(at) !== getWebsite(website))
        return yield* fail(
          `The password of "${login}" is only for ${website || "no website yet"}.`,
        );
    }
    // What stands after -- is never read as an option.
    const send = browser.run(name, ...options, "--", ...args);
    if (!opens) return yield* send;
    return yield* send.pipe(
      Effect.catchIf(
        // The website answered, with a refusal and without a page.
        ({ reason }) => reason.includes("ERR_HTTP_RESPONSE_CODE_FAILURE"),
        () => Effect.succeed(""),
      ),
      Effect.catchIf(
        ({ isSandboxGone }) => !isSandboxGone,
        ({ reason }) => fail(`${new URL(address).host} didn't open: ${reason}`),
      ),
    );
  });

  const doCommands = Effect.fnUntraced(function* (
    browser: Browser,
    { commands, waits = DEFAULT_WAIT_SECONDS }: BrowserStep,
    data: unknown,
  ) {
    for (const { run, ifThere } of commands) {
      // The drawing was checked, so it reads.
      const { name, options, args, targets } = readCommand(run, "step") as BrowserCommand;
      const filled = args.map((arg, index) => {
        if (index < targets) return fillIn(arg, data, escapeQuotes);
        const isWhole = /^\{\{[^}]+\}\}$/u.test(arg);
        return fillIn(arg, data, name === "goto" && !isWhole ? encodeURIComponent : undefined);
      });
      const [target] = filled;
      if (targets > 0) {
        const isThere = yield* call(
          browser,
          "waitFor",
          target!,
          ifThere ? IF_THERE_MS : waits * 1000,
        );
        if (!isThere && ifThere) continue;
        if (!isThere) return yield* fail(`There is nothing on the page to ${name}: ${target}`);
      }
      yield* perform(browser, { name, options, args: filled }).pipe(
        Effect.catchIf(
          ({ isSandboxGone }) => !isSandboxGone && targets > 0,
          ({ reason }) => fail(`"${[name, ...filled].join(" ")}" didn't work: ${reason}`),
        ),
      );
    }
  });

  /** Has the step work in a new browser, which goes on with the login's session unless it signs in anew. */
  const change = Effect.fnUntraced(function* (
    browserId: string,
    holder: Holder,
    { login: signsIn }: BrowserStep,
    { kind, login }: Pick<Browser, "kind" | "login">,
  ) {
    yield* leave(holder);
    const session =
      signsIn?.by === "password" || login === null
        ? null
        : (holder.sessions.get(login.name) ?? login.session);
    return (holder.browser = yield* open(browserId, kind, login, session));
  });

  /** The browser that the step works in: the one that is open, unless the step names another. */
  const settle = Effect.fnUntraced(function* (
    browserId: string,
    holder: Holder,
    step: BrowserStep,
    login: BrowserLogin | null,
  ) {
    const current = holder.browser;
    const next = {
      kind: step.browser ?? current?.kind ?? "own",
      login: step.login ? login : (current?.login ?? null),
    };
    if (step.login && login === null)
      return yield* fail(`There is no saved login called "${step.login.name}".`);
    if (current?.kind === next.kind && current.login?.name === next.login?.name) return current;
    if (!opensWebsite(step))
      return yield* fail(
        current === undefined
          ? "No page is open in the browser, and this step opens none."
          : "Only a step that opens a website can change the browser or the login.",
      );
    return yield* change(browserId, holder, step, next);
  });

  type KeepPage = (page: StuckPage) => Effect.Effect<void>;
  const capture = ({ browser }: Holder, keepPage: KeepPage) =>
    browser === undefined
      ? Effect.void
      : call(browser, "capture").pipe(
          Effect.flatMap(({ html, screenshot }) =>
            keepPage({
              _tag: "stuckPage",
              html,
              screenshot: screenshot === null ? null : Buffer.from(screenshot, "base64"),
            }),
          ),
          Effect.timeout("30 seconds"),
          // What the step comes to doesn't depend on it.
          Effect.catch(Effect.logWarning),
        );

  /** `keepPage` gets the page where the step gets no further: it fails there, or expected another. */
  const runStep = (
    { browserId, step, login }: BrowserWork,
    input: unknown,
    keepPage: KeepPage = () => Effect.void,
  ) =>
    work(
      browserId,
      Effect.fnUntraced(
        function* (holder) {
          if (step.pause !== undefined) yield* turns.setPause(browserId, step.pause);
          const data = {
            ...(input as object | null),
            ...(login && {
              login: {
                username: login.username,
                password: PASSWORD,
                customerNumber: login.customerNumber,
                email: login.email,
              },
            }),
          };
          const waitMs = (step.waits ?? DEFAULT_WAIT_SECONDS) * 1000;
          const pages = step.pages.map((page) => fillPage(page, data));
          let browser = yield* settle(browserId, holder, step, login);
          for (let count = 1; ; count++) {
            // Another browser elsewhere comes from another address, which the website may let through.
            const hasOthers =
              browser.kind === "browserless" && count < MAX_BROWSERS && opensWebsite(step);
            const checkMs = browser.kind === "browserless" ? CHECK_MS : 0;
            const found: Recognised | null = yield* doCommands(browser, step, data).pipe(
              Effect.andThen(call(browser, "recognise", { pages, waitMs, checkMs })),
              // This one's own way out is broken, and stays so for every website.
              Effect.catchIf(
                ({ reason }) => hasOthers && reason.includes("ERR_TUNNEL_CONNECTION_FAILED"),
                () => Effect.succeed(null),
              ),
            );
            const answerWith = (answer: string | undefined, orElse: string) =>
              answer === undefined
                ? fail(orElse)
                : Effect.as(capture(holder, keepPage), { answer, data: null });
            if (found !== null) {
              if ("page" in found)
                return { answer: step.pages[found.page]!.answer, data: found.data };
              if ("address" in found)
                return yield* answerWith(
                  step.pages.find(({ when }) => when === undefined)?.answer,
                  tellMissing(found, pages),
                );
              if (!hasOthers)
                return yield* answerWith(
                  step.pages.find(({ when }) => when?.isBlocked)?.answer,
                  "The website keeps the browser out.",
                );
            }
            browser = yield* change(browserId, holder, step, browser);
          }
        },
        (work, holder) =>
          Effect.tapError(work, ({ isSandboxGone }) =>
            isSandboxGone ? Effect.void : capture(holder, keepPage),
          ),
      ),
    );

  /** What Playwright CLI answers, with the page that it only names a file for. */
  const inline = Effect.fnUntraced(function* (browser: Browser, output: string) {
    const [link, file] = /-? ?\[Snapshot\]\((\.playwright-cli\/[\w.-]+)\)/u.exec(output) ?? [];
    const page = file === undefined ? "" : yield* browser.read(file);
    const whole = link === undefined ? output : output.replace(link, () => page);
    const told = whole
      .split("\n")
      .filter((line) => !line.includes("(.playwright-cli/") && !line.includes(" .playwright-cli/"))
      .join("\n");
    return told.length <= MAX_OUTPUT_LENGTH
      ? told
      : `${told.slice(0, MAX_OUTPUT_LENGTH)}\n(cut off here: search the rest with \`find\`, or take a \`snapshot\` of one element)`;
  });

  const runCommand = Effect.fnUntraced(function* (browserId: string, line: string) {
    const command = readCommand(line, "agent");
    if (typeof command === "string") return yield* fail(command);
    if (command.args.some((arg) => arg.includes(PASSWORD)))
      return yield* fail("You can't sign in: a step of the statechart does that.");
    return yield* work(
      browserId,
      Effect.fnUntraced(function* (holder) {
        if (holder.browser === undefined && command.name !== "goto")
          return yield* fail("No page is open yet. Open one with `goto <address>`.");
        const browser = (holder.browser ??= yield* open(browserId, "own", null, null));
        return yield* inline(browser, yield* perform(browser, command));
      }),
    );
  });

  /** Has an agent work on the machine of the browser, on the page that is open there. */
  const hostAgent = Effect.fnUntraced(function* (browserId: string, request: ExecutionRequest) {
    const holder = yield* hold(browserId);
    const browser = (holder.browser ??= yield* open(browserId, "own", null, null));
    return yield* browser.hostAgent(request);
  });

  /** The browser outlives the program: the run's next step goes on in it. */
  const implementation = implementationOf(BrowserCapability, ({ settings, update }) =>
    Effect.succeed({
      runStep: ({ data }) =>
        settings?._tag === "Browser"
          ? Effect.mapError(runStep(settings.work, data, update), ({ reason }) => reason)
          : Effect.fail("The run has no browser step."),
    }),
  );

  return { runStep, runCommand, hostAgent, close: end, implementation };
});

export class Browsers extends Context.Service<Browsers, Effect.Success<typeof make>>()(
  "@t45/runner/browser/Browsers",
) {
  static readonly layer = Layer.effect(Browsers, make);
}
