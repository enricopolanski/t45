/**
 * Runs of statechart automations, each an actor that follows the drawing as it was when the run
 * started. The engine moves it on; here is who does the work of its steps, who may see it, and what
 * T45 keeps beside it: how it stands, the files that its data names, and the end that others wait for.
 */
import { Browser } from "@t45/charts/capabilities/Browser";
import { hashContent } from "@t45/charts/definition";
import { ASK } from "@t45/charts/user-program";
import type { CurrentActor } from "@t45/contracts/auth/Authorization";
import { canUse } from "@t45/contracts/models/Agent";
import { ChartAutomationId } from "@t45/contracts/models/ChartAutomation";
import type { BrowserStep, RecognisedPage } from "@t45/contracts/models/BrowserStep";
import {
  BrowserFailed,
  ChartRun,
  ChartRunId,
  isRunOver,
  Refused,
  type RunActor,
  type RunDrawing,
  getTryAgainTag,
} from "@t45/contracts/models/ChartRun";
import { PLAYWRIGHT_CLI_CAPABILITY_ID } from "@t45/contracts/resources/AgentTools";
import type { AttachmentUploadInput } from "@t45/contracts/resources/Attachments";
import type { ChartRunView } from "@t45/contracts/resources/ChartRuns";
import { NotFound } from "@t45/contracts/resources/errors";
import type { CapabilitySettings, ExecutionFailed } from "@t45/contracts/resources/Runner";
import { type Blueprint, getFields, getProgramsOf } from "@t45/dynamic-renderer/model/blueprint";
import { findFiles } from "@t45/dynamic-renderer/model/files";
import { findGaps, findProblems } from "@t45/dynamic-renderer/model/findProblems";
import {
  findStartMessage,
  findStatechartGaps,
  getContract,
} from "@t45/dynamic-renderer/model/programs";
import { getRunStatus, readRun } from "@t45/dynamic-renderer/model/readRun";
import { needsCode } from "@t45/dynamic-renderer/model/writeSource";
import { toWords } from "@t45/dynamic-renderer/words";
import type { Statechart } from "@t45/execution-engine/core";
import type { SavedChange } from "@t45/execution-engine/host";
import { decodeJson, rootOf } from "@t45/execution-engine/saved";
import { programOf } from "@t45/execution-engine/settle";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import type { RpcClientError } from "effect/rpc/RpcClientError";
import * as SqlClient from "effect/sql/SqlClient";

import { AttachmentRepository } from "../attachments/AttachmentRepository.ts";
import { makeActiveActor } from "../auth/Authentication.ts";
import type { AgentWork } from "../chats/AgentPrograms.ts";
import { ChatService } from "../chats/ChatService.ts";
import { CollectionRecordRepository } from "../collections/CollectionRecordRepository.ts";
import { ActorRepository } from "../engine/ActorRepository.ts";
import { DefinitionRepository, definitionVersionOf } from "../engine/DefinitionRepository.ts";
import { Engine, type HostedDrawings } from "../engine/Engine.ts";
import { RunnerService } from "../runner/RunnerService.ts";
import { makeAccess } from "../workflows/ProjectAssistant.ts";
import { TicketRepository } from "../workflows/TicketRepository.ts";
import { ChartAutomationRepository } from "./ChartAutomationRepository.ts";
import {
  ChartDefinition,
  compileDefinition,
  getRunDrawing,
  type ProgramDefinition,
} from "./ChartDefinition.ts";
import { ChartRunRepository } from "./ChartRunRepository.ts";
import { makeCollectionCalls } from "./CollectionCalls.ts";
import { makeRemoteReducers } from "./RemoteReducers.ts";
import { findLogin, listLoginNames, saveSession } from "./WebsiteLogins.ts";

export type StepOfRun = NonNullable<ChartRun["step"]>;
/** A person is asked, work went wrong, or the run ended without a person stopping it. */
type RunNews = "asked" | "stuck" | "ended";
type NewsHandler = (run: ChartRun, news: RunNews) => Effect.Effect<void>;

/** What the runs' actors are saved as, whatever they follow. */
const CHART = "ChartRun";
/** The id of the command that sets a run off, so sending it again does nothing. */
const BEGIN = "begin";
const pauses = Schedule.min([Schedule.exponential("1 second"), Schedule.spaced("1 minute")]);

const encodeDefinition = Schema.encodeSync(Schema.toCodecJson(ChartDefinition));
const decodeDefinition = Schema.decodeUnknownEffect(Schema.toCodecJson(ChartDefinition));

/** All that a definition says, ready to use. */
type Followed = {
  readonly definition: ChartDefinition;
  readonly drawing: RunDrawing;
  readonly chart: Statechart;
  /** The run has a browser, to close when it's over. */
  readonly usesBrowser: boolean;
};
/** What an actor of a run does. `program` is null for the run's own actor. */
type Place = {
  readonly run: ChartRun;
  readonly chart: Statechart;
  /** The one that starts it, or that the run's own actor follows. */
  readonly definition: ChartDefinition;
  readonly name: string | null;
  readonly program: ProgramDefinition | null;
};

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const random = yield* SecureRandom.SecureRandom;
  const scope = yield* Effect.scope;
  const engine = yield* Engine;
  const actors = yield* ActorRepository;
  const definitions = yield* DefinitionRepository;
  const automations = yield* ChartAutomationRepository;
  const attachments = yield* AttachmentRepository;
  const repository = yield* ChartRunRepository;
  const tickets = yield* TicketRepository;
  const runner = yield* RunnerService;
  const collectionRecords = yield* CollectionRecordRepository;
  const { agentPrograms } = yield* ChatService;
  const { seesStep } = yield* makeAccess;
  const activeActor = yield* makeActiveActor;
  const callCollections = yield* makeCollectionCalls;
  const callReducerOf = yield* makeRemoteReducers;
  const changes = yield* PubSub.unbounded<ChartRunId>();
  const newsHandlers: NewsHandler[] = [];

  const followed = new Map<string, Followed>();
  const follow = (version: string, definition: ChartDefinition) => {
    const known = followed.get(version);
    if (known) return known;
    const chart = compileDefinition(definition, callReducerOf);
    const made = {
      definition,
      drawing: getRunDrawing(definition),
      chart,
      usesBrowser: usesBrowser(definition),
    };
    followed.set(version, made);
    return made;
  };
  const readFollowed = (version: string) =>
    Effect.suspend(() => {
      const known = followed.get(version);
      if (known) return Effect.succeed(known);
      return definitions.get(version).pipe(
        Effect.flatMap(decodeDefinition),
        Effect.map((definition) => follow(version, definition)),
        Effect.orDie,
      );
    });
  const followedBy = (id: ChartRunId) =>
    Effect.flatMap(actors.get(id), (actor) => readFollowed(definitionVersionOf(actor!.version)!));

  /** The automation as it is now, with all that does the work of its steps for the person. */
  const define = Effect.fnUntraced(function* (
    id: ChartAutomationId,
    userId: string,
    parents: readonly ChartAutomationId[] = [],
  ): Effect.fn.Return<ChartDefinition, Refused> {
    if (parents.includes(id)) return yield* new Refused({ reason: "runs_itself" });
    const found = yield* automations.getRunnable(id);
    if (found === null) return yield* new Refused({ reason: "automation_unavailable" });
    const { blueprint, title, check, bundle } = found;
    const unfinished = (detail: string) => new Refused({ reason: "unfinished", detail });
    const [problem] = [...findProblems(blueprint), ...findGaps(blueprint)];
    if (problem) return yield* unfinished(`${title}: ${problem.message}`);
    const isCoded = needsCode(blueprint);
    if (isCoded && (check === null || check.diagnostics.length > 0 || bundle === null))
      return yield* new Refused({ reason: "unchecked", detail: title });

    const started = blueprint.programs.filter(({ name }) =>
      blueprint.transitions.some(({ branches }) => branches.some(({ starts }) => starts === name)),
    );
    const programs = yield* Effect.forEach(
      started,
      Effect.fnUntraced(function* (program): Effect.fn.Return<
        readonly [string, ProgramDefinition],
        Refused
      > {
        const { name, implementation: does } = program;
        if (does?.type === "user") return [name, { type: "user" }];
        if (does?.type === "browser") return [name, does];
        if (does?.type === "agent") {
          const setup = yield* agentPrograms.setupOf(does.id);
          if (setup?.agent.status !== "active" || !canUse(setup.agent, userId))
            return yield* new Refused({ reason: "agent_unavailable", detail: toWords(name) });
          return [name, { type: "agent", setup }];
        }
        if (does?.type !== "statechart") return [name, { type: "code" }];
        const definition = yield* define(ChartAutomationId.make(does.id), userId, [...parents, id]);
        const [gap] = findStatechartGaps(blueprint, program, definition.blueprint);
        if (gap !== undefined) return yield* unfinished(`${title}, ${toWords(name)}: ${gap}`);
        const { type, each } = does;
        return [name, { type, definition, ...(each && { each }) }];
      }),
    );
    return {
      automationId: id,
      title,
      blueprint,
      // What is left over from an earlier drawing doesn't run.
      bundle: isCoded ? bundle : null,
      programs: Object.fromEntries(programs),
    };
  });

  /** What the actor does, by the names that the actors above it are saved with. */
  const locate = Effect.fnUntraced(function* (id: string) {
    const [root, ...rest] = id.split("/");
    const runId = ChartRunId.make(root!);
    const run = yield* repository.get(runId);
    if (run === null) return null;
    const { definition, chart } = yield* followedBy(runId);
    let place: Place = { run, chart, definition, name: null, program: null };
    let path = root!;
    for (const part of rest) {
      path = `${path}/${part}`;
      const actor = yield* actors.get(path);
      const { chart, program } = place;
      if (actor && program?.type === "statechart" && program.each) {
        // It goes through the entries, and the one below it does the work for one of them.
        const { type, definition } = program;
        const entry = programOf(chart, actor.chart) as Statechart;
        place = { ...place, chart: entry, program: { type, definition } };
        continue;
      }
      const inside = program?.type === "statechart" ? program.definition : place.definition;
      const does = actor && inside.programs[actor.chart];
      if (!does) return null;
      place = {
        run,
        chart: programOf(chart, actor.chart) as Statechart,
        definition: inside,
        name: actor.chart,
        program: does,
      };
    }
    return place;
  });

  const readActors = Effect.fnUntraced(function* (id: ChartRunId) {
    const [tree, commands, chats, stuckPages] = yield* Effect.all([
      actors.listTree(id),
      actors.listTreeCommands(id),
      agentPrograms.chatsOf(id),
      repository.listStuckPages(id),
    ]);
    const logs = Map.groupBy(commands, ({ actor }) => actor);
    return tree.map(({ id: actor, chart, state, runs, isAtEnd, stop, startedAt }): RunActor => ({
      id: actor,
      program: actor === id ? null : chart,
      state,
      runs: runs.map(({ id, program }) => ({ id, program })),
      isAtEnd,
      stop,
      startedAt,
      log: (logs.get(actor) ?? []).map(({ seq, at, sender, tag, payload, refusal, state }) => ({
        seq,
        at,
        sender,
        tag,
        payload,
        refusal,
        state,
      })),
      chatId: chats.get(actor) ?? null,
      stuckPage: stuckPages.get(actor) ?? null,
    }));
  });

  const publishLater = (id: ChartRunId) => sql.afterCommit(PubSub.publish(changes, id));

  const tell = (run: ChartRun, news: RunNews) =>
    Effect.forEach(newsHandlers, (handle) => handle(run, news), { discard: true });

  /** Closes the run's browser, and keeps what it had of the logins for the next one. */
  const closeBrowser = Effect.fnUntraced(
    function* (id: ChartRunId) {
      for (const { login, session } of yield* runner.closeBrowser({ browserId: id }))
        yield* saveSession(collectionRecords, login, session);
    },
    Effect.catchCause((cause) => Effect.logWarning("Closing a run's browser failed.", cause)),
  );
  const loginOf = ({ login }: BrowserStep) =>
    login === undefined ? Effect.succeed(null) : findLogin(collectionRecords, login.name);

  /** Keeps how the run stands after a change. */
  const updateStatus = Effect.fnUntraced(function* (id: ChartRunId) {
    yield* publishLater(id);
    const run = yield* repository.get(id);
    if (run === null || isRunOver(run)) return;
    const { drawing, usesBrowser } = yield* followedBy(id);
    const status = getRunStatus(readRun(drawing, yield* readActors(id)));
    const endedAt = isRunOver({ status }) ? yield* DateTime.now : null;
    yield* repository.saveStatus(id, status, endedAt);
    if (status === run.status) return;
    if (endedAt !== null && usesBrowser)
      yield* sql.afterCommit(Effect.forkIn(closeBrowser(id), scope));
    // The step's page says how its runs stand.
    if (run.step) yield* tickets.publishChange(run.step.ticketId);
    const changed = ChartRun.make({ ...run, status, endedAt });
    if (status === "stuck") yield* tell(changed, "stuck");
    else if (endedAt !== null && status !== "stopped") yield* tell(changed, "ended");
  });

  const hosted: HostedDrawings = yield* engine.registerDrawings({
    name: CHART,
    compile: (version) => Effect.map(readFollowed(version), ({ chart }) => chart),
    save: Effect.fnUntraced(function* (change: SavedChange) {
      const place = yield* locate(change.actor);
      if (place?.program?.type === "agent") yield* agentPrograms.save(change);
      yield* updateStatus(ChartRunId.make(rootOf(change.actor)));
      if (place?.program?.type === "user" && change.tag === ASK) yield* tell(place.run, "asked");
    }),
    settingsOf: Effect.fnUntraced(function* (run) {
      const place = yield* locate(run.actor);
      if (place?.program?.type === "agent") return yield* agentPrograms.settingsOf(run);
      if (place?.program?.type !== "browser") return new Map<string, CapabilitySettings>();
      const { step } = place.program;
      const work = { browserId: place.run.id, step, login: yield* loginOf(step) };
      return new Map<string, CapabilitySettings>([[Browser.key, { _tag: "Browser", work }]]);
    }),
    // Only agents tell more than their program's messages.
    onUpdate: (run, update) => agentPrograms.onUpdate(run, update),
    keepPage: Effect.fnUntraced(
      function* ({ actor }, { html, screenshot }) {
        const { run, name } = (yield* locate(actor))!;
        const keep = (input: AttachmentUploadInput, bytes: Uint8Array) =>
          Effect.map(
            attachments.upload(input, run.startedByUserId, Stream.succeed(bytes)),
            ({ id }) => id,
          );
        const title = toWords(name!);
        const text = new TextEncoder().encode(html);
        const page = {
          html: yield* keep(
            { type: "file", name: `${title}.html`, mimeType: "text/html", sizeBytes: text.length },
            text,
          ),
          screenshot:
            screenshot &&
            (yield* keep(
              {
                type: "image",
                name: `${title}.jpg`,
                mimeType: "image/jpeg",
                sizeBytes: screenshot.length,
              },
              screenshot,
            )),
        };
        const files = Object.values(page).filter((id) => id !== null);
        yield* attachments
          .holdForRun(run.id, files, run.startedByUserId)
          .pipe(Effect.andThen(repository.saveStuckPage(actor, page)), sql.withTransaction);
      },
      // The step goes on as it would have, only without the page for people to look at.
      Effect.catchCause((cause) => Effect.logWarning("Keeping a step's page failed.", cause)),
    ),
    answerCall: Effect.fnUntraced(function* (run, call) {
      const started = yield* repository.get(ChartRunId.make(rootOf(run.actor)));
      const person = started && (yield* activeActor(started.startedByUserId));
      return person
        ? yield* callCollections(person, call)
        : { _tag: "Refused", error: "Whoever started the run can't use T45 anymore." };
    }),
    onResumed: Effect.gen(function* () {
      yield* agentPrograms.settleStopped;
      for (const run of yield* repository.listOpen) {
        const actor = yield* actors.get(run.id);
        if (actor?.stop === null && actor.seq === 0) yield* begin(run.id);
        else yield* updateStatus(run.id).pipe(sql.withTransaction, Effect.orDie);
      }
    }),
  });

  /**
   * Gives the run what it starts with, in the background: code may have to decide where that leads,
   * and whoever starts the run is still in a transaction.
   */
  const begin = Effect.fnUntraced(function* (id: ChartRunId) {
    const { definition } = yield* followedBy(id);
    const { name, payload } = findStartMessage(definition.blueprint)!;
    const input = readPayload(payload, yield* repository.getInput(id));
    yield* hosted.send(id, name, input, BEGIN).pipe(
      Effect.catchCause((cause) =>
        // Code that failed is the run's own end, which is saved.
        Effect.flatMap(actors.get(id), (actor) =>
          actor?.stop ? Effect.void : Effect.failCause(cause),
        ),
      ),
      Effect.sandbox,
      Effect.tapError((cause) => Effect.logWarning(`Setting off run "${id}" failed.`, cause)),
      Effect.retry(pauses),
      Effect.forkIn(scope),
    );
  });

  yield* agentPrograms.connect({
    send: (actor, tag, payload) => hosted.send(actor, tag, payload),
    workOf: Effect.fnUntraced(function* (actor) {
      const place = yield* locate(actor);
      if (place?.program?.type !== "agent")
        return yield* Effect.die(new Error(`"${actor}" isn't the work of an agent.`));
      const { run, definition, program } = place;
      const { blueprint, title } = definition;
      const drawn = blueprint.programs.find(({ name }) => name === place.name)!;
      return {
        runId: run.id,
        automationId: run.automationId,
        step: run.step,
        program: drawn.name,
        title: `${toWords(drawn.name)} – ${title}`.slice(0, 200).trim(),
        setup: program.setup,
        contract: getContract(blueprint, drawn),
        brief: writeBrief(definition, drawn.name, !isInBrowser(program.setup)),
      } satisfies AgentWork;
    }),
  });

  const listenTo = (id: ChartRunId) =>
    Stream.unwrap(
      Effect.map(PubSub.subscribe(changes), (subscription) =>
        Stream.concat(
          Stream.succeed(id),
          Stream.filter(Stream.fromSubscription(subscription), (changed) => changed === id),
        ),
      ),
    );

  return ChartRuns.of({
    start: Effect.fnUntraced(
      function* ({ automationId, input, startedByUserId, step = null, isAutomatic = false }) {
        const definition = yield* define(automationId, startedByUserId);
        const { blueprint, title } = definition;
        const message = findStartMessage(blueprint);
        if (!message)
          return yield* new Refused({ reason: "unfinished", detail: "Nothing sets it off." });
        const content = encodeDefinition(definition);
        const version = hashContent(content);
        const { chart } = follow(version, definition);
        yield* checkPayload(chart, message.name, readPayload(message.payload, input));

        const id = ChartRunId.make(yield* random.uuidV4());
        yield* hosted.start(id, { version, content });
        const run = ChartRun.make({
          id,
          automationId,
          title,
          startedByUserId,
          step,
          isAutomatic,
          startedAt: yield* DateTime.now,
          endedAt: null,
          status: "running",
        });
        yield* repository.insert(run, input);
        const files = findFiles(getFields(message.payload), input);
        yield* attachments.holdForRun(id, files, step === null ? startedByUserId : null);
        yield* sql.afterCommit(begin(id));
        return id;
      },
      sql.withTransaction,
      Effect.catchTags({ SqlError: Effect.die }),
    ),
    stop: hosted.cancel,
    send: Effect.fnUntraced(function* ({ runId, actor, message, payload, sentByUserId }) {
      const place = rootOf(actor) === runId ? yield* locate(actor) : null;
      // An agent answers for itself.
      if (place === null || place.program?.type === "agent")
        return yield* new Refused({ reason: "not_waiting" });
      yield* checkPayload(place.chart, message, payload);
      // Someone else was faster, and the work goes on again.
      const isTriedAgain = (yield* actors.get(actor))?.runs.some(
        ({ program }) => getTryAgainTag(program) === message,
      );
      if (isTriedAgain) return yield* new Refused({ reason: "not_waiting" });
      const { definition, program } = place;
      const { blueprint } = program?.type === "statechart" ? program.definition : definition;
      const carried = blueprint.messages.find(({ name }) => name === message);
      if (carried)
        yield* attachments.holdForRun(runId, findFiles(carried.payload, payload), sentByUserId);
      const reply = yield* hosted.send(actor, message, payload).pipe(
        Effect.catchCause((cause) =>
          // It was taken, and the code failed on it: the run shows that.
          Effect.flatMap(actors.get(actor), (saved) =>
            saved?.stop ? Effect.undefined : Effect.failCause(cause),
          ),
        ),
      );
      if (reply?._tag === "Refused") return yield* new Refused({ reason: "not_waiting" });
    }),
    getFor: Effect.fnUntraced(function* ({ id: memberId, role }, id) {
      const run = yield* repository.get(id);
      if (run === null) return yield* new NotFound();
      const isReadable = run.step
        ? yield* seesStep(memberId, run.step.ticketId, run.step.stepId)
        : role === "admin";
      return isReadable ? run : yield* new NotFound();
    }),
    getDrawing: (id) => Effect.map(followedBy(id), ({ drawing }) => drawing),
    watch: (id) =>
      Stream.mapEffect(listenTo(id), (): Effect.Effect<ChartRunView> =>
        Effect.all({
          run: Effect.map(repository.get(id), (run) => run!),
          actors: readActors(id),
          files: attachments.forRun(id),
        }),
      ),
    onNews: (handler) => Effect.sync(() => void newsHandlers.push(handler)),
    runBrowserCommand: (browserId, command) =>
      runner.runBrowserCommand({ browserId, command }).pipe(tellBrowserFailure),
    tryBrowserStep: Effect.fnUntraced(function* (browserId, step, data) {
      const login = yield* loginOf(step);
      return yield* runner
        .tryBrowserStep({ browserId, step, login, data })
        .pipe(tellBrowserFailure);
    }),
    listLogins: listLoginNames(collectionRecords),
  });
});

const isInBrowser = ({ capabilities }: AgentWork["setup"]) =>
  capabilities.some(({ id }) => id === PLAYWRIGHT_CLI_CAPABILITY_ID);

const usesBrowser = ({ programs }: ChartDefinition): boolean =>
  Object.values(programs).some(
    (program) =>
      program.type === "browser" ||
      (program.type === "agent" && isInBrowser(program.setup)) ||
      (program.type === "statechart" && usesBrowser(program.definition)),
  );

const tellBrowserFailure = <A>(work: Effect.Effect<A, ExecutionFailed | RpcClientError>) =>
  work.pipe(
    Effect.catchTags({
      ExecutionFailed: ({ reason }) => new BrowserFailed({ message: reason }),
      RpcClientError: ({ message }) => new BrowserFailed({ message }),
    }),
  );

/** The data of a message as the engine takes it: people always give it by the names of its fields. */
const readPayload = (payload: Blueprint["messages"][number]["payload"], data: Schema.Json) =>
  Array.isArray(payload)
    ? payload.length > 0
      ? data
      : null
    : (data as Readonly<Record<string, Schema.Json>>)[getFields(payload)[0]!.name]!;

const checkPayload = Effect.fnUntraced(function* (
  { definition }: Statechart,
  tag: string,
  payload: Schema.Json,
) {
  const message = definition.messages.messages.find(({ type }) => type === tag);
  if (!message) return yield* new Refused({ reason: "not_waiting" });
  const isFitting = decodeJson(message.payload, payload)._tag === "Success";
  if (!isFitting) return yield* new Refused({ reason: "wrong_input" });
});

/** What an agent is told of the step it works on and, unless it only does its bit, of the process. */
function writeBrief({ title, blueprint }: ChartDefinition, program: string, seesProcess: boolean) {
  const step = blueprint.states.find(({ id }) =>
    getProgramsOf(blueprint, id).some(({ name }) => name === program),
  );
  const described = blueprint.states.flatMap(({ name, description }) =>
    description === undefined ? [] : [`- ${toWords(name)}: ${description}`],
  );
  return [
    `You do the work of one step in the process "${title}": "${toWords(step?.name ?? program)}".`,
    ...(step?.description === undefined ? [] : [step.description]),
    ...(seesProcess && described.length > 1
      ? [
          `The steps of the whole process, of which only yours is your task:\n${described.join("\n")}`,
        ]
      : []),
  ].join("\n\n");
}

export class ChartRuns extends Context.Service<
  ChartRuns,
  {
    /**
     * Starts a run in the caller's transaction, on the drawing, the code and the agents as they are
     * now. `input` is the data of what sets the statechart off, by the names of its fields. The run
     * holds the files that it names: those that `startedByUserId` uploaded, or that `step` holds.
     */
    readonly start: (options: {
      readonly automationId: ChartAutomationId;
      readonly input: Schema.Json;
      readonly startedByUserId: string;
      readonly step?: StepOfRun;
      readonly isAutomatic?: boolean;
    }) => Effect.Effect<ChartRunId, Refused>;
    /** False if it is over already. */
    readonly stop: (id: ChartRunId) => Effect.Effect<boolean>;
    readonly send: (command: {
      readonly runId: ChartRunId;
      readonly actor: string;
      readonly message: string;
      readonly payload: Schema.Json;
      readonly sentByUserId: string;
    }) => Effect.Effect<void, Refused>;
    /** The run, if the person may see it: on a step who sees the step, off one an admin. */
    readonly getFor: (
      member: Pick<CurrentActor["Service"], "id" | "role">,
      id: ChartRunId,
    ) => Effect.Effect<ChartRun, NotFound>;
    readonly getDrawing: (id: ChartRunId) => Effect.Effect<RunDrawing>;
    readonly watch: (id: ChartRunId) => Stream.Stream<ChartRunView>;
    /** Called in the transaction that saves the change behind the news. */
    readonly onNews: (handler: NewsHandler) => Effect.Effect<void>;
    /** Runs an agent's command in the browser of this id: a run's, or that of a chat about a drawing. */
    readonly runBrowserCommand: (
      browserId: string,
      command: string,
    ) => Effect.Effect<string, BrowserFailed>;
    /** Does a step there as a run would. */
    readonly tryBrowserStep: (
      browserId: string,
      step: BrowserStep,
      data: Schema.Json,
    ) => Effect.Effect<typeof RecognisedPage.Type, BrowserFailed>;
    /** The names of the saved logins of websites. */
    readonly listLogins: Effect.Effect<ReadonlyArray<string>>;
  }
>()("t45/automations/ChartRuns") {}
export const layer = Layer.effect(ChartRuns, make);
