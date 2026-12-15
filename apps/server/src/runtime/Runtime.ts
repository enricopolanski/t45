/**
 * The execution runtime. Every run of every program is an execution row. A chart execution holds
 * an XState snapshot; a leaf (an agent's run, a script) holds a claim on the worker that works it.
 *
 * One event is one turn is one transaction: take the head of a mailbox, lock its execution, drop
 * the event if the execution ended or no longer holds the child that sent it, check the grant is
 * still standing, run XState's pure `transition`, turn the actions it returns into rows (children,
 * leaves, events for children and the parent, timers, history, host effects) in the order XState
 * lists them, save, commit, then wake the dispatcher. A command from a caller runs its turn inline,
 * after the events its execution's mailbox already holds, and answers with what happened. A turn
 * that fails is retried with backoff and then parked, its event heading its execution's mailbox
 * until it is applied or someone discards it. A turn the chart itself cannot take (a cycle, a limit)
 * is parked at once, or fails the execution when a chart holds it, so that chart decides what
 * follows; an event that no longer reads is parked at once.
 *
 * Every runtime transaction first reads the owner row's epoch: a process another one took over from
 * stops writing, so there is one writer at a time. A process becomes the owner as its dispatcher
 * starts, once it serves.
 */
import type { ChartHost } from "@t45/contracts/models/Chart";
import {
  compile,
  failureOf,
  listChildren,
  refOfSource,
  routesUncertainty,
  SEND_ACTION,
  snapshotAt,
} from "@t45/contracts/models/Chart";
import {
  allowsAdminsOnly,
  childGrant,
  depthOf,
  Grant,
  initiatorOf,
  Principal,
  isRecursive,
  isSelfStarted,
  rootGrant,
  type Scope,
} from "@t45/contracts/models/Grant";
import {
  checkProtocolEvent,
  checkProtocolValue,
  type Disposition,
  Execution,
  type ExecutionStatus,
  type Failure,
  type Hold,
  HistoryEntry,
  isChartKind,
  PROGRAM_FORMAT,
  type ProgramEvent,
  type ProgramKind,
  type ProgramVersion,
  type Reconciliation,
  Refused,
} from "@t45/contracts/models/Program";
import * as PgClient from "@effect/sql-pg/PgClient";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";
import * as Stream from "effect/Stream";
import {
  type AnyMachineSnapshot,
  type AnyStateMachine,
  createActor,
  initialTransition,
  type StateValue,
  transition,
} from "xstate";

import { Wakeups } from "../automations/Schedules.ts";
import { Authority } from "./Authority.ts";
import { ProgramRepository } from "./ProgramRepository.ts";

/** How long a worker's claim on a leaf lasts without renewal. */
const LEASE_MS = 60_000;
const RENEW_EVERY_MS = 20_000;
/** A turn that fails this many times is parked. */
const MAX_ATTEMPTS = 5;
/** Composition deeper than this is refused: it is a cycle the chain check did not catch. */
const MAX_DEPTH = 16;
/** Executions one turn may start; a turn starting more is refused and parked. */
const MAX_STARTS_PER_TURN = 500;
/** Executions one transaction stops; a larger tree closes in further turns. */
const STOP_BATCH = 200;
/** At most this many events its host raises in one turn: a bound on effects that raise each other. */
const MAX_RAISED_PER_TURN = 200;
/** The dispatcher looks again at least this often, in case a wakeup was missed. */
const IDLE_CHECK_MS = 30_000;
/**
 * Turns one round of the dispatcher takes at most, so charts that keep posting events already due
 * can't starve its claims.
 */
const TURNS_PER_ROUND = 100;
/** A round of the dispatcher that fails, as on a database restart, runs again after this. */
const ROUND_RETRY_MS = 1_000;
/** The PostgreSQL channel each claim of the runtime is announced on, as it commits. */
const CLAIMS_CHANNEL = "t45_runtime_claims";
/** A command's retries come within minutes: its receipt is kept a week, and pruned once an hour. */
const RECEIPT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const RECEIPT_PRUNE_EVERY_MS = 60 * 60 * 1000;

/** The execution, as a turn sees it: the event's sender and the host's effects read it. */
export interface TurnContext {
  readonly execution: {
    readonly id: string;
    readonly programId: string;
    readonly version: number;
    readonly rootId: string;
    readonly grant: Grant;
    readonly input: Schema.Json;
  };
  /** The chain of whoever sent the event, when someone did; null for timers and children. */
  readonly sender: ReadonlyArray<Principal> | null;
  readonly now: DateTime.Utc;
  /** The children it holds as the effect runs, by slot. */
  readonly children: Readonly<Record<string, string>>;
}

/** An event a host's effect raises into the turn: the chart takes it after the current actions. */
export interface RaisedEvent {
  readonly type: string;
  readonly payload: Schema.Json;
  /** Who it is sent for, such as the person a step's automatic run acts for; the turn's sender when left out. */
  readonly sender?: ReadonlyArray<Principal> | null;
}

/**
 * A host's effect refused the event, as a command its host checks under the execution's lock: the
 * turn takes nothing of it. A caller's command fails with the host's own reason; an event its host
 * raised is dropped, keeping what raised it; an event from the mailbox is parked, or fails the
 * execution when a chart holds it.
 */
export class EffectRefused extends Schema.TaggedError<EffectRefused>()("EffectRefused", {
  reason: Schema.Unknown,
}) {}

/**
 * The claim a leaf's work wrote under no longer holds it: the leaf was stopped, its claim withdrawn
 * or taken over. Nothing the write did commits.
 */
class LeafLost extends Schema.TaggedError<LeafLost>()("LeafLost", {}) {}

/** The host's reason, as history keeps it. */
const messageOf = ({ reason }: EffectRefused) =>
  reason !== null && typeof reason === "object" && "message" in reason
    ? String(reason.message)
    : String(reason);

/** What a kind of chart adds: named guards and effects compiled in, and their implementations. */
export interface ChartHostImplementation {
  readonly host: ChartHost;
  /**
   * Performs one of the host's effects inside the turn's transaction, in the order the chart lists
   * it, and answers the events it raises into the turn.
   */
  readonly perform?: (
    effect: string,
    params: Schema.Json,
    turn: TurnContext,
  ) => Effect.Effect<ReadonlyArray<RaisedEvent>, EffectRefused>;
  /**
   * The input a child starts with, from what the chart computed for it. A host whose charts cannot
   * compute it in full, such as a message written from a step as it is now, completes it here
   * inside the turn, or refuses the child, which then fails as any child that cannot start.
   */
  readonly inputOf?: (
    child: { readonly slot: string; readonly programId: string; readonly input: Schema.Json },
    turn: TurnContext,
  ) => Effect.Effect<Result.Result<Schema.Json, Failure>>;
  /**
   * What a child's scope adds to its parent's, inside the turn that starts it, such as the step a
   * ticket's run works on. It only narrows: whatever the parent's scope names stays the parent's.
   */
  readonly scopeOf?: (
    child: { readonly slot: string; readonly programId: string; readonly input: Schema.Json },
    turn: TurnContext,
  ) => Effect.Effect<Scope>;
  /** Inside the transaction that ends or stops one of its executions. */
  readonly settle?: (execution: ExecutionRecord, status: ExecutionStatus) => Effect.Effect<void>;
  /** False for charts whose events and input carry data their history must not keep. */
  readonly recordsPayloads?: boolean;
}

export interface LeafRun {
  readonly executionId: string;
  readonly version: ProgramVersion;
  readonly input: Schema.Json;
  readonly grant: Grant;
  readonly attempt: number;
  /** The same on every attempt: an idempotent leaf hands it to whatever it calls. */
  readonly key: string;
  /** An earlier attempt's worker was lost: pick its work up rather than starting again. */
  readonly isResumed: boolean;
  /**
   * What the work authenticates with while this claim holds; it is void once the claim ends. A claim
   * that takes over keeps its predecessor's, which the work it picks up still holds, and issues its
   * own the first time it is asked, for work it starts afresh.
   */
  readonly token: Effect.Effect<string>;
  /**
   * Runs `effect` in one runtime transaction while this claim still holds the leaf, so what the work
   * writes, such as a turn's messages, commits only under a current claim.
   */
  readonly whileHeld: <A, E, R>(
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E | LeafLost, R>;
}

/**
 * How a leaf's work ended. `idle` means there is nothing to do until an event arrives: the leaf
 * keeps running and its job waits, as a conversation waits for the next message. `lost` means the
 * work went out of reach, or a resumed attempt found nothing to pick up: an idempotent leaf runs
 * again, and a non-idempotent one's outcome is uncertain.
 */
export type LeafOutcome =
  | { readonly type: "done"; readonly output: Schema.Json }
  | { readonly type: "failed"; readonly message: string }
  | { readonly type: "idle" }
  | { readonly type: "lost" };

/** What a leaf's job needs beyond its kind: the queue it waits in, which runs `limit` at a time. */
export interface LeafSetup {
  readonly queue?: { readonly name: string; readonly limit: number };
}

/**
 * What an event means for a leaf's job: `work` makes it available, so a job waiting for an event
 * runs again; `withdraw` ends the current claim, so the work stops and the job waits for the next
 * event; `none` leaves the job as it is.
 */
export type LeafDelivery = "work" | "withdraw" | "none";

export interface ExecutionRecord {
  readonly executionId: string;
  readonly version: ProgramVersion;
  readonly input: Schema.Json;
  readonly grant: Grant;
  readonly rootId: string;
  readonly parentId: string | null;
}

/** An execution as a waiter finds it: ended, held up by something waiting for someone, or neither yet. */
export interface Outcome {
  readonly execution: Execution;
  readonly heldBy: Hold | null;
}

/** Who works a kind of leaf. */
export interface LeafWorker {
  /** Inside the transaction that starts the leaf, such as making the chat that keeps its transcript. */
  readonly begin?: (leaf: ExecutionRecord, turn: TurnContext) => Effect.Effect<LeafSetup>;
  /** Works a claimed leaf to its end. Interrupted when the leaf is stopped or its claim is lost. */
  readonly run: (leaf: LeafRun) => Effect.Effect<LeafOutcome>;
  /** Inside the transaction that hands a running leaf an event, such as a message for its agent. */
  readonly deliver?: (
    leaf: ExecutionRecord,
    event: ProgramEvent,
    turn: TurnContext,
  ) => Effect.Effect<LeafDelivery>;
  /** Inside the transaction that ends or stops the leaf, such as settling its chat. */
  readonly settle?: (leaf: ExecutionRecord, status: ExecutionStatus) => Effect.Effect<void>;
  /**
   * Inside the transaction that makes the leaf's outcome uncertain (its worker was lost), and the
   * one that has it run again, so its projection says it waits for someone.
   */
  readonly uncertain?: (leaf: ExecutionRecord, isUncertain: boolean) => Effect.Effect<void>;
}

/** Who starts an execution through a program's protocol, and the execution it starts under, if any. */
export interface Starter {
  readonly chain: ReadonlyArray<Principal>;
  readonly parent: {
    readonly id: string;
    readonly programId: string;
    readonly kind: ProgramKind;
    readonly rootId: string;
  } | null;
}

/**
 * How callers reach a kind's executions beyond standing in their grant: who may start, see, send
 * to and control them, and how a caller's input becomes an execution's. A kind without one uses
 * the default.
 */
export interface Access {
  /**
   * Whether the person who started a tree this kind roots, themselves rather than through a
   * program, still reaches it as its starter: sees, sends to and controls it and what it started.
   * Without it, they always do.
   */
  readonly mayInitiatorReach?: (root: Execution) => Effect.Effect<boolean>;
  /**
   * Why `starter` may not start the program through its protocol (a person, an agent's run, or a
   * plain chart's child), as its refusal tells them; null when it may. A kind without it starts
   * only from server code, which knows what its executions need, as a ticket's runs need their step.
   */
  readonly findStartRefusal?: (programId: string, starter: Starter) => Effect.Effect<string | null>;
  /**
   * Turns a caller's input, as the protocol takes it, into the execution's input, stamping where it
   * comes from from the starter, so no caller can claim another origin. A kind without it runs the
   * caller's input as it is; one with it is started by server code with the execution's input.
   */
  readonly admit?: (
    input: Schema.Json,
    programId: string,
    starter: Starter,
  ) => Effect.Effect<Result.Result<Schema.Json, string>>;
  readonly maySend: (
    execution: Execution,
    event: ProgramEvent,
    sender: ReadonlyArray<Principal>,
  ) => Effect.Effect<boolean>;
  readonly maySee: (
    execution: Execution,
    viewer: ReadonlyArray<Principal>,
  ) => Effect.Effect<boolean>;
  /** Stop a root, reconcile an uncertain leaf, retry or discard a parked event. */
  readonly mayControl: (
    execution: Execution,
    actor: ReadonlyArray<Principal>,
  ) => Effect.Effect<boolean>;
}

/** The process another one took over from: it must stop writing. */
class Superseded extends Schema.TaggedError<Superseded>()("RuntimeSuperseded", {}) {}

/** A turn the chart cannot take, whatever the retry: a cycle, a limit, a broken snapshot. */
class TurnRefused extends Schema.TaggedError<TurnRefused>()("TurnRefused", {
  message: Schema.String,
}) {}

/** A tree with anything still running or closing keeps its rows: its turns and work need them. */
class TreeRunning extends Schema.TaggedError<TreeRunning>()("TreeRunning", {
  rootId: Schema.String,
}) {}

const isTurnRefused = Schema.is(TurnRefused);
const isEffectRefused = Schema.is(EffectRefused);
const isSuperseded = Schema.is(Superseded);

type Children = Record<string, string>;

interface Row {
  readonly id: string;
  readonly programId: string;
  readonly version: number;
  readonly rootId: string;
  readonly parentId: string | null;
  readonly slot: string | null;
  status: ExecutionStatus;
  snapshot: string | null;
  children: Children;
  readonly grant: Grant;
  readonly input: Schema.Json;
  turn: number;
}

/** Events a turn hands XState: callers' events, children's ends and words, timers. */
type MachineEvent = { readonly type: string } & Record<string, unknown>;

interface Budget {
  starts: number;
  raised: number;
}

const doneType = (slot: string) => `xstate.done.actor.${slot}`;
const errorType = (slot: string) => `xstate.error.actor.${slot}`;
const CLOSE = "runtime.close";
const isEndEvent = (type: string) =>
  type.startsWith("xstate.done.actor.") || type.startsWith("xstate.error.actor.");

const decodeExecution = Schema.decodeUnknownEffect(Execution);
const decodeHistory = Schema.decodeUnknownEffect(Schema.Array(HistoryEntry));

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Json));
const decodeJson = Schema.decodeSync(Schema.fromJsonString(Schema.Json));
/** Snapshots and events are XState's objects: kept as JSON without reading their shape. */
const encodeUnknown = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeUnknown = Schema.decodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeGrant = Schema.decodeSync(Schema.fromJsonString(Grant));
const decodeChildren = Schema.decodeSync(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.String)),
);
const decodeChain = Schema.decodeSync(Schema.fromJsonString(Schema.Array(Principal)));
const decodeEventType = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ type: Schema.String })),
);
/** A stored event's type, as history and a parked event name it: empty when it no longer reads. */
const typeOfEvent = (event: string) =>
  Option.getOrElse(
    Option.map(decodeEventType(event), ({ type }) => type),
    () => "",
  );

const isSamePrincipal = (left: Principal, right: Principal) =>
  left.kind === right.kind && left.id === right.id;

/** Whether `prefix` started `chain`: an execution's chain begins with the chain of whoever started it. */
const isPrefix = (prefix: ReadonlyArray<Principal>, chain: ReadonlyArray<Principal>) =>
  prefix.length <= chain.length &&
  prefix.every((principal, index) => isSamePrincipal(principal, chain[index]!));

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const programs = yield* ProgramRepository;
  const authority = yield* Authority;
  const wakeups = yield* Wakeups;
  const digest = yield* Digest.Digest;
  const random = yield* SecureRandom.SecureRandom;
  const digestOf = (value: unknown) =>
    digest.digestHex(Digest.sha256, new TextEncoder().encode(encodeUnknown(value)));
  const hashOfToken = (token: string) =>
    digest.digestHex(Digest.sha256, new TextEncoder().encode(token));

  const owner = yield* random.uuidV4();
  let epoch: number | null = null;
  /** Completes once this process owns the runtime: transactions before that wait for it. */
  const claimed = yield* Deferred.make<void>();
  /** Completes once this process finds another one took the runtime over. */
  const takenOver = yield* Deferred.make<void>();
  const hosts = new Map<string, ChartHostImplementation>();
  const workers = new Map<string, LeafWorker>();
  const accesses = new Map<string, Access>();
  /**
   * Whether `chain` reaches the execution as what started it, itself or through the work that
   * did: the execution's chain begins with theirs. A person alone reaches a tree they started only
   * while its root's kind lets them, as a conversation's owner does while they read it, and never
   * one whose root a program started, as a deleted conversation's runs become: those reached them
   * only through the conversation, which no one reads once deleted.
   */
  const mayReachAsStarter = (execution: Execution, chain: ReadonlyArray<Principal>) =>
    Effect.gen(function* () {
      if (!isPrefix(chain, execution.grant.chain)) return false;
      if (chain.length !== 1 || initiatorOf(execution.grant).kind !== "user") return true;
      const root =
        execution.rootId === execution.id ? execution : yield* projection(execution.rootId);
      if (root === null || depthOf(root.grant) > 1) return false;
      const { mayInitiatorReach } = accessOf(root.kind);
      return mayInitiatorReach === undefined || (yield* mayInitiatorReach(root));
    });
  const mayReachAsStarterOrAdmin = (execution: Execution, chain: ReadonlyArray<Principal>) =>
    Effect.gen(function* () {
      return (yield* mayReachAsStarter(execution, chain)) || (yield* authority.isOrgAdmin(chain));
    });
  /**
   * Without a kind's own rules: whoever started an execution, and the work that started it, may
   * see, send to and control it while they reach it as its starter; an organization admin may see
   * and control any.
   */
  const defaultAccess: Access = {
    maySee: mayReachAsStarterOrAdmin,
    maySend: (execution, _event, sender) => mayReachAsStarter(execution, sender),
    mayControl: mayReachAsStarterOrAdmin,
  };
  // A plain chart has no host: starting one is admins' work, as publishing it is.
  accesses.set("chart", {
    ...defaultAccess,
    findStartRefusal: (_programId, { chain }) =>
      Effect.gen(function* () {
        const isAnswered =
          isSelfStarted(chain) || chain.some((principal) => principal.kind === "user");
        return isAnswered && (yield* authority.isAllowed(chain, { allows: allowsAdminsOnly }))
          ? null
          : "A chart starts only when everyone it would act for is an organization admin.";
      }),
  });
  /** The person a task execution waits for; null for any other execution. */
  const assigneeOf = (execution: Pick<Execution, "programId" | "version">) =>
    Effect.map(versionOf(execution.programId, execution.version), ({ implementation }) =>
      implementation.kind === "task" ? implementation.assigneeUserId : null,
    );
  /**
   * Whether a task's assignee may act where it runs: active, and in its project when it has one.
   * A task starts, shows to its assignee and is completed only while they do.
   */
  const isAssigneeStanding = (userId: string, scope: Scope) =>
    authority.isStanding({ chain: [{ kind: "user", id: userId }], scope });
  // Anyone may start a person's task through its protocol: its starter's chain and its assignee are
  // checked as it begins, for the version it starts. Its assignee sees it, as does whoever may see
  // the execution it runs under.
  accesses.set("task", {
    ...defaultAccess,
    findStartRefusal: () => Effect.succeed(null),
    maySee: (execution, viewer) =>
      Effect.gen(function* () {
        const [person] = viewer;
        if (
          viewer.length === 1 &&
          person?.kind === "user" &&
          person.id === (yield* assigneeOf(execution)) &&
          (yield* isAssigneeStanding(person.id, execution.grant.scope))
        )
          return true;
        if (execution.parentId === null) return yield* defaultAccess.maySee(execution, viewer);
        const parent = yield* projection(execution.parentId);
        return parent !== null && (yield* accessOf(parent.kind).maySee(parent, viewer));
      }).pipe(Effect.orDie),
  });
  const machines = new Map<string, AnyStateMachine>();
  const signal = yield* Queue.sliding<void>(1);
  /** Which execution changed, and in which tree, once its transaction commits. */
  const changes = yield* PubSub.unbounded<{
    readonly executionId: string;
    readonly rootId: string;
  }>();

  const wake = Queue.offer(signal, undefined).pipe(Effect.asVoid);
  const changed = (execution: { readonly id: string; readonly rootId: string }) =>
    sql.afterCommit(
      PubSub.publish(changes, { executionId: execution.id, rootId: execution.rootId }).pipe(
        Effect.asVoid,
      ),
    );
  const nowMillis = Clock.currentTimeMillis;
  const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

  // ---------------------------------------------------------------------------------------------
  // The fence

  /** What other services settle in the claim's transaction, registered before the dispatcher starts. */
  const claimEffects: Array<Effect.Effect<void, SqlError.SqlError>> = [];

  /**
   * Becomes the runtime's one writer, as the dispatcher starts: a process that never serves never
   * fences the one that does. Leaves claimed by the process before are picked up again.
   */
  const claimOwnership = Effect.gen(function* () {
    const now = yield* nowIso;
    // The owner row's trigger announces the claim on `CLAIMS_CHANNEL` as this commits (migration
    // 007), so the process it supersedes hears it as it takes effect.
    const [row] = yield* sql<{ readonly epoch: string }>`UPDATE runtime_owner
      SET epoch = epoch + 1, owner = ${owner}, claimed_at = ${now} WHERE id = 1 RETURNING epoch`;
    // The process before can no longer write, so its claims are void now rather than at expiry.
    yield* sql`UPDATE execution_jobs SET lease_expires_at = 0
      WHERE lease_owner IS NOT NULL AND lease_owner <> ${owner}`;
    for (const effect of claimEffects) yield* effect;
    return Number(row!.epoch);
  }).pipe(
    sql.withTransaction,
    Effect.flatMap((claimedEpoch) => {
      epoch = claimedEpoch;
      return Deferred.succeed(claimed, undefined);
    }),
  );

  /** Every runtime transaction starts here: it conflicts with a takeover, so a fenced process can't commit. */
  const fence = Effect.gen(function* () {
    const [row] = yield* sql<{
      readonly epoch: string;
    }>`SELECT epoch FROM runtime_owner WHERE id = 1 FOR SHARE`;
    if (row !== undefined && Number(row.epoch) === epoch) return;
    yield* Deferred.succeed(takenOver, undefined);
    return yield* new Superseded();
  });
  const transact = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Deferred.await(claimed).pipe(
      Effect.andThen(fence.pipe(Effect.andThen(effect), sql.withTransaction)),
    );

  const isOwner = Effect.map(
    sql<{ readonly epoch: string }>`SELECT epoch FROM runtime_owner WHERE id = 1`,
    ([row]) => row !== undefined && Number(row.epoch) === epoch,
  );
  /**
   * Completes once another process claimed the runtime after this one. It listens for claims, then
   * reads the owner row at once and after each claim it hears: the channel spans the database, so
   * it also hears the claims of other schemas, such as a benchmark attempt's. The listener holds a
   * connection; one that breaks, as on a database restart, listens again.
   */
  const hearTakeover = Effect.gen(function* () {
    yield* Deferred.await(claimed);
    const claims = yield* (yield* PgClient.PgClient).listen(CLAIMS_CHANNEL);
    while (yield* isOwner) yield* Queue.take(claims);
  }).pipe(
    Effect.scoped,
    Effect.tapError((error) =>
      Effect.logWarning("Listening for a takeover failed; it listens again shortly", error),
    ),
    Effect.retry(Schedule.spaced(Duration.millis(ROUND_RETRY_MS))),
  );

  // ---------------------------------------------------------------------------------------------
  // Rows

  const readRow = (id: string, lock: boolean) =>
    Effect.gen(function* () {
      const [row] = lock
        ? yield* sql<RawRow>`SELECT ${rowColumns} FROM executions WHERE id = ${id} FOR NO KEY UPDATE`
        : yield* sql<RawRow>`SELECT ${rowColumns} FROM executions WHERE id = ${id}`;
      return row === undefined ? null : yield* toRow(row);
    });
  const rowColumns = sql.literal(`id, program_id AS "programId", version, root_id AS "rootId",
    parent_id AS "parentId", slot, status, snapshot, children, authority, input, turn, format`);
  type RawRow = {
    readonly format: number;
    readonly id: string;
    readonly programId: string;
    readonly version: number;
    readonly rootId: string;
    readonly parentId: string | null;
    readonly slot: string | null;
    readonly status: ExecutionStatus;
    readonly snapshot: string | null;
    readonly children: string;
    readonly authority: string;
    readonly input: string;
    readonly turn: number;
  };
  /**
   * Refuses an execution a newer T45 wrote in a format this server doesn't know before any of its
   * columns is read, since each may mean something else there: it is never run, stopped or settled
   * as this format, and its events park with the reason.
   */
  const requireKnownFormat = (format: number) =>
    format === PROGRAM_FORMAT
      ? Effect.void
      : Effect.fail(
          new TurnRefused({
            message: `This execution is in format ${format}, which a newer T45 wrote; this server runs format ${PROGRAM_FORMAT}.`,
          }),
        );
  const toRow = (row: RawRow) =>
    Effect.map(requireKnownFormat(row.format), (): Row => ({
      ...row,
      children: decodeChildren(row.children),
      grant: decodeGrant(row.authority),
      input: decodeJson(row.input),
    }));

  const save = (row: Row) =>
    Effect.gen(function* () {
      const now = yield* nowIso;
      yield* sql`UPDATE executions SET status = ${row.status}, snapshot = ${row.snapshot},
        children = ${encodeJson(row.children)}, turn = ${row.turn}, updated_at = ${now}
        WHERE id = ${row.id}`;
      yield* changed(row);
    });

  /** `sender` is who sent or decided what it records; null for the runtime's own doing. */
  const record = (
    executionId: string,
    type: HistoryEntry["type"],
    name: string,
    payload: Schema.Json,
    sender: ReadonlyArray<Principal> | null,
  ) =>
    Effect.gen(function* () {
      const now = yield* nowIso;
      yield* sql`INSERT INTO execution_history (execution_id, type, name, payload, sender, at)
        VALUES (${executionId}, ${type}, ${name}, ${encodeJson(payload)},
          ${sender === null ? null : encodeUnknown(sender)}, ${now})`;
    });

  /** Puts an event in a mailbox; the dispatcher takes it after this transaction commits. */
  const post = (
    executionId: string,
    event: MachineEvent,
    options: {
      readonly dueAt?: number;
      readonly timerId?: string;
      readonly senderExecutionId?: string;
      readonly sender?: ReadonlyArray<Principal> | null;
    } = {},
  ) =>
    Effect.gen(function* () {
      const now = yield* nowMillis;
      const created = yield* nowIso;
      const dueAt = options.dueAt ?? now;
      yield* sql`INSERT INTO execution_events (execution_id, event, due_at, timer_id,
          sender_execution_id, sender, created_at)
        VALUES (${executionId}, ${encodeUnknown(event)}, ${dueAt}, ${options.timerId ?? null},
          ${options.senderExecutionId ?? null},
          ${options.sender === undefined || options.sender === null ? null : encodeUnknown(options.sender)},
          ${created})`;
      yield* sql.afterCommit(wake);
      if (dueAt > now) yield* wakeups.wakeBy(DateTime.makeUnsafe(dueAt));
    });

  // ---------------------------------------------------------------------------------------------
  // Programs and machines

  const versionOf = (programId: string, version: number) =>
    programs.getVersion(programId, version).pipe(
      Effect.filterOrElse(
        (found) => found !== null,
        () => Effect.die(new Error(`Program version ${programId}@${version} is missing`)),
      ),
    );

  /**
   * Keyed by the version's content rather than its number, which names other content once the
   * publish that took it rolls back.
   */
  const machineOf = (version: ProgramVersion) => {
    const cached = machines.get(version.hash);
    if (cached !== undefined) return cached;
    if (
      version.implementation.kind !== "automation" &&
      version.implementation.kind !== "chart" &&
      version.implementation.kind !== "workflow"
    )
      throw new Error(`${version.programId}@${version.version} is not a chart`);
    const machine = compile(
      version.implementation.chart,
      hosts.get(version.implementation.kind)?.host,
    );
    machines.set(version.hash, machine);
    return machine;
  };

  /** Restores a saved snapshot without starting anything: XState never runs a child here. */
  const restore = (machine: AnyStateMachine, snapshot: string) =>
    createActor(machine, {
      snapshot: decodeUnknown(snapshot) as never,
    }).getSnapshot() as AnyMachineSnapshot;

  /** XState's pure step; anything it throws is the chart's doing, so retrying cannot help. */
  const step = <A>(run: () => A) =>
    Effect.try({
      try: run,
      catch: (error) =>
        new TurnRefused({ message: String(error instanceof Error ? error.message : error) }),
    });

  /** Resolves what a chart invokes: its pinned version, or its head as the child starts. */
  const resolve = (source: string) =>
    Effect.gen(function* () {
      const ref = refOfSource(source);
      if (ref === null) return null;
      return ref.version === undefined
        ? yield* programs.getHead(ref.program)
        : yield* programs.getVersion(ref.program, ref.version);
    });

  // ---------------------------------------------------------------------------------------------
  // Starting executions

  const leafOf = (
    row: Pick<Row, "id" | "grant" | "input" | "rootId" | "parentId">,
    version: ProgramVersion,
  ): ExecutionRecord => ({
    executionId: row.id,
    version,
    input: row.input,
    grant: row.grant,
    rootId: row.rootId,
    parentId: row.parentId,
  });

  const contextOf = (
    row: Row,
    sender: ReadonlyArray<Principal> | null,
  ): Effect.Effect<TurnContext> =>
    Effect.map(DateTime.now, (now) => ({
      execution: {
        id: row.id,
        programId: row.programId,
        version: row.version,
        rootId: row.rootId,
        grant: row.grant,
        input: row.input,
      },
      sender,
      now,
      children: row.children,
    }));

  /** Whether a kind's history keeps what its events and input carry. */
  const keepsPayloads = (version: ProgramVersion) =>
    hosts.get(version.implementation.kind)?.recordsPayloads !== false;

  const insertExecution = (
    row: Row,
    failure: Failure | null,
    starter: ReadonlyArray<Principal> | null,
  ) =>
    Effect.gen(function* () {
      const now = yield* nowIso;
      yield* sql`INSERT INTO executions (id, program_id, version, root_id, parent_id, slot, status,
          snapshot, children, authority, input, failure, turn, format, created_at, updated_at,
          ended_at)
        VALUES (${row.id}, ${row.programId}, ${row.version}, ${row.rootId}, ${row.parentId},
          ${row.slot}, ${row.status}, ${row.snapshot}, ${encodeJson(row.children)},
          ${encodeUnknown(row.grant)}, ${encodeJson(row.input)},
          ${failure === null ? null : encodeUnknown(failure)}, ${row.turn}, ${PROGRAM_FORMAT},
          ${now}, ${now}, ${failure === null ? null : now})`;
      const version = yield* versionOf(row.programId, row.version);
      yield* record(
        row.id,
        "started",
        row.programId,
        { version: row.version, input: keepsPayloads(version) ? row.input : null },
        starter,
      );
      yield* changed(row);
    });

  /**
   * Starts an execution inside the current transaction. A chart takes its first turn at once; a
   * leaf is handed to its worker, or waits for its assignee. A child that cannot start, or whose
   * first turn is refused, fails at once, and its parent hears `xstate.error.actor.<slot>` in a
   * later turn, like any other failure.
   */
  const begin = (start: {
    readonly id: string;
    readonly version: ProgramVersion;
    readonly input: Schema.Json;
    readonly grant: Grant;
    readonly parent: { readonly row: Row; readonly slot: string } | null;
    readonly sender: ReadonlyArray<Principal> | null;
    readonly budget: Budget;
  }): Effect.Effect<void, TurnRefused | Superseded | SqlError.SqlError | EffectRefused | Refused> =>
    Effect.gen(function* () {
      const { version, parent } = start;
      start.budget.starts++;
      if (start.budget.starts > MAX_STARTS_PER_TURN)
        return yield* new TurnRefused({
          message: `A turn may start at most ${MAX_STARTS_PER_TURN} executions.`,
        });
      const row: Row = {
        id: start.id,
        programId: version.programId,
        version: version.version,
        rootId: parent === null ? start.id : parent.row.rootId,
        parentId: parent?.row.id ?? null,
        slot: parent?.slot ?? null,
        status: "running",
        snapshot: null,
        children: {},
        grant: start.grant,
        input: start.input,
        turn: 0,
      };
      const fail = (failure: Failure) =>
        Effect.gen(function* () {
          // Nothing a refused first turn did is kept: it fails as it started.
          yield* insertExecution(
            { ...row, status: "failed", snapshot: null, children: {}, turn: 0 },
            failure,
            start.sender,
          );
          if (parent !== null)
            yield* post(
              parent.row.id,
              { type: errorType(parent.slot), error: failure },
              { senderExecutionId: row.id },
            );
        });
      const failure = yield* refusalOf(row, version);
      if (failure !== null) return yield* fail(failure);
      const { implementation } = version;
      if (!isChartKind(implementation.kind)) {
        yield* insertExecution(row, null, start.sender);
        const worker = workers.get(implementation.kind);
        const setup =
          worker?.begin === undefined
            ? undefined
            : yield* worker.begin(leafOf(row, version), yield* contextOf(row, start.sender));
        const created = yield* nowIso;
        const now = yield* nowMillis;
        const queue = setup?.queue;
        // A person's task waits for its assignee: it is never available to a worker.
        const assignee = implementation.kind === "task" ? implementation.assigneeUserId : null;
        yield* sql`INSERT INTO execution_jobs (execution_id, kind, effect, queue, queue_limit,
            available_at, assignee_user_id, created_at)
          VALUES (${row.id}, ${implementation.kind}, ${version.effect}, ${queue?.name ?? null},
            ${queue?.limit ?? null}, ${assignee === null ? now : null}, ${assignee}, ${created})`;
        yield* sql.afterCommit(wake);
        return;
      }
      const firstTurn = Effect.gen(function* () {
        yield* insertExecution(row, null, start.sender);
        const machine = machineOf(version);
        const [next, actions] = yield* step(() => initialTransition(machine, start.input));
        yield* apply(row, version, machine, next, actions, start.sender, start.budget);
      });
      // A root's refused first turn refuses its start. A child's, such as an emit its protocol
      // refuses or its host's refusal, fails the child alone: it is taken in a savepoint, so the
      // turn that starts it commits and hears of the failure.
      if (parent === null) return yield* firstTurn;
      const refusal = yield* firstTurn.pipe(
        sql.withTransaction,
        Effect.as(null),
        Effect.catchTags({
          TurnRefused: ({ message }) => Effect.succeed(message),
          EffectRefused: (refused) => Effect.succeed(messageOf(refused)),
        }),
      );
      if (refusal !== null) yield* fail({ reason: "failed", message: refusal });
    });

  /**
   * Why server code's input doesn't fit the program's protocol: it describes the execution's input
   * unless the kind admits callers' input into another shape.
   */
  const inputRefusal = (version: ProgramVersion, input: Schema.Json) => {
    if (accessOf(version.implementation.kind).admit !== undefined) return null;
    const checked = checkProtocolValue(version.protocol.input, input);
    return Result.isFailure(checked)
      ? new Refused({ reason: "invalid_input", detail: checked.failure })
      : null;
  };

  /** Why an execution cannot start, as its caller hears it; null when it can. */
  const refusalOf = (row: Row, version: ProgramVersion) =>
    Effect.gen(function* () {
      const input = inputRefusal(version, row.input);
      if (input !== null)
        return { reason: "invalid_input", message: input.message } satisfies Failure;
      if (depthOf(row.grant) > MAX_DEPTH)
        return {
          reason: "recursive_invocation",
          message: "The programs invoke each other too deeply.",
        } satisfies Failure;
      if (!(yield* authority.isStanding(row.grant)))
        return {
          reason: "not_permitted",
          message: "Someone in the chain that starts it may not run it here.",
        } satisfies Failure;
      // A person's task whose assignee may not act where it runs could never be completed. Their
      // user row and their project's row, which a change of its members or admins locks, are
      // locked first: a change that takes their standing either commits before it is read here,
      // or waits for this start to commit and then fails the task (`failStrandedTasks`).
      const { implementation } = version;
      if (implementation.kind === "task") {
        const { assigneeUserId } = implementation;
        const { projectId } = row.grant.scope;
        yield* sql`SELECT id FROM users WHERE id = ${assigneeUserId} FOR SHARE`;
        if (projectId !== undefined)
          yield* sql`SELECT id FROM projects WHERE id = ${projectId} FOR SHARE`;
        if (!(yield* isAssigneeStanding(assigneeUserId, row.grant.scope)))
          return {
            reason: "not_permitted",
            message: "Its assignee may not act where it runs.",
          } satisfies Failure;
      }
      return null;
    });

  /**
   * A caller's input as the program's execution takes it: if the starter may start it, its
   * protocol takes the input, and its kind admits it. A refusal says why, as its kind tells it.
   */
  const admitted = (version: ProgramVersion, input: Schema.Json, starter: Starter) =>
    Effect.gen(function* (): Effect.fn.Return<Result.Result<Schema.Json, Failure>> {
      const access = accessOf(version.implementation.kind);
      const refusal =
        access.findStartRefusal === undefined
          ? "This program starts only from where it's used, not through its protocol."
          : yield* access.findStartRefusal(version.programId, starter);
      if (refusal !== null) return Result.fail({ reason: "not_permitted", message: refusal });
      const checked = checkProtocolValue(version.protocol.input, input);
      if (Result.isFailure(checked))
        return Result.fail({ reason: "invalid_input", message: checked.failure });
      if (access.admit === undefined) return Result.succeed(input);
      const admission = yield* access.admit(input, version.programId, starter);
      return Result.mapError(admission, (message) => ({
        reason: "invalid_input" as const,
        message,
      }));
    });

  // ---------------------------------------------------------------------------------------------
  // Applying a turn

  /** XState decided; its actions become rows, in the order it lists them. */
  const apply = (
    row: Row,
    version: ProgramVersion,
    machine: AnyStateMachine,
    next: AnyMachineSnapshot,
    actions: ReadonlyArray<{ type: string; params?: unknown }>,
    sender: ReadonlyArray<Principal> | null,
    budget: Budget,
  ): Effect.Effect<void, TurnRefused | Superseded | SqlError.SqlError | EffectRefused | Refused> =>
    Effect.gen(function* () {
      const host = hosts.get(version.implementation.kind);
      const raised: Array<RaisedEvent> = [];
      // XState hands the actor reference a stop resolves to: a child it spawns and stops in the
      // same turn, as in a state an `always` transition leaves at once, it never starts.
      const stoppedThisTurn = new Set<unknown>(
        actions.flatMap((action) =>
          action.type === "xstate.stopChild" && action.params !== undefined ? [action.params] : [],
        ),
      );
      /**
       * Stops the child in `slot`. As XState hands a child what was sent to it before its stop,
       * such as a state's exit message to the child it invoked, the child first takes what its
       * mailbox holds, in order, up to an event it refuses; nothing while one is parked there.
       */
      const stopChildIn = (slot: string) =>
        Effect.gen(function* () {
          const childId = row.children[slot];
          if (childId === undefined) return;
          const { [slot]: _, ...rest } = row.children;
          row.children = rest;
          const child = yield* readRow(childId, true);
          if (child?.status === "running")
            yield* applyQueued(child).pipe(Effect.catchTags({ ProgramRefused: () => Effect.void }));
          yield* stopExecution(childId, null);
        });
      for (const action of actions) {
        const params = (action.params ?? {}) as Record<string, unknown>;
        switch (action.type) {
          case "xstate.spawnChild": {
            const slot = params["id"] as string;
            // A slot holds one child: one still there would be out of every reach, so it stops.
            yield* stopChildIn(slot);
            if (stoppedThisTurn.has(params["actorRef"])) break;
            const childId = yield* random.uuidV4();
            const childVersion = yield* resolve(params["src"] as string);
            row.children = { ...row.children, [slot]: childId };
            const input = decodeJson((params["input"] as string | undefined) ?? "null");
            /** The child fails at once; its parent hears it in a later turn, like any failure. */
            const cannotStart = (
              program: { readonly id: string; readonly version: number },
              grant: Grant,
              failure: Failure,
            ) =>
              Effect.gen(function* () {
                yield* insertExecution(
                  {
                    id: childId,
                    programId: program.id,
                    version: program.version,
                    rootId: row.rootId,
                    parentId: row.id,
                    slot,
                    status: "failed",
                    snapshot: null,
                    children: {},
                    grant,
                    input,
                    turn: 0,
                  },
                  failure,
                  sender,
                );
                yield* post(
                  row.id,
                  { type: errorType(slot), error: failure },
                  { senderExecutionId: childId },
                );
              });
            if (childVersion === null) {
              yield* cannotStart({ id: version.programId, version: version.version }, row.grant, {
                reason: "not_permitted",
                message: `${String(params["src"])} doesn't exist or is archived.`,
              });
              break;
            }
            const program = { id: childVersion.programId, version: childVersion.version };
            const narrowing =
              host?.scopeOf === undefined
                ? {}
                : yield* host.scopeOf(
                    { slot, programId: program.id, input },
                    yield* contextOf(row, sender),
                  );
            const grant = childGrant(row.grant, program, sender, narrowing);
            if (isRecursive(row.grant, childVersion.programId)) {
              yield* cannotStart(program, grant, {
                reason: "recursive_invocation",
                message: "A program cannot start itself through its children.",
              });
              break;
            }
            // A host prepares its children's inputs; a plain chart's are its author's, so they
            // pass through the child's protocol as any caller's do.
            const prepared =
              host?.inputOf === undefined
                ? yield* admitted(childVersion, input, {
                    chain: row.grant.chain,
                    parent: {
                      id: row.id,
                      programId: row.programId,
                      kind: version.implementation.kind,
                      rootId: row.rootId,
                    },
                  })
                : yield* host.inputOf(
                    { slot, programId: program.id, input },
                    yield* contextOf(row, sender),
                  );
            if (Result.isFailure(prepared)) {
              yield* cannotStart(program, grant, prepared.failure);
              break;
            }
            yield* begin({
              id: childId,
              version: childVersion,
              input: prepared.success,
              grant,
              parent: { row, slot },
              sender,
              budget,
            });
            break;
          }
          case "xstate.stopChild": {
            // XState hands the actor reference, whose id is the slot, or nothing for a slot it never
            // filled. A child that already ended is gone from the slots.
            const slot = (action.params as { readonly id?: string } | undefined)?.id;
            if (slot !== undefined) yield* stopChildIn(slot);
            break;
          }
          case SEND_ACTION: {
            // A message to a slot whose child has ended is dropped, as XState drops one to a stopped actor.
            const childId = row.children[params["to"] as string];
            if (childId !== undefined)
              yield* post(childId, params["event"] as MachineEvent, {
                senderExecutionId: row.id,
                sender: row.grant.chain,
              });
            break;
          }
          case "xstate.emit": {
            const event = params["event"] as {
              readonly type: string;
              readonly payload: Schema.Json;
            };
            // Callers hear only what the protocol says it emits.
            const emitted = Object.hasOwn(version.protocol.emits, event.type)
              ? checkProtocolValue(version.protocol.emits[event.type], event.payload ?? null)
              : Result.fail("its protocol declares no such event");
            if (Result.isFailure(emitted))
              return yield* new TurnRefused({
                message: `It emitted ${event.type}, which its protocol doesn't take: ${emitted.failure}`,
              });
            yield* record(row.id, "emitted", event.type, event.payload ?? null, null);
            if (row.parentId !== null && row.slot !== null)
              yield* post(
                row.parentId,
                { type: `${row.slot}.${event.type}`, payload: event.payload ?? null },
                { senderExecutionId: row.id },
              );
            break;
          }
          case "xstate.raise": {
            // A raise without a delay was handled inside the step; a delayed one is a timer.
            const delay = params["delay"] as number | undefined;
            if (delay === undefined) break;
            const now = yield* nowMillis;
            yield* post(row.id, params["event"] as MachineEvent, {
              dueAt: now + delay,
              timerId: params["id"] as string,
            });
            break;
          }
          case "xstate.cancel":
            yield* sql`DELETE FROM execution_events WHERE execution_id = ${row.id}
              AND timer_id = ${params["sendId"] as string}`;
            break;
          default: {
            if (host?.perform !== undefined && host.host.effects?.includes(action.type)) {
              raised.push(
                ...(yield* host.perform(
                  action.type,
                  (action.params ?? null) as Schema.Json,
                  yield* contextOf(row, sender),
                )),
              );
              break;
            }
            if (!action.type.startsWith("xstate."))
              return yield* new TurnRefused({
                message: `The chart asks for an effect nobody performs: ${action.type}.`,
              });
          }
        }
      }
      row.snapshot = encodeUnknown(machine.getPersistedSnapshot(next));
      row.turn++;
      if (next.status === "done") {
        const failure = yield* step(() => failureOf(next));
        if (failure !== null)
          return yield* end(row, {
            type: "failed",
            failure: { reason: "failed", message: failure },
          });
        const output = decodeJson((next.output as string | undefined) ?? "null");
        const checked = checkProtocolValue(version.protocol.output, output);
        return yield* Result.isSuccess(checked)
          ? end(row, { type: "done", output })
          : end(row, {
              type: "failed",
              failure: { reason: "invalid_output", message: checked.failure },
            });
      }
      if (next.status === "error")
        return yield* end(row, {
          type: "failed",
          failure: { reason: "failed", message: String(next.error) },
        });
      yield* save(row);
      yield* applyRaised(row, version, raised, sender, budget);
    });

  /**
   * Where a chart stands, from the snapshot its row saved: a row without one, or one that no longer
   * restores, refuses the turn.
   */
  const requireSnapshot = (row: Row, version: ProgramVersion) =>
    Effect.gen(function* () {
      const { snapshot } = row;
      if (snapshot === null)
        return yield* new TurnRefused({ message: "The execution has no snapshot." });
      return yield* Effect.try({
        try: () => restore(machineOf(version), snapshot),
        catch: (error) =>
          new TurnRefused({ message: `The snapshot does not restore: ${String(error)}` }),
      });
    });

  /** What a turn changes on its row, put back when the savepoint the turn ran in rolls back. */
  const copyTurnFields = ({ status, snapshot, children, turn }: Row) => ({
    status,
    snapshot,
    children,
    turn,
  });

  /**
   * Hands the chart, standing at `previous`, an event in the current turn; `unhandled` when no
   * active state takes it.
   */
  const takeEvent = (
    row: Row,
    version: ProgramVersion,
    previous: AnyMachineSnapshot,
    event: MachineEvent,
    sender: ReadonlyArray<Principal> | null,
    budget: Budget,
  ): Effect.Effect<
    Disposition,
    TurnRefused | Superseded | SqlError.SqlError | EffectRefused | Refused
  > =>
    Effect.gen(function* () {
      const machine = machineOf(version);
      // XState's own test of whether a state takes the event: a transition that only emits or sends
      // leaves the snapshot as it was, so comparing snapshots cannot tell.
      const taken = yield* step(() =>
        previous.can(event) ? transition(machine, previous, event) : null,
      );
      if (taken === null) return "unhandled" as const;
      const [next, actions] = taken;
      if (sender !== null)
        yield* record(
          row.id,
          "received",
          event.type,
          keepsPayloads(version) ? ((event["payload"] ?? null) as Schema.Json) : null,
          sender,
        );
      yield* apply(row, version, machine, next, actions, sender, budget);
      return "applied" as const;
    });

  /**
   * The events the host's effects raised, in order, each in a savepoint: one an effect refuses
   * leaves the turn as it stood before it, and the effect that raised it keeps its own work.
   */
  const applyRaised = (
    row: Row,
    version: ProgramVersion,
    raised: ReadonlyArray<RaisedEvent>,
    sender: ReadonlyArray<Principal> | null,
    budget: Budget,
  ): Effect.Effect<void, TurnRefused | Superseded | SqlError.SqlError | Refused> =>
    Effect.gen(function* () {
      for (const event of raised) {
        if (row.status !== "running") return;
        budget.raised++;
        if (budget.raised > MAX_RAISED_PER_TURN)
          return yield* new TurnRefused({
            message: `A turn may raise at most ${MAX_RAISED_PER_TURN} events.`,
          });
        const kept = copyTurnFields(row);
        const raisedFor = event.sender === undefined ? sender : event.sender;
        yield* takeEvent(
          row,
          version,
          yield* requireSnapshot(row, version),
          { type: event.type, payload: event.payload },
          raisedFor,
          budget,
        ).pipe(
          sql.withTransaction,
          Effect.catchTags({
            EffectRefused: (refused) =>
              Effect.gen(function* () {
                Object.assign(row, kept);
                // Its name and the host's reason, never its payload.
                yield* record(
                  row.id,
                  "refused",
                  event.type,
                  { message: messageOf(refused) },
                  raisedFor,
                );
              }),
          }),
        );
      }
    });

  type Ending =
    | { readonly type: "done"; readonly output: Schema.Json }
    | { readonly type: "failed"; readonly failure: Failure };

  /** How an execution ends once someone in the chain it acts for may no longer run it. */
  const revoked: Ending = {
    type: "failed",
    failure: {
      reason: "authority_revoked",
      message: "This run no longer acts for anyone who may do this.",
    },
  };

  /** The execution ended by itself: what it holds is stopped, and its parent hears XState's own event. */
  const end = (
    row: Row,
    ending: Ending,
  ): Effect.Effect<void, TurnRefused | SqlError.SqlError | Refused> =>
    Effect.gen(function* () {
      for (const childId of Object.values(row.children)) yield* stopExecution(childId, null);
      row.children = {};
      row.status = ending.type === "done" ? "done" : "failed";
      const now = yield* nowIso;
      yield* sql`DELETE FROM execution_events WHERE execution_id = ${row.id}`;
      yield* sql`DELETE FROM execution_jobs WHERE execution_id = ${row.id}`;
      // Its job may have held a place in a queue that another job waits for.
      yield* sql.afterCommit(wake);
      yield* sql`UPDATE executions SET status = ${row.status}, snapshot = ${row.snapshot},
          children = '{}', turn = ${row.turn},
          output = ${ending.type === "done" ? encodeJson(ending.output) : null},
          failure = ${ending.type === "failed" ? encodeUnknown(ending.failure) : null},
          updated_at = ${now}, ended_at = ${now}
        WHERE id = ${row.id}`;
      yield* record(
        row.id,
        "ended",
        row.status,
        ending.type === "done" ? ending.output : ending.failure,
        null,
      );
      yield* settleExecution(row, row.status);
      yield* changed(row);
      if (row.parentId !== null && row.slot !== null)
        yield* post(
          row.parentId,
          ending.type === "done"
            ? { type: doneType(row.slot), output: ending.output }
            : { type: errorType(row.slot), error: ending.failure },
          { senderExecutionId: row.id },
        );
    });

  /** Its host or worker settles what the execution's end means for them, such as its chat. */
  const settleExecution = (
    row: Pick<Row, "id" | "programId" | "version" | "grant" | "input" | "rootId" | "parentId">,
    status: ExecutionStatus,
  ) =>
    Effect.gen(function* () {
      const version = yield* versionOf(row.programId, row.version);
      const kind = version.implementation.kind;
      const settle = isChartKind(kind) ? hosts.get(kind)?.settle : workers.get(kind)?.settle;
      if (settle !== undefined) yield* settle(leafOf(row, version), status);
    });

  /**
   * Stops an execution and everything under it; a stopped execution says nothing to its parent. A
   * small tree stops in this transaction. In a large one, the execution and everything live under
   * it close at once: they take no event but the batches', no worker claims or works them and they
   * start nothing, while their tree stops a batch per turn. `actor` is who stopped it; null when its
   * chart did.
   */
  const stopExecution = (
    id: string,
    actor: ReadonlyArray<Principal> | null,
  ): Effect.Effect<void, TurnRefused | SqlError.SqlError | Refused> =>
    Effect.gen(function* () {
      const row = yield* readRow(id, true);
      if (row === null || (row.status !== "running" && row.status !== "closing")) return;
      const descendants = yield* liveDescendants(id, STOP_BATCH + 1);
      if (descendants.length <= STOP_BATCH) {
        yield* markStopped([...descendants, id], actor);
        return;
      }
      // An execution that ends while this waits for its lock keeps its end: the status is checked
      // again once the lock is held.
      const closed = yield* sql<{ readonly id: string; readonly format: number }>`
        WITH RECURSIVE tree(id) AS (
          SELECT ${id}::text
          UNION ALL
          SELECT e.id FROM executions e JOIN tree t ON e.parent_id = t.id
          WHERE e.status IN ('running', 'closing')),
        closed AS (UPDATE executions SET status = 'closing'
          WHERE id IN (SELECT id FROM tree) AND status IN ('running', 'closing')
          RETURNING id, format),
        emptied AS (DELETE FROM execution_events WHERE execution_id IN (SELECT id FROM closed))
        SELECT id, format FROM closed`;
      for (const { format } of closed) yield* requireKnownFormat(format);
      // A closed leaf's run could write nothing more: it ends now, as a stopped one does.
      for (const leaf of closed) yield* sql.afterCommit(interruptLocal(leaf.id));
      yield* post(id, { type: CLOSE }, { sender: actor });
      yield* changed(row);
    });

  /**
   * What still lives under an execution, deepest first: a batch taken in this order holds every
   * descendant of what it stops, so no stop leaves a live execution under a stopped one.
   */
  const liveDescendants = (id: string, limit: number) =>
    sql<{ readonly id: string }>`WITH RECURSIVE tree(id, depth) AS (
        SELECT id, 1 FROM executions WHERE parent_id = ${id} AND status IN ('running', 'closing')
        UNION ALL
        SELECT e.id, t.depth + 1 FROM executions e JOIN tree t ON e.parent_id = t.id
        WHERE e.status IN ('running', 'closing')
      ) SELECT id FROM tree ORDER BY depth DESC LIMIT ${limit}`.pipe(
      Effect.map((rows) => rows.map((row) => row.id)),
    );

  const markStopped = (ids: ReadonlyArray<string>, actor: ReadonlyArray<Principal> | null) =>
    Effect.gen(function* () {
      if (ids.length === 0) return;
      const now = yield* nowIso;
      const stopped = yield* sql<RawRow>`UPDATE executions SET status = 'stopped', children = '{}',
          updated_at = ${now}, ended_at = ${now}
        WHERE id IN ${sql.in(ids)} AND status IN ('running', 'closing')
        RETURNING ${rowColumns}`;
      yield* sql`DELETE FROM execution_events WHERE execution_id IN ${sql.in(ids)}`;
      yield* sql`DELETE FROM execution_jobs WHERE execution_id IN ${sql.in(ids)}`;
      yield* sql.afterCommit(wake);
      for (const raw of stopped) {
        const row = yield* toRow(raw);
        // A leaf this process works stops now, not at its next renewal, and before its worker's own
        // steps after the commit, such as stopping what it started on the runner.
        yield* sql.afterCommit(interruptLocal(row.id));
        yield* record(row.id, "ended", "stopped", null, actor);
        yield* settleExecution(row, "stopped");
        yield* changed(row);
      }
    });

  /** One batch of a closing tree; the last batch stops the execution itself. */
  const closeBatch = (row: Row, actor: ReadonlyArray<Principal> | null) =>
    Effect.gen(function* () {
      const descendants = yield* liveDescendants(row.id, STOP_BATCH + 1);
      if (descendants.length > STOP_BATCH) {
        yield* markStopped(descendants.slice(0, STOP_BATCH), actor);
        yield* post(row.id, { type: CLOSE }, { sender: actor });
        return;
      }
      yield* markStopped([...descendants, row.id], actor);
    });

  // ---------------------------------------------------------------------------------------------
  // Turns

  /** The event a turn took, as recording its failure needs it. */
  type Taken = {
    readonly id: string;
    readonly executionId: string;
    readonly type: string;
    readonly attempts: number;
  };

  /**
   * Whether a chart started the execution as its child: only that chart stops it, and a child that
   * is a chart itself takes its events only from it.
   */
  const hasChartParent = ({ parentId }: { readonly parentId: string | null }) =>
    parentId === null
      ? Effect.succeed(false)
      : Effect.map(
          sql<{ readonly kind: ProgramKind }>`SELECT p.kind FROM executions e
            JOIN programs p ON p.id = e.program_id WHERE e.id = ${parentId}`,
          ([parent]) => parent !== undefined && isChartKind(parent.kind),
        );

  /** Applies one event to a running execution, inside the current transaction. */
  const deliver = (
    row: Row,
    event: MachineEvent,
    senderExecutionId: string | null,
    sender: ReadonlyArray<Principal> | null,
  ) =>
    Effect.gen(function* () {
      if (row.status === "closing") {
        if (event.type === CLOSE) yield* closeBatch(row, sender);
        return "unhandled" as const;
      }
      if (row.status !== "running" || event.type === CLOSE) return "unhandled" as const;
      // An event from a child is heard only while the child still fills its slot: a later child in
      // the same slot is never mistaken for an earlier one.
      if (senderExecutionId !== null && senderExecutionId !== row.parentId) {
        const slot = Object.entries(row.children).find(
          ([, childId]) => childId === senderExecutionId,
        )?.[0];
        if (slot === undefined) return "unhandled" as const;
        if (isEndEvent(event.type)) {
          const { [slot]: _, ...rest } = row.children;
          row.children = rest;
        }
      }
      const version = yield* versionOf(row.programId, row.version);
      if (!(yield* authority.isStanding(row.grant))) {
        yield* end(row, revoked);
        return "applied" as const;
      }
      if (!isChartKind(version.implementation.kind)) {
        // Nothing else saves a leaf's row: a child's end frees its slot here, so a long
        // conversation's row doesn't keep every automation it ever started.
        if (isEndEvent(event.type)) yield* save(row);
        const worker = workers.get(version.implementation.kind);
        if (worker?.deliver === undefined) return "unhandled" as const;
        const payload = (event["payload"] ?? null) as Schema.Json;
        // A withdrawn claim's work stops before the worker's own steps after the commit. Only the
        // claim this process holds now, not one a later event makes.
        let isWithdrawn = false;
        const local = running.get(row.id);
        if (local !== undefined)
          yield* sql.afterCommit(
            Effect.suspend(() =>
              isWithdrawn ? Fiber.interrupt(local.fiber).pipe(Effect.asVoid) : Effect.void,
            ),
          );
        const delivery = yield* worker.deliver(
          leafOf(row, version),
          { type: event.type, payload },
          yield* contextOf(row, sender),
        );
        yield* record(row.id, "received", event.type, payload, sender);
        if (delivery === "work") {
          const now = yield* nowMillis;
          yield* sql`UPDATE execution_jobs SET available_at = COALESCE(available_at, ${now})
            WHERE execution_id = ${row.id}`;
          yield* sql.afterCommit(wake);
        } else if (delivery === "withdraw") {
          isWithdrawn = true;
          yield* sql`UPDATE execution_jobs SET lease_owner = NULL, lease_expires_at = NULL,
              token_hash = NULL, available_at = NULL
            WHERE execution_id = ${row.id}`;
        }
        return "applied" as const;
      }
      const previous = yield* requireSnapshot(row, version);
      const eventTurn = takeEvent(row, version, previous, event, sender, { starts: 0, raised: 0 });
      if (!(yield* hasChartParent(row))) return yield* eventTurn;
      // A chart's child that refuses an event fails, as its first turn would and as XState fails a
      // child whose transition throws: its chart hears it and decides what follows, where a parked
      // event would hold the child for good. Nothing the refused turn did is kept. A snapshot that
      // no longer restores parks the event (above): the child did nothing wrong.
      const kept = copyTurnFields(row);
      const fail = (message: string) =>
        Effect.gen(function* () {
          Object.assign(row, kept);
          // The turn's own records rolled back: its history still names the event that failed it,
          // without its payload, as for a refused raised event.
          yield* record(row.id, "refused", event.type, { message }, sender);
          yield* end(row, { type: "failed", failure: { reason: "failed", message } });
          return "applied" as const;
        });
      return yield* eventTurn.pipe(
        sql.withTransaction,
        Effect.catchTags({
          TurnRefused: ({ message }) => fail(message),
          EffectRefused: (refused) => fail(messageOf(refused)),
        }),
      );
    });

  /** Takes an event out of its mailbox, under its execution's lock; null when it is gone already. */
  const takeQueued = (id: string) =>
    Effect.map(
      sql<{
        readonly event: string;
        readonly senderExecutionId: string | null;
        readonly sender: string | null;
        readonly attempts: number;
      }>`DELETE FROM execution_events WHERE id = ${id}
        RETURNING event, sender_execution_id AS "senderExecutionId", sender, attempts`,
      ([taken]) => taken ?? null,
    );

  /** An event that no longer reads, as after a deploy that changed its shape, is parked at once. */
  const decodeQueued = (taken: { readonly event: string; readonly sender: string | null }) =>
    Effect.try({
      try: () => ({
        event: decodeUnknown(taken.event) as MachineEvent,
        sender: taken.sender === null ? null : decodeChain(taken.sender),
      }),
      catch: (error) => new TurnRefused({ message: `The event no longer reads: ${String(error)}` }),
    });

  /**
   * Applies what an execution's mailbox holds before a caller's command or its stop by its chart,
   * in the order the dispatcher would: an event waiting for its retry first, then the events due as
   * they came, so the command never overtakes what reached the execution first, such as a child's
   * end. A parked event refuses at once. A queued one the chart refuses refuses too, after the
   * events before it, each taken in a savepoint; when a chart holds the execution, it fails the
   * execution instead.
   */
  const applyQueued = (row: Row) =>
    Effect.gen(function* () {
      const now = yield* nowMillis;
      const queued = yield* sql<{ readonly id: string; readonly isParked: boolean }>`SELECT id,
          parked_at IS NOT NULL AS "isParked"
        FROM execution_events WHERE execution_id = ${row.id}
          AND (parked_at IS NOT NULL OR due_at <= ${now} OR attempts > 0)
        ORDER BY attempts = 0, id`;
      if (queued.some((event) => event.isParked)) return yield* new Refused({ reason: "parked" });
      for (const { id } of queued) {
        if (row.status !== "running") return;
        const taken = yield* takeQueued(id);
        if (taken === null) continue;
        const { event, sender } = yield* decodeQueued(taken);
        yield* deliver(row, event, taken.senderExecutionId, sender).pipe(sql.withTransaction);
      }
    }).pipe(
      Effect.catchTags({
        TurnRefused: () => Effect.fail(new Refused({ reason: "parked" })),
        EffectRefused: () => Effect.fail(new Refused({ reason: "parked" })),
      }),
    );

  let taking: Taken | null = null;

  /**
   * Takes the oldest due event at the head of any mailbox, and applies it. An event waits behind an
   * earlier one of its execution that is due; a timer not yet due holds nothing back. An event whose
   * turn failed heads its whole mailbox until it is applied or parked, so nothing overtakes it while
   * it waits for its retry, such as a deadline's timer that falls due meanwhile, after a child's end
   * that met it failed its turn; a parked event holds its whole mailbox. The execution is locked
   * before its event is taken, as every writer locks them; one a command holds is skipped for now.
   */
  const turn = transact(
    Effect.gen(function* () {
      const now = yield* nowMillis;
      const [head] = yield* sql<{ readonly id: string; readonly executionId: string }>`SELECT e.id,
          e.execution_id AS "executionId"
        FROM execution_events e JOIN executions x ON x.id = e.execution_id
        WHERE e.parked_at IS NULL AND e.due_at <= ${now}
          AND NOT EXISTS (SELECT 1 FROM execution_events f WHERE f.execution_id = e.execution_id
            AND (f.parked_at IS NOT NULL OR (f.attempts > 0 AND (e.attempts = 0 OR f.id < e.id))
              OR (e.attempts = 0 AND f.id < e.id AND f.due_at <= ${now})))
        ORDER BY e.due_at, e.id LIMIT 1 FOR NO KEY UPDATE OF x SKIP LOCKED`;
      if (head === undefined) return false;
      // A command may have applied it meanwhile.
      const taken = yield* takeQueued(head.id);
      if (taken === null) return true;
      taking = {
        id: head.id,
        executionId: head.executionId,
        type: typeOfEvent(taken.event),
        attempts: taken.attempts,
      };
      const { event, sender } = yield* decodeQueued(taken);
      const row = yield* readRow(head.executionId, true);
      if (row !== null) yield* deliver(row, event, taken.senderExecutionId, sender);
      return true;
    }),
  );

  /** A failed turn rolled back; its event is tried again later, or parked when retrying cannot help. */
  const recordFailure = (taken: Taken, cause: Cause.Cause<unknown>) =>
    Effect.gen(function* () {
      // Trying again cannot change a refusal: it waits for someone at once.
      const refusal = Cause.findErrorOption(cause).pipe(
        Option.flatMap((error) =>
          isTurnRefused(error)
            ? Option.some(error.message)
            : isEffectRefused(error)
              ? Option.some(messageOf(error))
              : Option.none(),
        ),
      );
      const attempts = taken.attempts + 1;
      const isParked = Option.isSome(refusal) || attempts >= MAX_ATTEMPTS;
      const message = Option.isSome(refusal) ? refusal.value : Cause.pretty(cause).slice(0, 2000);
      const now = yield* nowMillis;
      const nowText = yield* nowIso;
      const backoff = Math.min(60_000, 500 * 2 ** attempts);
      yield* transact(
        Effect.gen(function* () {
          const [event] = yield* sql<{ readonly rootId: string }>`UPDATE execution_events ev
            SET attempts = ${attempts}, last_error = ${message},
              due_at = ${isParked ? now : now + backoff}, parked_at = ${isParked ? nowText : null}
            FROM executions e WHERE ev.id = ${taken.id} AND e.id = ev.execution_id
            RETURNING e.root_id AS "rootId"`;
          if (isParked && event !== undefined) {
            yield* record(
              taken.executionId,
              "parked",
              taken.type,
              { error: message, attempts },
              null,
            );
            yield* changed({ id: taken.executionId, rootId: event.rootId });
          }
        }),
      );
      yield* Effect.logWarning(
        isParked ? "Parked an event no turn could apply" : "A turn failed; it will be tried again",
        { executionId: taken.executionId, event: taken.type, attempts, message },
      );
    });

  /**
   * Runs due turns, at most TURNS_PER_ROUND, so the claims after them run even while charts keep
   * posting events already due. True when it took any.
   */
  const drainTurns = Effect.gen(function* () {
    for (let turns = 0; turns < TURNS_PER_ROUND; turns++) {
      taking = null;
      const exit = yield* Effect.exit(turn);
      if (exit._tag === "Success") {
        if (!exit.value) return turns > 0;
        continue;
      }
      const failed = taking as Taken | null;
      // Before any event was taken (the database, a takeover) or as the dispatcher stops, the turn
      // rolled back and counts as no attempt: the dispatcher decides what follows.
      if (failed === null || Cause.hasInterruptsOnly(exit.cause))
        return yield* Effect.failCause(exit.cause);
      yield* recordFailure(failed, exit.cause);
    }
    return true;
  });

  // ---------------------------------------------------------------------------------------------
  // Leaves

  type Claimed = {
    readonly executionId: string;
    readonly attempts: number;
    readonly isResumed: boolean;
    readonly effect: "idempotent" | "non_idempotent";
    /** Null when the claim took over: the token stays its predecessor's. */
    readonly token: string | null;
  };

  /** The leaves this process works, by execution, with the claim each works under. */
  const running = new Map<
    string,
    { readonly claim: Claimed; readonly fiber: Fiber.Fiber<void, never> }
  >();
  /**
   * Interrupts the leaf this process works for an execution at once, without waiting for it to wind
   * down: a slow worker's finalizer would hold up the fiber that committed the stop, which for a
   * turn is the dispatcher's.
   */
  const interruptLocal = (executionId: string) =>
    Effect.suspend(() => {
      const local = running.get(executionId);
      return local === undefined
        ? Effect.void
        : Effect.forkDetach(Fiber.interrupt(local.fiber), { startImmediately: true }).pipe(
            Effect.asVoid,
          );
    });

  /** The leaf kinds this process works. */
  const workedKinds = () =>
    [...workers.entries()].filter(([, worker]) => worker.run !== undefined).map(([kind]) => kind);

  /**
   * Claims one leaf a registered worker can run, honouring its queue's limit: one that is
   * available, or one whose claim ran out. The claim takes what was pending and issues a token,
   * unless it takes over: work its predecessor started may still be running with that one's. A
   * leaf of a closing tree waits for its stop, and one a newer T45 wrote for a server that knows
   * its format.
   */
  const claim = transact(
    Effect.gen(function* () {
      const kinds = workedKinds();
      if (kinds.length === 0) return null;
      const now = yield* nowMillis;
      const token = yield* random.uuidV4();
      const tokenHash = yield* hashOfToken(token);
      const [claimed] = yield* sql<{
        readonly executionId: string;
        readonly attempts: number;
        readonly wasClaimed: boolean;
        readonly effect: "idempotent" | "non_idempotent";
        readonly rootId: string;
        readonly hasQueue: boolean;
      }>`WITH candidate AS (
          SELECT j.execution_id, (j.lease_owner IS NOT NULL) AS was_claimed FROM execution_jobs j
          JOIN executions e ON e.id = j.execution_id AND e.status = 'running'
            AND e.format = ${PROGRAM_FORMAT}
          WHERE j.kind IN ${sql.in(kinds)} AND j.uncertain_since IS NULL
            AND ((j.lease_owner IS NULL AND j.available_at <= ${now})
              OR (j.lease_owner IS NOT NULL AND j.lease_expires_at < ${now}))
            AND (j.queue IS NULL OR (SELECT count(*) FROM execution_jobs q WHERE q.queue = j.queue
              AND q.lease_owner IS NOT NULL AND q.lease_expires_at >= ${now}) < j.queue_limit)
          ORDER BY COALESCE(j.available_at, j.lease_expires_at), j.created_at
          FOR UPDATE OF j SKIP LOCKED LIMIT 1)
        UPDATE execution_jobs j SET lease_owner = ${owner}, lease_expires_at = ${now + LEASE_MS},
          available_at = NULL, attempts = j.attempts + 1,
          token_hash = CASE WHEN candidate.was_claimed THEN j.token_hash ELSE ${tokenHash} END
        FROM candidate WHERE j.execution_id = candidate.execution_id
        RETURNING j.execution_id AS "executionId", j.attempts, candidate.was_claimed AS "wasClaimed", j.effect,
          (SELECT e.root_id FROM executions e WHERE e.id = j.execution_id) AS "rootId",
          j.queue IS NOT NULL AS "hasQueue"`;
      if (claimed === undefined) return null;
      // It no longer waits in its queue.
      if (claimed.hasQueue) yield* changed({ id: claimed.executionId, rootId: claimed.rootId });
      return {
        executionId: claimed.executionId,
        attempts: claimed.attempts,
        isResumed: claimed.wasClaimed,
        effect: claimed.effect,
        token: claimed.wasClaimed ? null : token,
      } satisfies Claimed;
    }),
  );

  /** Runs `effect` in a runtime transaction while this process's claim `attempt` still holds the leaf. */
  const whileHeld =
    (executionId: string, attempt: number) =>
    <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E | LeafLost, R> =>
      Effect.gen(function* () {
        yield* fence;
        const [held] = yield* sql`SELECT 1 FROM executions e
          JOIN execution_jobs j ON j.execution_id = e.id
          WHERE e.id = ${executionId} AND e.status = 'running' AND j.lease_owner = ${owner}
            AND j.attempts = ${attempt}
          FOR SHARE OF e`;
        return held === undefined ? Option.none<A>() : Option.some(yield* effect);
      }).pipe(
        sql.withTransaction,
        Effect.catchIf(
          (error): error is Superseded | SqlError.SqlError =>
            isSuperseded(error) || SqlError.isSqlError(error),
          (error) => (isSuperseded(error) ? Effect.succeed(Option.none<A>()) : Effect.die(error)),
        ),
        Effect.flatMap((written) =>
          Effect.fromOption(written).pipe(Effect.mapError(() => new LeafLost())),
        ),
      );

  /**
   * The leaf has nothing to do until an event arrives: its claim and token end, and it waits. An
   * event that came while it worked made it available already, so it is claimed again at once.
   */
  const idleLeaf = (executionId: string) =>
    transact(
      Effect.gen(function* () {
        yield* sql`UPDATE execution_jobs SET lease_owner = NULL, lease_expires_at = NULL, token_hash = NULL
          WHERE execution_id = ${executionId} AND lease_owner = ${owner}`;
        yield* sql.afterCommit(wake);
      }),
    );

  /** Ends a leaf this process holds: nothing happens if it was stopped or taken over meanwhile. */
  const endLeaf = (executionId: string, ending: Ending) =>
    transact(
      Effect.gen(function* () {
        // The execution before its job, as a stop locks them: the other order deadlocks with it.
        const row = yield* readRow(executionId, true);
        if (row === null || row.status !== "running") return;
        const removed = yield* sql`DELETE FROM execution_jobs WHERE execution_id = ${executionId}
          AND lease_owner = ${owner} RETURNING execution_id`;
        if (removed.length === 0) return;
        const version = yield* versionOf(row.programId, row.version);
        if (ending.type === "done") {
          const checked = checkProtocolValue(version.protocol.output, ending.output);
          if (Result.isFailure(checked))
            return yield* end(row, {
              type: "failed",
              failure: { reason: "invalid_output", message: checked.failure },
            });
        }
        yield* end(row, ending);
      }),
    );

  /** Tells the leaf's worker its outcome became uncertain, or no longer is. */
  const tellUncertain = (executionId: string, isUncertain: boolean) =>
    Effect.gen(function* () {
      const row = yield* readRow(executionId, false);
      if (row === null) return;
      const version = yield* versionOf(row.programId, row.version);
      const uncertain = workers.get(version.implementation.kind)?.uncertain;
      if (uncertain !== undefined) yield* uncertain(leafOf(row, version), isUncertain);
    });

  /** Whether the leaf's chart takes its uncertainty itself, by the slot's `onUncertain`. */
  const isUncertaintyRouted = (row: Pick<Row, "parentId" | "slot">) =>
    Effect.gen(function* () {
      if (row.parentId === null || row.slot === null) return false;
      const parent = yield* readRow(row.parentId, false);
      if (parent === null) return false;
      const { implementation } = yield* versionOf(parent.programId, parent.version);
      return "chart" in implementation && routesUncertainty(implementation.chart, row.slot);
    });

  /**
   * The worker was lost and the work may have happened. A chart that takes its child's uncertainty
   * hears it fail as `uncertain` and decides what follows; for any other, nothing reaches the chart
   * until someone reconciles it.
   */
  const markUncertain = (row: Row) =>
    Effect.gen(function* () {
      if (yield* isUncertaintyRouted(row))
        return yield* endLeaf(row.id, {
          type: "failed",
          failure: {
            reason: "uncertain",
            message: "This run lost its worker, and what it was doing may have happened.",
          },
        });
      yield* transact(
        Effect.gen(function* () {
          const now = yield* nowIso;
          const [marked] = yield* sql<{ readonly rootId: string }>`UPDATE execution_jobs j
            SET uncertain_since = ${now}, lease_owner = NULL, lease_expires_at = NULL,
              token_hash = NULL
            FROM executions e
            WHERE j.execution_id = ${row.id} AND j.lease_owner = ${owner}
              AND e.id = j.execution_id AND e.status = 'running'
            RETURNING e.root_id AS "rootId"`;
          if (marked === undefined) return;
          yield* sql.afterCommit(wake);
          yield* record(row.id, "uncertain", "uncertain", null, null);
          yield* tellUncertain(row.id, true);
          yield* changed({ id: row.id, rootId: marked.rootId });
        }),
      );
    });

  /** A new token for the claim this process holds on the leaf; the old one is void. */
  const issueToken = (executionId: string) =>
    transact(
      Effect.gen(function* () {
        const token = yield* random.uuidV4();
        const issued =
          yield* sql`UPDATE execution_jobs SET token_hash = ${yield* hashOfToken(token)}
          WHERE execution_id = ${executionId} AND lease_owner = ${owner} RETURNING execution_id`;
        // The claim is gone, and its work with it.
        if (issued.length === 0) return yield* Effect.interrupt;
        return token;
      }),
    ).pipe(Effect.catchTags({ RuntimeSuperseded: () => Effect.interrupt, SqlError: Effect.die }));

  /**
   * Keeps a claim alive while the run still acts for someone who may do it: `released` once the
   * leaf is stopped or someone else holds it, `revoked` once its chain no longer stands.
   */
  const renew = (executionId: string, grant: Grant) =>
    transact(
      Effect.gen(function* () {
        const now = yield* nowMillis;
        const renewed = yield* sql`UPDATE execution_jobs SET lease_expires_at = ${now + LEASE_MS}
          WHERE execution_id = ${executionId} AND lease_owner = ${owner} RETURNING execution_id`;
        if (renewed.length === 0) return "released" as const;
        return (yield* authority.isStanding(grant)) ? ("renewed" as const) : ("revoked" as const);
      }),
    );

  const work = (claimed: Claimed) =>
    Effect.gen(function* () {
      const row = yield* readRow(claimed.executionId, false);
      if (row === null) return;
      const version = yield* versionOf(row.programId, row.version);
      const worker = workers.get(version.implementation.kind);
      if (worker === undefined) return;
      if (!(yield* authority.isStanding(row.grant))) return yield* endLeaf(row.id, revoked);
      const key = yield* digest.digestHex(Digest.sha256, new TextEncoder().encode(row.id));
      const token =
        claimed.token === null
          ? yield* Effect.cached(issueToken(row.id))
          : Effect.succeed(claimed.token);
      const leaf = (isResumed: boolean): LeafRun => ({
        executionId: row.id,
        version,
        input: row.input,
        grant: row.grant,
        attempt: claimed.attempts,
        key,
        isResumed,
        token,
        whileHeld: whileHeld(row.id, claimed.attempts),
      });
      const holding = Effect.gen(function* () {
        while (true) {
          yield* Effect.sleep(Duration.millis(RENEW_EVERY_MS));
          const renewal = yield* renew(row.id, row.grant);
          if (renewal !== "renewed") return { type: renewal };
        }
      });
      // The run races its claim: when the claim goes (stopped, taken over) or its chain no longer
      // stands, the run is interrupted.
      const runHeld = (isResumed: boolean) =>
        Effect.raceFirst(worker.run(leaf(isResumed)), holding);
      let settled = yield* runHeld(claimed.isResumed);
      if (settled.type === "lost") {
        if (claimed.effect === "non_idempotent") return yield* markUncertain(row);
        settled = yield* runHeld(false);
      }
      switch (settled.type) {
        case "idle":
          return yield* idleLeaf(row.id);
        case "done":
          return yield* endLeaf(row.id, { type: "done", output: settled.output });
        case "failed":
          return yield* endLeaf(row.id, {
            type: "failed",
            failure: { reason: "failed", message: settled.message },
          });
        case "revoked":
          return yield* endLeaf(row.id, revoked);
      }
      // Lost again, or released: the claim went, and the work with it.
    });

  /** Claims and starts every leaf it can; each runs in its own fiber. */
  const claimLeaves = Effect.gen(function* () {
    let didWork = false;
    while (true) {
      const claimed = yield* claim;
      if (claimed === null) return didWork;
      didWork = true;
      const fiber = yield* Effect.forkDetach(
        work(claimed).pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause) ||
            Cause.findErrorOption(cause).pipe(Option.exists(isSuperseded))
              ? Effect.void
              : Effect.logError("A leaf's worker failed", {
                  executionId: claimed.executionId,
                  cause,
                }),
          ),
          Effect.ensuring(
            Effect.sync(() => {
              if (running.get(claimed.executionId)?.claim === claimed)
                running.delete(claimed.executionId);
            }),
          ),
        ),
      );
      running.set(claimed.executionId, { claim: claimed, fiber });
    }
  });

  // ---------------------------------------------------------------------------------------------
  // The dispatcher

  /**
   * When the dispatcher next has something to do: a timer, a retry, a claim running out. It counts
   * only what a turn or a claim would take then, so a mailbox held by a parked event or by a failed
   * one waiting for its retry, or a job waiting for its queue, can't make the dispatcher spin.
   */
  const nextWakeAt = Effect.gen(function* () {
    const kinds = workedKinds();
    const now = yield* nowMillis;
    const [row] = yield* sql<{ readonly at: string | null }>`SELECT LEAST(
        (SELECT MIN(e.due_at) FROM execution_events e WHERE e.parked_at IS NULL
          AND NOT EXISTS (SELECT 1 FROM execution_events f WHERE f.execution_id = e.execution_id
            AND (f.parked_at IS NOT NULL OR (f.attempts > 0 AND (e.attempts = 0 OR f.id < e.id))))),
        ${
          kinds.length === 0
            ? sql`NULL`
            : sql`(SELECT MIN(CASE WHEN j.lease_owner IS NULL THEN j.available_at ELSE j.lease_expires_at END)
          FROM execution_jobs j JOIN executions x ON x.id = j.execution_id AND x.status = 'running'
            AND x.format = ${PROGRAM_FORMAT}
          WHERE j.kind IN ${sql.in(kinds)} AND j.uncertain_since IS NULL
            AND (j.lease_owner IS NOT NULL OR j.queue IS NULL
              OR (SELECT count(*) FROM execution_jobs q WHERE q.queue = j.queue
                AND q.lease_owner IS NOT NULL AND q.lease_expires_at >= ${now}) < j.queue_limit))`
        }) AS at`;
    return row?.at === null || row?.at === undefined ? null : Number(row.at);
  });

  let receiptsPrunedAt = 0;
  /** Drops receipts no retry will ask for any more, at most once an hour. */
  const pruneReceipts = Effect.gen(function* () {
    const now = yield* nowMillis;
    if (now - receiptsPrunedAt < RECEIPT_PRUNE_EVERY_MS) return;
    const before = DateTime.formatIso(DateTime.makeUnsafe(now - RECEIPT_TTL_MS));
    yield* transact(sql`DELETE FROM execution_receipts WHERE created_at < ${before}`);
    receiptsPrunedAt = now;
  });

  /** Turns, then claims; then, if neither found work, a sleep until the next due time or a wakeup. */
  const round = Effect.gen(function* () {
    if (epoch === null) yield* claimOwnership;
    yield* pruneReceipts;
    const didTurn = yield* drainTurns;
    const didClaim = yield* claimLeaves;
    if (didTurn || didClaim) return;
    const now = yield* nowMillis;
    const next = yield* nextWakeAt;
    const wait = Math.max(0, Math.min(IDLE_CHECK_MS, next === null ? IDLE_CHECK_MS : next - now));
    if (next !== null) yield* wakeups.wakeBy(DateTime.makeUnsafe(next));
    yield* Queue.take(signal).pipe(Effect.timeoutOption(Duration.millis(wait)));
  });

  /**
   * Claims the runtime, then runs rounds until another process takes it over. A round that fails,
   * as on a database restart, is logged and run again shortly: nothing would start a dispatcher
   * that ended.
   */
  const dispatch = Effect.gen(function* () {
    while (true) {
      const exit = yield* Effect.exit(round);
      if (exit._tag === "Success") continue;
      if (Cause.hasInterruptsOnly(exit.cause)) return yield* Effect.interrupt;
      if (Cause.findErrorOption(exit.cause).pipe(Option.exists(isSuperseded))) {
        for (const local of running.values()) yield* Fiber.interrupt(local.fiber);
        return yield* Effect.logWarning(
          "Another process took over the runtime; this one stopped writing",
        );
      }
      yield* Effect.logError("The dispatcher failed; it runs again shortly", exit.cause);
      yield* Effect.sleep(Duration.millis(ROUND_RETRY_MS));
    }
  });

  // ---------------------------------------------------------------------------------------------
  // Commands

  /** Runs a caller's command once per command id: a repeat answers what the first did. */
  const once = <A>(
    receipt: {
      readonly caller: string;
      readonly commandId: string | undefined;
      readonly request: unknown;
    },
    command: Effect.Effect<
      A,
      Refused | TurnRefused | Superseded | SqlError.SqlError | EffectRefused
    >,
  ): Effect.Effect<A, Refused | EffectRefused> =>
    transact(
      Effect.gen(function* () {
        const digest = yield* digestOf(receipt.request);
        if (receipt.commandId !== undefined) {
          const [seen] = yield* sql<{ readonly digest: string; readonly response: string }>`
            SELECT digest, response FROM execution_receipts
            WHERE caller = ${receipt.caller} AND command_id = ${receipt.commandId}`;
          if (seen !== undefined) {
            if (seen.digest !== digest) return yield* new Refused({ reason: "command_reused" });
            return decodeUnknown(seen.response) as A;
          }
        }
        const response = yield* command;
        if (receipt.commandId !== undefined) {
          const now = yield* nowIso;
          yield* sql`INSERT INTO execution_receipts (caller, command_id, digest, response, created_at)
            VALUES (${receipt.caller}, ${receipt.commandId}, ${digest},
              ${encodeUnknown(response ?? null)}, ${now})`;
        }
        return response;
      }),
    ).pipe(
      Effect.catchTags({
        TurnRefused: (refused) =>
          Effect.fail(new Refused({ reason: "turn_refused", detail: refused.message })),
        SqlError: Effect.die,
        RuntimeSuperseded: Effect.die,
      }),
    );

  const callerOf = (chain: ReadonlyArray<Principal>) =>
    chain.map((principal) => `${principal.kind}:${principal.id}`).join(">");

  /**
   * An execution as callers see it; null when there is none, or when a newer T45 wrote it in a
   * format this server doesn't know: it is never shown, as it is never run, and its columns are
   * left unread.
   */
  const projection = (id: string) =>
    Effect.gen(function* () {
      const now = yield* nowMillis;
      const [row] = yield* sql<{
        readonly execution: unknown;
        readonly snapshot: string | null;
        readonly parkedEvent: string | null;
      }>`
        SELECT jsonb_build_object(
          'id', e.id, 'programId', e.program_id, 'version', e.version, 'kind', p.kind,
          'rootId', e.root_id, 'parentId', e.parent_id, 'slot', e.slot, 'status', e.status,
          'grant', e.authority::jsonb, 'value', NULL, 'views', '[]'::jsonb,
          'children', e.children::jsonb, 'input', e.input::jsonb, 'output', e.output::jsonb,
          'failure', e.failure::jsonb,
          'parked', CASE WHEN parked.id IS NOT NULL THEN jsonb_build_object(
              'eventId', parked.id::text, 'type', ''::text, 'error', COALESCE(parked.last_error, ''),
              'attempts', parked.attempts, 'parkedAt', parked.parked_at) END,
          'uncertainty', (SELECT jsonb_build_object('since', j.uncertain_since, 'attempts', j.attempts)
            FROM execution_jobs j WHERE j.execution_id = e.id AND j.uncertain_since IS NOT NULL),
          'queued', (SELECT jsonb_build_object('name', j.queue, 'limit', j.queue_limit)
            FROM execution_jobs j WHERE j.execution_id = e.id AND j.lease_owner IS NULL
              AND j.uncertain_since IS NULL AND j.available_at IS NOT NULL
              AND (SELECT count(*) FROM execution_jobs q WHERE q.queue = j.queue
                AND q.lease_owner IS NOT NULL AND q.lease_expires_at >= ${now}) >= j.queue_limit),
          'createdAt', e.created_at, 'endedAt', e.ended_at) AS execution, e.snapshot,
          parked.event AS "parkedEvent"
        FROM executions e JOIN programs p ON p.id = e.program_id
          LEFT JOIN LATERAL (SELECT ev.id, ev.event, ev.last_error, ev.attempts, ev.parked_at
            FROM execution_events ev WHERE ev.execution_id = e.id AND ev.parked_at IS NOT NULL
            ORDER BY ev.id LIMIT 1) parked ON true
        WHERE e.id = ${id} AND e.format = ${PROGRAM_FORMAT}`;
      if (row === undefined) return null;
      const decoded = yield* decodeExecution(row.execution);
      const execution =
        decoded.parked === null || row.parkedEvent === null
          ? decoded
          : { ...decoded, parked: { ...decoded.parked, type: typeOfEvent(row.parkedEvent) } };
      if (row.snapshot === null || !isChartKind(execution.kind)) return execution;
      const version = yield* versionOf(execution.programId, execution.version);
      const snapshot = restore(machineOf(version), row.snapshot);
      const views = Object.values(
        snapshot.getMeta() as Record<string, { readonly view?: string } | undefined>,
      ).flatMap((meta) => (meta?.view === undefined ? [] : [meta.view]));
      return { ...execution, value: snapshot.value as Schema.Json, views };
    }).pipe(Effect.orDie);

  const accessOf = (kind: string): Access => accesses.get(kind) ?? defaultAccess;

  const isLive = (execution: Execution) =>
    execution.status === "running" || execution.status === "closing";

  /**
   * What holds a live execution up: an execution in its tree, itself first, whose leaf's outcome
   * is uncertain or whose mailbox holds a parked event. Both wait for someone with control.
   */
  const heldBy = (executionId: string) =>
    sql<Hold>`WITH RECURSIVE tree AS (
        SELECT id, 0 AS depth FROM executions WHERE id = ${executionId}
        UNION ALL
        SELECT e.id, t.depth + 1 FROM executions e JOIN tree t ON e.parent_id = t.id
          WHERE e.status IN ('running', 'closing'))
      SELECT held."executionId", held.reason FROM (
        SELECT j.execution_id AS "executionId", 'uncertain' AS reason, t.depth FROM execution_jobs j
          JOIN tree t ON t.id = j.execution_id WHERE j.uncertain_since IS NOT NULL
        UNION ALL
        SELECT ev.execution_id, 'parked', t.depth FROM execution_events ev
          JOIN tree t ON t.id = ev.execution_id WHERE ev.parked_at IS NOT NULL) held
      ORDER BY held.depth LIMIT 1`.pipe(
      Effect.map(([held]) => held ?? null),
      Effect.orDie,
    );

  const outcomeOf = (executionId: string) =>
    Effect.gen(function* () {
      const execution = yield* projection(executionId);
      if (execution === null) return null;
      return {
        execution,
        heldBy: isLive(execution) ? yield* heldBy(executionId) : null,
      } satisfies Outcome;
    });

  /**
   * The first answer of `check` that isn't null, asked now and after each change `isRelevant`
   * accepts; null after `timeout`. It subscribes before it first asks, so no change passes unseen.
   */
  const awaitChange = <A, E, R>(
    isRelevant: (change: { readonly executionId: string; readonly rootId: string }) => boolean,
    check: Effect.Effect<A | null, E, R>,
    timeout: Duration.Input,
  ) =>
    Effect.gen(function* () {
      const changed = Stream.fromSubscription(yield* PubSub.subscribe(changes));
      const answer = yield* Stream.concat(
        Stream.succeed(undefined),
        Stream.filter(changed, isRelevant),
      ).pipe(
        Stream.mapEffect(() => check),
        Stream.filter((each): each is A => each !== null),
        Stream.runHead,
        Effect.timeoutOption(timeout),
      );
      return Option.getOrNull(Option.flatten(answer));
    }).pipe(Effect.scoped);

  const requireExecution = (id: string, viewer: ReadonlyArray<Principal>) =>
    Effect.gen(function* () {
      const execution = yield* projection(id);
      if (execution === null || !(yield* accessOf(execution.kind).maySee(execution, viewer)))
        return yield* new Refused({ reason: "unavailable" });
      return execution;
    });

  const requireControl = (id: string, actor: ReadonlyArray<Principal>) =>
    Effect.gen(function* () {
      const execution = yield* requireExecution(id, actor);
      if (!(yield* accessOf(execution.kind).mayControl(execution, actor)))
        return yield* new Refused({ reason: "unavailable" });
      return execution;
    });

  const api = {
    /**
     * The dispatcher; run it once per process, after every host and worker registered. It claims
     * the runtime as it starts, and the runtime's transactions wait for that.
     */
    dispatch,
    /** When the dispatcher next has work; a sleeping host arms its alarm for it. */
    nextWakeAt: nextWakeAt.pipe(Effect.orDie),
    /**
     * Completes as another process's claim of the runtime commits: this one writes no more, and a
     * process serving from caches and change feeds of its own should stop serving. It listens with
     * PostgreSQL's LISTEN on a connection of its own, so a Node server awaits it, not a Durable
     * Object behind Hyperdrive; a write this runtime tries after the claim finds it too.
     */
    awaitTakeover: Effect.race(Deferred.await(takenOver), hearTakeover),
    /** Whether any leaf is being worked in this process (a sleeping host stays awake meanwhile). */
    isWorking: Effect.sync(() => running.size > 0),
    /**
     * Settles, in the transaction that claims the runtime, work of a service's own that the process
     * before left running, as the claim picks up its leaves. Register it before the dispatcher starts.
     */
    registerClaimEffect: (effect: Effect.Effect<void, SqlError.SqlError>) =>
      Effect.sync(() => {
        claimEffects.push(effect);
      }),
    /**
     * Runs `effect` in one transaction behind the runtime's fence, once this process claimed the
     * runtime: state a service keeps beside the runtime's, such as a benchmark run's, then commits
     * only while this process owns it, and a process another one took over stops instead.
     */
    fenced: <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      transact(effect).pipe(
        Effect.catchIf(
          (error): error is Superseded | SqlError.SqlError =>
            isSuperseded(error) || SqlError.isSqlError(error),
          (error) => (isSuperseded(error) ? Effect.interrupt : Effect.die(error)),
        ),
      ),
    awaitChange,
    /**
     * The execution once it has ended or waits for someone (an uncertain leaf or a parked event in
     * its tree), or as it stands after `timeout`; null when there is none.
     */
    awaitOutcome: (executionId: string, timeout: Duration.Input) =>
      Effect.gen(function* () {
        const execution = yield* projection(executionId);
        if (execution === null) return null;
        const settled = yield* awaitChange(
          // A hold anywhere in its tree counts.
          ({ rootId }) => rootId === execution.rootId,
          Effect.map(outcomeOf(executionId), (outcome) =>
            outcome !== null && isLive(outcome.execution) && outcome.heldBy === null
              ? null
              : outcome,
          ),
          timeout,
        );
        return settled ?? (yield* outcomeOf(executionId));
      }),

    registerHost: (kind: string, host: ChartHostImplementation) =>
      Effect.sync(() => {
        hosts.set(kind, host);
      }),
    registerWorker: (kind: string, worker: LeafWorker) =>
      Effect.sync(() => {
        workers.set(kind, worker);
      }),
    registerAccess: (kind: string, access: Access) =>
      Effect.sync(() => {
        accesses.set(kind, access);
      }),
    /** What a kind without its own rules allows: a kind's own rules start from it. */
    defaultAccess,

    /**
     * Starts a program as a root execution, pinning its head version unless the caller pins one.
     * Its first turn runs now: a refusal leaves nothing behind.
     */
    start: (request: {
      /** The caller's name for it, such as the id a client gave a conversation; otherwise a new UUID. */
      readonly executionId?: string;
      readonly programId: string;
      readonly version?: number;
      readonly input: Schema.Json;
      /** Who it acts for and where: the execution acts for this chain and its program, within this scope. */
      readonly starter: { readonly chain: ReadonlyArray<Principal>; readonly scope: Scope };
      /**
       * Who starts it, as its first turn's effects see them; when left out the starter's chain, or
       * the program itself when nobody starts it, as for an automation's schedule.
       */
      readonly sender?: ReadonlyArray<Principal>;
      readonly commandId?: string;
    }) =>
      once(
        {
          caller: callerOf(request.sender ?? request.starter.chain),
          commandId: request.commandId,
          request: {
            executionId: request.executionId,
            programId: request.programId,
            version: request.version,
            input: request.input,
            starter: request.starter,
            sender: request.sender ?? null,
          },
        },
        Effect.gen(function* () {
          const version =
            request.version === undefined
              ? yield* programs.getHead(request.programId)
              : yield* programs.getVersion(request.programId, request.version);
          if (version === null) return yield* new Refused({ reason: "unknown_program" });
          const input = inputRefusal(version, request.input);
          if (input !== null) return yield* input;
          const grant = rootGrant(request.starter, {
            id: version.programId,
            version: version.version,
          });
          if (!(yield* authority.isStanding(grant)))
            return yield* new Refused({ reason: "unavailable" });
          if (request.executionId !== undefined) {
            const [taken] = yield* sql`SELECT 1 FROM executions WHERE id = ${request.executionId}`;
            if (taken !== undefined) return yield* new Refused({ reason: "id_taken" });
          }
          const id = request.executionId ?? (yield* random.uuidV4());
          yield* begin({
            id,
            version,
            input: request.input,
            grant,
            parent: null,
            sender:
              request.sender ??
              (request.starter.chain.length === 0 ? grant.chain : request.starter.chain),
            budget: { starts: 0, raised: 0 },
          });
          return { executionId: id };
        }),
      ),

    /**
     * Starts a chart program at `value` as if it had arrived there: no entry action runs and no
     * child starts, for work carried over or replayed mid-way whose earlier effects happened.
     */
    startAt: (request: {
      readonly executionId: string;
      readonly programId: string;
      readonly version: number;
      readonly input: Schema.Json;
      readonly starter: { readonly chain: ReadonlyArray<Principal>; readonly scope: Scope };
      readonly value: StateValue;
    }) =>
      once(
        {
          caller: callerOf(request.starter.chain),
          commandId: undefined,
          request,
        },
        Effect.gen(function* () {
          const version = yield* programs.getVersion(request.programId, request.version);
          if (version === null) return yield* new Refused({ reason: "unknown_program" });
          const { implementation } = version;
          if (!("chart" in implementation)) return yield* new Refused({ reason: "unavailable" });
          const input = inputRefusal(version, request.input);
          if (input !== null) return yield* input;
          const grant = rootGrant(request.starter, {
            id: version.programId,
            version: version.version,
          });
          if (!(yield* authority.isStanding(grant)))
            return yield* new Refused({ reason: "unavailable" });
          const [taken] = yield* sql`SELECT 1 FROM executions WHERE id = ${request.executionId}`;
          if (taken !== undefined) return yield* new Refused({ reason: "id_taken" });
          const snapshot = yield* Effect.try({
            try: () =>
              snapshotAt(machineOf(version), implementation.chart, request.value, request.input),
            catch: (error) => new Refused({ reason: "invalid_input", detail: String(error) }),
          });
          yield* insertExecution(
            {
              id: request.executionId,
              programId: version.programId,
              version: version.version,
              rootId: request.executionId,
              parentId: null,
              slot: null,
              status: "running",
              snapshot: encodeUnknown(snapshot),
              children: {},
              grant,
              input: request.input,
              turn: 0,
            },
            null,
            request.starter.chain,
          );
          return { executionId: request.executionId };
        }),
      ),

    /**
     * Starts a program as a child of a running leaf, as an agent's run starts an automation: it
     * acts for the leaf's chain within the leaf's scope, and stops when the leaf ends or stops.
     */
    startChild: (request: {
      readonly parentId: string;
      readonly programId: string;
      readonly version?: number;
      readonly input: Schema.Json;
      /** Who asks: the leaf's own work, or someone who controls it. */
      readonly actor: ReadonlyArray<Principal>;
    }) =>
      once(
        {
          caller: callerOf(request.actor),
          commandId: undefined,
          request: {
            parentId: request.parentId,
            programId: request.programId,
            version: request.version,
            input: request.input,
          },
        },
        Effect.gen(function* () {
          const parent = yield* requireControl(request.parentId, request.actor);
          if (isChartKind(parent.kind)) return yield* new Refused({ reason: "unavailable" });
          const row = yield* readRow(request.parentId, true);
          if (row === null || row.status !== "running")
            return yield* new Refused({ reason: "not_running" });
          const version =
            request.version === undefined
              ? yield* programs.getHead(request.programId)
              : yield* programs.getVersion(request.programId, request.version);
          if (version === null) return yield* new Refused({ reason: "unknown_program" });
          if (isRecursive(row.grant, version.programId))
            return yield* new Refused({
              reason: "unavailable",
              detail: "A program cannot start itself through its children.",
            });
          const id = yield* random.uuidV4();
          const slot = `run-${id}`;
          row.children = { ...row.children, [slot]: id };
          yield* save(row);
          yield* begin({
            id,
            version,
            input: request.input,
            grant: childGrant(row.grant, { id: version.programId, version: version.version }, null),
            parent: { row, slot },
            sender: request.actor,
            budget: { starts: 0, raised: 0 },
          });
          return { executionId: id };
        }),
      ),

    /** Hands a caller's event to an execution and applies it in a turn now. */
    send: (request: {
      readonly executionId: string;
      readonly event: ProgramEvent;
      readonly sender: ReadonlyArray<Principal>;
      readonly commandId?: string;
    }) =>
      once(
        {
          caller: callerOf(request.sender),
          commandId: request.commandId,
          request: { executionId: request.executionId, event: request.event },
        },
        Effect.gen(function* () {
          // Sending is not seeing: a ticket takes its people's commands, though they never read it here.
          const execution = yield* projection(request.executionId);
          if (execution === null) return yield* new Refused({ reason: "unavailable" });
          const version = yield* versionOf(execution.programId, execution.version);
          const checked = checkProtocolEvent(version.protocol, request.event);
          if (Result.isFailure(checked))
            return yield* new Refused({ reason: "invalid_event", detail: checked.failure });
          if (!(yield* accessOf(execution.kind).maySend(execution, request.event, request.sender)))
            return yield* new Refused({ reason: "unavailable" });
          // A caller would steer a chart's child around its chart's protocol. An agent under a chart
          // keeps its kind's rules: its people still message it.
          if (isChartKind(execution.kind) && (yield* hasChartParent(execution)))
            return yield* new Refused({
              reason: "unavailable",
              detail: "A chart's child takes its events from its chart.",
            });
          const row = yield* readRow(request.executionId, true);
          if (row === null || row.status !== "running")
            return yield* new Refused({ reason: "not_running" });
          yield* applyQueued(row);
          if (row.status !== "running") return yield* new Refused({ reason: "not_running" });
          const disposition: Disposition = yield* deliver(
            row,
            { type: request.event.type, payload: request.event.payload },
            null,
            request.sender,
          );
          return { disposition };
        }),
      ).pipe(Effect.map((response) => response.disposition)),

    /** Stops an execution and everything under it: a root, or a child a leaf started. */
    stop: (request: {
      readonly executionId: string;
      readonly actor: ReadonlyArray<Principal>;
      readonly commandId?: string;
    }) =>
      once(
        {
          caller: callerOf(request.actor),
          commandId: request.commandId,
          request: { stop: request.executionId },
        },
        Effect.gen(function* () {
          const execution = yield* requireControl(request.executionId, request.actor);
          // A chart's child is its chart's to stop, by the events the chart takes.
          if (yield* hasChartParent(execution)) return yield* new Refused({ reason: "not_root" });
          // The parent is locked before the child, as an end locks them.
          const parent =
            execution.parentId === null ? null : yield* readRow(execution.parentId, true);
          // A leaf's child leaves its slot as it stops, as one that ends does: a conversation's row
          // keeps no slot for the runs stopped under it.
          if (parent?.status === "running" && execution.slot !== null) {
            const { [execution.slot]: _, ...rest } = parent.children;
            parent.children = rest;
            yield* save(parent);
          }
          yield* stopExecution(execution.id, request.actor);
          return null;
        }),
      ).pipe(Effect.asVoid),

    /**
     * Deletes an ended tree and all it recorded (executions, mailboxes, jobs, history) once what it
     * served is deleted, as a deleted chat's conversation. The runs a conversation's agent started
     * serve their own chats, which stay: each becomes a tree of its own, with all under it, and
     * keeps its rows. Refused while anything in the tree runs or closes.
     */
    forget: (rootId: string) =>
      transact(
        Effect.gen(function* () {
          const [live] = yield* sql`SELECT 1 FROM executions
            WHERE root_id = ${rootId} AND status IN ('running', 'closing') LIMIT 1`;
          if (live !== undefined) return yield* new TreeRunning({ rootId });
          // An agent's children are the runs its work started; a chart's are its own, and go with it.
          yield* sql`WITH RECURSIVE moved (id, root_id) AS (
              SELECT run.id, run.id FROM executions run
                JOIN executions agent ON agent.id = run.parent_id
                JOIN programs p ON p.id = agent.program_id AND p.kind = 'agent'
              WHERE run.parent_id = ${rootId}
            UNION ALL
              SELECT child.id, moved.root_id FROM executions child
                JOIN moved ON child.parent_id = moved.id)
            UPDATE executions e SET root_id = moved.root_id,
              parent_id = CASE WHEN e.id = moved.root_id THEN NULL ELSE e.parent_id END,
              slot = CASE WHEN e.id = moved.root_id THEN NULL ELSE e.slot END
            FROM moved WHERE e.id = moved.id`;
          // One statement, so no parent outlives its children; events, jobs and history cascade.
          yield* sql`DELETE FROM executions WHERE root_id = ${rootId}`;
        }),
      ).pipe(Effect.catchTags({ SqlError: Effect.die, RuntimeSuperseded: Effect.die })),

    /** Settles a leaf whose outcome is uncertain: run it again, fail it, or complete it with an output. */
    reconcile: (request: {
      readonly executionId: string;
      readonly reconciliation: Reconciliation;
      readonly actor: ReadonlyArray<Principal>;
      readonly commandId?: string;
    }) =>
      once(
        {
          caller: callerOf(request.actor),
          commandId: request.commandId,
          request: { reconcile: request.executionId, reconciliation: request.reconciliation },
        },
        Effect.gen(function* () {
          const execution = yield* requireControl(request.executionId, request.actor);
          if (execution.uncertainty === null)
            return yield* new Refused({ reason: "not_uncertain" });
          const reconciliation = request.reconciliation;
          yield* record(
            execution.id,
            "reconciled",
            reconciliation.type,
            reconciliation as unknown as Schema.Json,
            request.actor,
          );
          if (reconciliation.type === "retry") {
            const now = yield* nowMillis;
            yield* sql`UPDATE execution_jobs SET uncertain_since = NULL, lease_owner = NULL,
              lease_expires_at = NULL, available_at = ${now} WHERE execution_id = ${execution.id}`;
            yield* tellUncertain(execution.id, false);
            yield* sql.afterCommit(wake);
            yield* changed(execution);
            return null;
          }
          const row = yield* readRow(execution.id, true);
          if (row === null || row.status !== "running")
            return yield* new Refused({ reason: "not_running" });
          if (reconciliation.type === "complete") {
            const version = yield* versionOf(execution.programId, execution.version);
            const checked = checkProtocolValue(version.protocol.output, reconciliation.output);
            if (Result.isFailure(checked))
              return yield* new Refused({ reason: "invalid_input", detail: checked.failure });
            yield* end(row, { type: "done", output: reconciliation.output });
          } else {
            yield* end(row, {
              type: "failed",
              failure: { reason: "reconciled", message: reconciliation.message },
            });
          }
          return null;
        }),
      ).pipe(Effect.asVoid),

    /**
     * Tries a parked event again, at the head of its mailbox as a failed event stands, or discards
     * it; either way its mailbox moves again.
     */
    resolveParked: (request: {
      readonly executionId: string;
      readonly action: "retry" | "discard";
      readonly actor: ReadonlyArray<Principal>;
      readonly commandId?: string;
    }) =>
      once(
        {
          caller: callerOf(request.actor),
          commandId: request.commandId,
          request: { parked: request.executionId, action: request.action },
        },
        Effect.gen(function* () {
          const execution = yield* requireControl(request.executionId, request.actor);
          if (execution.parked === null) return null;
          yield* record(
            execution.id,
            "reconciled",
            request.action,
            { event: execution.parked.type },
            request.actor,
          );
          if (request.action === "discard")
            yield* sql`DELETE FROM execution_events WHERE id = ${execution.parked.eventId}`;
          else {
            const now = yield* nowMillis;
            // Counted as failed once, it keeps its place ahead of what it held back (`turn`).
            yield* sql`UPDATE execution_events SET parked_at = NULL, attempts = 1, due_at = ${now}
              WHERE id = ${execution.parked.eventId}`;
          }
          yield* sql.afterCommit(wake);
          yield* changed(execution);
          return null;
        }),
      ).pipe(Effect.asVoid),

    /**
     * Moves a running chart to another version of its own program, standing at `value` there as if
     * it had arrived: no entry action runs and no child starts. What its mailbox holds is applied
     * first, in the version it was sent to. A child keeps its slot when the new version declares
     * it for the same program, so the chart still reaches it; the others stop. `value` is read
     * under the execution's lock, so a caller who keeps a projection of where the chart stands
     * reads one no turn moves meanwhile; its refusal leaves the execution where it is.
     */
    moveToVersion: (request: {
      readonly executionId: string;
      readonly programId: string;
      readonly version: number;
      readonly value: Effect.Effect<StateValue, EffectRefused>;
      readonly actor: ReadonlyArray<Principal>;
      readonly commandId?: string;
    }) =>
      once(
        {
          caller: callerOf(request.actor),
          commandId: request.commandId,
          request: {
            move: request.executionId,
            programId: request.programId,
            version: request.version,
          },
        },
        Effect.gen(function* () {
          const execution = yield* requireControl(request.executionId, request.actor);
          if (request.programId !== execution.programId)
            return yield* new Refused({
              reason: "invalid_program",
              detail: "An execution moves only to a version of its own program.",
            });
          const version = yield* programs.getVersion(request.programId, request.version);
          if (version === null) return yield* new Refused({ reason: "unknown_program" });
          const { implementation } = version;
          if (!("chart" in implementation))
            return yield* new Refused({
              reason: "invalid_program",
              detail: "Only a chart moves to another version.",
            });
          const row = yield* readRow(request.executionId, true);
          if (row === null || row.status !== "running")
            return yield* new Refused({ reason: "not_running" });
          yield* applyQueued(row);
          if (row.status !== "running") return yield* new Refused({ reason: "not_running" });
          const machine = machineOf(version);
          const value = yield* request.value;
          const placed = yield* Effect.try({
            try: () => snapshotAt(machine, implementation.chart, value, row.input) as object,
            catch: (error) => new Refused({ reason: "invalid_input", detail: String(error) }),
          });
          // XState's names for the children, which its stop actions resolve their slots by.
          const { children: named = {} } = decodeUnknown(row.snapshot ?? "{}") as {
            readonly children?: Readonly<Record<string, { readonly src: string }>>;
          };
          const declared = new Map(
            listChildren(implementation.chart).map(({ child }) => [child.id, child.program]),
          );
          const kept: Children = {};
          const keptNames: Record<string, unknown> = {};
          for (const [slot, childId] of Object.entries(row.children)) {
            const program = declared.get(slot);
            const ref = named[slot] === undefined ? null : refOfSource(named[slot].src);
            if (
              program === undefined ||
              ref?.program !== program.program ||
              ref.version !== program.version
            ) {
              yield* stopExecution(childId, request.actor);
              continue;
            }
            kept[slot] = childId;
            keptNames[slot] = named[slot];
          }
          const now = yield* nowIso;
          yield* sql`UPDATE executions SET version = ${version.version},
              snapshot = ${encodeUnknown({ ...placed, children: keptNames })},
              children = ${encodeJson(kept)}, updated_at = ${now}
            WHERE id = ${row.id}`;
          yield* record(
            row.id,
            "reconciled",
            "moved",
            { from: row.version, to: version.version },
            request.actor,
          );
          yield* changed(row);
          return null;
        }),
      ).pipe(Effect.asVoid),

    /**
     * Completes a person's task with their output, as a worker ends a leaf: its chart hears it
     * done. Only its assignee completes it, while they still stand where it runs.
     */
    completeTask: (request: {
      readonly executionId: string;
      readonly userId: string;
      readonly output: Schema.Json;
      readonly commandId?: string;
    }) =>
      once(
        {
          caller: callerOf([{ kind: "user", id: request.userId }]),
          commandId: request.commandId,
          request: { task: request.executionId, output: request.output },
        },
        Effect.gen(function* () {
          const row = yield* readRow(request.executionId, true);
          if (row === null) return yield* new Refused({ reason: "unavailable" });
          const { implementation, protocol } = yield* versionOf(row.programId, row.version);
          if (
            implementation.kind !== "task" ||
            implementation.assigneeUserId !== request.userId ||
            !(yield* isAssigneeStanding(request.userId, row.grant.scope))
          )
            return yield* new Refused({ reason: "unavailable" });
          if (row.status !== "running") return yield* new Refused({ reason: "not_running" });
          const checked = checkProtocolValue(protocol.output, request.output);
          if (Result.isFailure(checked))
            return yield* new Refused({ reason: "invalid_output", detail: checked.failure });
          yield* end(row, { type: "done", output: request.output });
          return null;
        }),
      ).pipe(Effect.asVoid),

    /**
     * Fails the open tasks `userId` may no longer act on where they run, inside the transaction
     * that took that from them, such as their deactivation or their leaving the task's project: no
     * one could complete such a task, so its chart moves on through its error handling instead of
     * waiting for good. That change writes their user row or locks the project's row first, which
     * a task's start reads locked, so a task starting meanwhile is failed here or sees the change.
     */
    failStrandedTasks: (userId: string) =>
      transact(
        Effect.gen(function* () {
          const tasks = yield* sql<{ readonly id: string }>`SELECT e.id FROM execution_jobs j
              JOIN executions e ON e.id = j.execution_id AND e.status = 'running'
                AND e.format = ${PROGRAM_FORMAT}
            WHERE j.assignee_user_id = ${userId} ORDER BY e.id`;
          for (const { id } of tasks) {
            const row = yield* readRow(id, true);
            if (row?.status !== "running" || (yield* isAssigneeStanding(userId, row.grant.scope)))
              continue;
            yield* end(row, {
              type: "failed",
              failure: {
                reason: "authority_revoked",
                message: "Its assignee can no longer do this here.",
              },
            });
          }
        }),
      ).pipe(Effect.orDie),

    /** One execution as `viewer` may see it. */
    get: (executionId: string, viewer: ReadonlyArray<Principal>) =>
      requireExecution(executionId, viewer),
    /** Whether `actor` may stop or settle an execution. */
    mayControl: (execution: Execution, actor: ReadonlyArray<Principal>) =>
      accessOf(execution.kind).mayControl(execution, actor),
    /** Whether `starter` may start a program through its protocol, as its kind decides. */
    mayStart: (program: { readonly id: string; readonly kind: ProgramKind }, starter: Starter) => {
      const { findStartRefusal } = accessOf(program.kind);
      return findStartRefusal === undefined
        ? Effect.succeed(false)
        : Effect.map(findStartRefusal(program.id, starter), (refusal) => refusal === null);
    },
    /** A program's latest executions `viewer` may see, newest first. */
    executionsOf: (programId: string, viewer: ReadonlyArray<Principal>) =>
      Effect.gen(function* () {
        const rows = yield* sql<{ readonly id: string }>`SELECT id FROM executions
          WHERE program_id = ${programId} ORDER BY created_at DESC, id LIMIT 50`.pipe(Effect.orDie);
        const visible: Array<Execution> = [];
        for (const { id } of rows) {
          const execution = yield* projection(id);
          if (execution !== null && (yield* accessOf(execution.kind).maySee(execution, viewer)))
            visible.push(execution);
        }
        return visible;
      }),
    /**
     * The tasks that wait for a person where they may act, oldest first, with what they need to
     * complete each.
     */
    listTasks: (userId: string) =>
      Effect.gen(function* () {
        const rows = yield* sql<{
          readonly id: string;
          readonly programId: string;
          readonly version: number;
          readonly programName: string;
          readonly authority: string;
          readonly input: string;
          readonly createdAt: string;
        }>`SELECT e.id, e.program_id AS "programId", e.version, p.name AS "programName",
            e.authority, e.input, e.created_at AS "createdAt"
          FROM execution_jobs j JOIN executions e ON e.id = j.execution_id AND e.status = 'running'
            AND e.format = ${PROGRAM_FORMAT}
            JOIN programs p ON p.id = e.program_id
          WHERE j.assignee_user_id = ${userId} ORDER BY e.created_at, e.id`;
        const tasks = [];
        for (const row of rows) {
          const { implementation, protocol } = yield* versionOf(row.programId, row.version);
          if (
            implementation.kind !== "task" ||
            !(yield* isAssigneeStanding(userId, decodeGrant(row.authority).scope))
          )
            continue;
          tasks.push({
            executionId: row.id,
            programId: row.programId,
            programName: row.programName,
            instructions: implementation.instructions,
            input: decodeJson(row.input),
            /** The output it takes; null when its protocol takes any. */
            outputSchema: protocol.output ?? null,
            startedAt: DateTime.makeUnsafe(row.createdAt),
          });
        }
        return tasks;
      }).pipe(Effect.orDie),
    /** Reads without access checks, for the runtime's own hosts. */
    read: projection,
    /** An execution and what holds it up, without access checks. */
    outcome: outcomeOf,
    /** Whether a chart started an execution as its child, without access checks. */
    hasChartParent: (execution: { readonly parentId: string | null }) =>
      Effect.orDie(hasChartParent(execution)),
    /** The leaf whose current claim issued `token`; null once that claim ended. */
    leafOfToken: (token: string) =>
      Effect.gen(function* () {
        const tokenHash = yield* hashOfToken(token);
        const now = yield* nowMillis;
        const [job] = yield* sql<{
          readonly executionId: string;
        }>`SELECT execution_id AS "executionId"
          FROM execution_jobs WHERE token_hash = ${tokenHash} AND lease_expires_at >= ${now}`;
        if (job === undefined) return null;
        const row = yield* readRow(job.executionId, false);
        if (row === null || row.status !== "running") return null;
        return leafOf(row, yield* versionOf(row.programId, row.version));
      }).pipe(Effect.orDie),
    /** What an execution emitted, received and how it ended, after `afterSeq`. */
    history: (executionId: string, afterSeq: number, viewer: ReadonlyArray<Principal>) =>
      Effect.gen(function* () {
        yield* requireExecution(executionId, viewer);
        const rows = yield* sql<{ readonly entry: unknown }>`SELECT jsonb_build_object('seq', seq,
            'executionId', execution_id, 'type', type, 'name', name, 'payload', payload::jsonb,
            'sender', sender::jsonb, 'at', at) AS entry
          FROM execution_history WHERE execution_id = ${executionId} AND seq > ${afterSeq}
          ORDER BY seq LIMIT 500`;
        return yield* decodeHistory(rows.map((row) => row.entry));
      }).pipe(Effect.catchTags({ SqlError: Effect.die, SchemaError: Effect.die })),
    /** Each slot's latest child, ended or not: how a chart's host reads the runs its chart held. */
    lastChildren: (parentId: string) =>
      sql<{
        readonly slot: string;
        readonly id: string;
        readonly status: ExecutionStatus;
      }>`SELECT DISTINCT ON (slot) slot, id, status FROM executions
        WHERE parent_id = ${parentId} ORDER BY slot, created_at DESC, id`.pipe(
        Effect.map(
          (
            rows,
          ): Readonly<Record<string, { readonly id: string; readonly status: ExecutionStatus }>> =>
            Object.fromEntries(rows.map(({ slot, id, status }) => [slot, { id, status }])),
        ),
        Effect.orDie,
      ),
    /** The children of an execution that still run, oldest first. */
    runningChildrenOf: (parentId: string) =>
      sql<{ readonly id: string }>`SELECT id FROM executions WHERE parent_id = ${parentId}
        AND status IN ('running', 'closing') ORDER BY created_at`.pipe(
        Effect.map((rows) => rows.map((row) => row.id)),
        Effect.orDie,
      ),
  };

  return {
    ...api,
    /**
     * Starts a program for a caller through its protocol: an input the protocol takes, admitted by
     * the program's kind, which decides whether the caller may start it. A caller working in a
     * leaf (an agent's run) starts it under that leaf, and it stops with the leaf.
     */
    startForCaller: (request: {
      readonly programId: string;
      readonly version?: number;
      readonly input: Schema.Json;
      readonly caller: ReadonlyArray<Principal>;
      readonly parentId?: string;
      readonly commandId: string;
      /** Logs the start as the caller's command; it commits with the start. */
      readonly logStart: (executionId: string) => Effect.Effect<void>;
    }) =>
      once(
        {
          caller: callerOf(request.caller),
          commandId: request.commandId,
          request: {
            programId: request.programId,
            version: request.version,
            input: request.input,
            parentId: request.parentId,
          },
        },
        Effect.gen(function* () {
          const version =
            request.version === undefined
              ? yield* programs.getHead(request.programId)
              : yield* programs.getVersion(request.programId, request.version);
          if (version === null) return yield* new Refused({ reason: "unknown_program" });
          const parent =
            request.parentId === undefined
              ? null
              : yield* requireExecution(request.parentId, request.caller);
          const admission = yield* admitted(version, request.input, {
            chain: request.caller,
            parent:
              parent === null
                ? null
                : {
                    id: parent.id,
                    programId: parent.programId,
                    kind: parent.kind,
                    rootId: parent.rootId,
                  },
          });
          if (Result.isFailure(admission))
            return yield* new Refused({
              reason:
                admission.failure.reason === "invalid_input" ? "invalid_input" : "unavailable",
              detail: admission.failure.message,
            });
          const pinned = { programId: version.programId, version: version.version };
          const started = yield* parent === null
            ? api.start({
                ...pinned,
                input: admission.success,
                starter: { chain: request.caller, scope: {} },
              })
            : api.startChild({
                ...pinned,
                parentId: parent.id,
                input: admission.success,
                actor: request.caller,
              });
          yield* request.logStart(started.executionId);
          return started;
        }),
      ),
    /**
     * One execution as `viewer` may see it and what holds it up, now and after each change in its
     * tree, until it ends.
     */
    watch: (executionId: string, viewer: ReadonlyArray<Principal>) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const subscription = yield* PubSub.subscribe(changes);
          const { rootId } = yield* requireExecution(executionId, viewer);
          const inTree = Stream.filter(
            Stream.fromSubscription(subscription),
            (change) => change.rootId === rootId,
          );
          return Stream.concat(Stream.succeed(undefined), inTree).pipe(
            Stream.mapEffect(() =>
              Effect.gen(function* () {
                const execution = yield* requireExecution(executionId, viewer);
                return {
                  execution,
                  heldBy: isLive(execution) ? yield* heldBy(executionId) : null,
                } satisfies Outcome;
              }),
            ),
            Stream.takeUntil(({ execution }) => !isLive(execution)),
          );
        }),
      ),
  };
});

export class Runtime extends Context.Service<Runtime, Effect.Success<typeof make>>()(
  "t45/runtime/Runtime",
) {}
export const layer = Layer.effect(Runtime, make);

/**
 * Completes once this process serves; its dispatcher, and with it the claim on the runtime, waits
 * for it. A Node server completes it once its port is bound, so a second server that dies on the
 * busy port never fences the one serving. By default the dispatcher claims as it starts.
 */
export const Serving = Context.Reference<Effect.Effect<void>>("t45/runtime/Serving", {
  defaultValue: () => Effect.void,
});

/** Runs the dispatcher for as long as the server serves. */
export const layerDispatcher = Layer.effectDiscard(
  Effect.gen(function* () {
    const runtime = yield* Runtime;
    const serving = yield* Serving;
    yield* Effect.forkScoped(Effect.andThen(serving, runtime.dispatch));
  }),
);
