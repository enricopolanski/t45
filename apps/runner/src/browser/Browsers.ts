// @effect-diagnostics nodeBuiltinImport:off
/**
 * The browsers of statecharts: one for each run, in a VM of its own, which stays open on its page
 * between the run's steps. Steps and agents send it commands of Playwright CLI, which runs in that
 * VM too; what they are and answer goes through here, so neither gets the browser's address, the
 * login's password or a turn that isn't theirs.
 */
import * as NodePath from "node:path";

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
} from "@t45/contracts/resources/Runner";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import { build } from "esbuild";
import { type NetworkBuilder, NetworkPolicy, Sandbox as Microvm } from "microsandbox";

import { implementationOf } from "../programs/Capabilities.ts";
import type { InPage, Recognised } from "./page.ts";
import { makeTurns } from "./Turns.ts";
import { TURNS_SOCKET } from "./turnsSocket.ts";

/** Same image as the agents', which has Chromium and Playwright CLI. */
const IMAGE = "t45-agent:dev";
/** Where Playwright CLI keeps its files and the VM its own. */
const FOLDER = "/work";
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

/** What Playwright CLI is told to type for the password, and shows wherever a page shows that. */
const PASSWORD = "LOGIN_PASSWORD";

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
  /** How many pages have waited for their turn so far. */
  readonly countTurns: () => number;
  /** Runs something of Playwright CLI's own that opens pages only for itself. */
  readonly withoutTurns: <A>(
    work: Effect.Effect<A, ExecutionFailed>,
  ) => Effect.Effect<A, ExecutionFailed>;
  readonly close: Effect.Effect<void>;
};
type Holder = {
  /** One thing at a time in a browser. */
  readonly one: Semaphore.Semaphore;
  browser?: Browser;
  /** What its browsers kept of each login. */
  readonly sessions: Map<string, Redacted.Redacted>;
  idle?: Fiber.Fiber<void>;
};

/** What goes wrong in a command, as Playwright CLI says it, without how it got there. */
const readError = (output: string) =>
  output
    .replace(/^### Error\s+/u, "")
    .replace(/^(?:\w*Error: )?(?:\w+\.\w+: )?/u, "")
    .split("\n")[0]!
    .slice(0, 300);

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

export const makeBrowsers = Effect.gen(function* () {
  const token = yield* Config.schema(
    Schema.Redacted(Schema.NonEmptyString),
    `CAPABILITY_SECRET_${BROWSERLESS.secret}`,
  ).pipe(Config.option);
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

  const createVm = (kind: Kind) =>
    sdk(() => {
      const vm = Microvm.builder(`browser-${generateId()}`)
        .image(IMAGE)
        .pullPolicy("if-missing")
        .user("agent")
        .security("restricted")
        .ephemeral(true);
      const policy = NetworkPolicy.builder().defaultEgress("deny").defaultIngress("deny");
      if (kind === "own")
        return vm
          .cpus(2)
          .memory(1536)
          .network((settings: NetworkSettings) =>
            settings.policyFromBuilder(
              policy
                .egress((rule) => rule.udp().tcp().port(53).allowHost())
                .egress((rule) => rule.allowPublic()),
            ),
          )
          .create();
      // The browser is elsewhere, so only Playwright CLI runs here. The token is put in on the way out.
      return vm
        .cpus(1)
        .memory(512)
        .network((settings: NetworkSettings) =>
          settings
            .policyFromBuilder(
              policy.egress((rule) => rule.tcp().port(443).allowDomain(BROWSERLESS.host)),
            )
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
      const vm = yield* Effect.acquireRelease(createVm(kind), (vm) =>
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

      yield* write("page.cjs", yield* page);
      yield* write(
        "config.json",
        encodeJson({
          browser: {
            initPage: [`${FOLDER}/page.cjs`],
            contextOptions: { viewport: { width: 1366, height: 900 } },
            ...(kind === "own"
              ? {
                  launchOptions: {
                    executablePath: "/usr/bin/chromium",
                    chromiumSandbox: false,
                    headless: true,
                  },
                }
              : {
                  isolated: false,
                  cdpEndpoint: BROWSERLESS.endpoint,
                  cdpHeaders: { Authorization: `Bearer ${BROWSERLESS.secret}` },
                }),
          },
          // A page may have to wait for its turn. Once it's opened, page.ts gives it a minute.
          timeouts: { navigation: 30 * MINUTE },
          ...(login && { secrets: { [PASSWORD]: Redacted.value(login.password) } }),
        }),
      );
      yield* Effect.all(
        [run("open", `--config=${FOLDER}/config.json`), exec("sh", ["-c", AWAIT_NETWORK])],
        {
          concurrency: 2,
        },
      );

      const relay = yield* sdk(() =>
        vm.execStreamWith("node", (exec) =>
          exec
            .args([
              "-e",
              `const s=require("node:net").connect("${TURNS_SOCKET}");process.stdin.pipe(s);s.pipe(process.stdout)`,
            ])
            .stdinPipe(),
        ),
      );
      const answer = yield* sdk(() => relay.takeStdin());
      let turnCount = 0;
      let isFree = false;
      const waitForTurn = Effect.fnUntraced(function* (line: string) {
        const { id, address } = yield* decodeTurn(line);
        if (!isFree) {
          turnCount++;
          yield* turns.wait(browserId, address);
        }
        yield* sdk(() => answer!.write(`${id}\n`));
      });
      yield* Effect.gen(function* () {
        const decoder = new TextDecoder();
        let rest = "";
        while (true) {
          const event = yield* sdk(() => relay.recv());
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
      // Whoever sends commands later can't read files, but these needn't be there at all.
      yield* exec("rm", ["-f", "config.json", "session.json"]);
      return {
        kind,
        login,
        run,
        read: (path) => Effect.map(exec("cat", [path]), (ran) => ran.stdout()),
        countTurns: () => turnCount,
        withoutTurns,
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

  /** Works in the browser of this id, one thing at a time. */
  const work = <A>(
    browserId: string,
    use: (holder: Holder) => Effect.Effect<A, ExecutionFailed>,
  ): Effect.Effect<A, ExecutionFailed> =>
    Effect.gen(function* () {
      const holder: Holder = holders.get(browserId) ?? {
        one: yield* Semaphore.make(1),
        sessions: new Map(),
      };
      holders.set(browserId, holder);
      if (holder.idle) yield* Fiber.interrupt(holder.idle);
      return yield* holder.one.withPermit(use(holder)).pipe(
        Effect.tapError(({ isSandboxGone }) =>
          Effect.suspend(() => {
            const { browser } = holder;
            if (!isSandboxGone || browser === undefined) return Effect.void;
            delete holder.browser;
            return browser.close;
          }),
        ),
        Effect.ensuring(
          Effect.gen(function* () {
            holder.idle = yield* end(browserId).pipe(
              Effect.delay(IDLE_TIME),
              Effect.asVoid,
              Effect.forkIn(scope),
            );
          }),
        ),
      );
    });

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
          ({ reason }) => fail(`"${name} ${target}" didn't work: ${reason}`),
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

  const runStep = ({ browserId, step, login }: BrowserWork, input: unknown) =>
    work(
      browserId,
      Effect.fnUntraced(function* (holder) {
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
            answer === undefined ? fail(orElse) : Effect.succeed({ answer, data: null });
          if (found !== null) {
            if ("page" in found)
              return { answer: step.pages[found.page]!.answer, data: found.data };
            if ("address" in found)
              return yield* answerWith(
                step.pages.find(({ when }) => when === undefined)?.answer,
                `None of what the step knows was there in time on ${found.address}.`,
              );
            if (!hasOthers)
              return yield* answerWith(
                step.pages.find(({ when }) => when?.isBlocked)?.answer,
                "The website keeps the browser out.",
              );
          }
          browser = yield* change(browserId, holder, step, browser);
        }
      }),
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
        const before = browser.countTurns();
        const output = yield* perform(browser, command);
        if (command.name === "goto" || browser.countTurns() === before)
          return yield* inline(browser, output);
        // It answered while the page that it led to still waited for its turn.
        yield* call(browser, "arrive");
        return yield* inline(browser, yield* browser.run("snapshot"));
      }),
    );
  });

  /** The browser outlives the program: the run's next step goes on in it. */
  const implementation = implementationOf(BrowserCapability, ({ settings }) =>
    Effect.succeed({
      runStep: ({ data }) =>
        settings?._tag === "Browser"
          ? Effect.mapError(runStep(settings.work, data), ({ reason }) => reason)
          : Effect.fail("The run has no browser step."),
    }),
  );

  return { runStep, runCommand, close: end, implementation };
});
