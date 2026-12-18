import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as References from "effect/References";
import * as Schema from "effect/Schema";
import * as Tracer from "effect/Tracer";
import * as Statement from "effect/sql/Statement";

const encodeUnknownJson = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

interface SqlTraceEntry {
  readonly startOffsetMs: number;
  readonly ms: number;
  readonly waitMs: number;
  readonly sql: string;
}

interface ConnectTraceEntry {
  readonly startOffsetMs: number;
  readonly ms: number;
}

interface PhaseTraceEntry {
  readonly startOffsetMs: number;
  readonly ms: number;
}

interface ServerTrace {
  readonly at: string;
  readonly rpc: string;
  readonly totalMs: number;
  readonly authMs?: number;
  readonly authCached?: boolean;
  readonly payloadBytes?: number;
  readonly sqlCount: number;
  readonly sqlTotalMs: number;
  readonly sqlMaxMs: number;
  readonly maxWaitMs: number;
  readonly connectCount: number;
  readonly connectTotalMs: number;
  readonly phases: Record<string, PhaseTraceEntry>;
  readonly queries: ReadonlyArray<SqlTraceEntry>;
  readonly connects: ReadonlyArray<ConnectTraceEntry>;
}

interface ClientTrace {
  readonly at: string;
  readonly tag: string;
  readonly kind: "unary" | "watch";
  readonly ms: number;
  readonly path: string;
  readonly payloadBytes?: number;
}

interface MutableRpcTrace {
  readonly at: string;
  readonly rpc: string;
  readonly startedNanos: bigint;
  authMs?: number;
  authCached?: boolean;
  payloadBytes?: number;
  sqlCount: number;
  sqlTotalMs: number;
  sqlMaxMs: number;
  maxWaitMs: number;
  connectCount: number;
  connectTotalMs: number;
  readonly phases: Record<string, PhaseTraceEntry>;
  readonly queries: Array<SqlTraceEntry>;
  readonly connects: Array<ConnectTraceEntry>;
}

const MAX_TRACES = 200;
const MAX_QUERIES_PER_TRACE = 40;

const serverTraces: Array<ServerTrace> = [];
const clientTraces: Array<ClientTrace> = [];
const activeTraces = new WeakMap<Tracer.AnySpan, MutableRpcTrace>();

const pushCapped = <T>(list: Array<T>, item: T) => {
  list.push(item);
  if (list.length > MAX_TRACES) list.splice(0, list.length - MAX_TRACES);
};

const round1 = (value: number) => Math.round(value * 10) / 10;

const nanosToMs = (nanos: bigint) => round1(Number(nanos) / 1e6);

const compactSql = (raw: string) => raw.replace(/\s+/gu, " ").trim().slice(0, 140);

const findOwningTrace = (span: Tracer.AnySpan): MutableRpcTrace | undefined => {
  let current: Option.Option<Tracer.AnySpan> = Option.some(span);
  for (let depth = 0; depth < 16 && Option.isSome(current); depth += 1) {
    const candidate = current.value;
    const found = activeTraces.get(candidate);
    if (found !== undefined) return found;
    current = candidate._tag === "Span" ? candidate.parent : Option.none();
  }
  return undefined;
};

class PerfSpan extends Tracer.NativeSpan {
  override end(endTime: bigint, exit: Exit.Exit<unknown, unknown>): void {
    const wasStarted = this.status._tag === "Started";
    super.end(endTime, exit);
    if (!wasStarted) return;

    const ms = nanosToMs(endTime - this.startTime);

    const own = activeTraces.get(this);
    if (own !== undefined) {
      const authMs = this._attributes?.get("perf.auth_ms");
      const authCached = this._attributes?.get("perf.auth_cached");
      const payloadBytes = this._attributes?.get("perf.payload_bytes");
      if (typeof authMs === "number") own.authMs = round1(authMs);
      if (typeof authCached === "boolean") own.authCached = authCached;
      if (typeof payloadBytes === "number") own.payloadBytes = payloadBytes;

      const sortedQueries = [...own.queries]
        .toSorted((a, b) => b.ms - a.ms)
        .slice(0, MAX_QUERIES_PER_TRACE)
        .toSorted((a, b) => a.startOffsetMs - b.startOffsetMs);

      pushCapped(serverTraces, {
        at: own.at,
        rpc: own.rpc,
        totalMs: ms,
        ...(own.authMs === undefined ? {} : { authMs: own.authMs }),
        ...(own.authCached === undefined ? {} : { authCached: own.authCached }),
        ...(own.payloadBytes === undefined ? {} : { payloadBytes: own.payloadBytes }),
        sqlCount: own.sqlCount,
        sqlTotalMs: round1(own.sqlTotalMs),
        sqlMaxMs: round1(own.sqlMaxMs),
        maxWaitMs: round1(own.maxWaitMs),
        connectCount: own.connectCount,
        connectTotalMs: round1(own.connectTotalMs),
        phases: own.phases,
        queries: sortedQueries,
        connects: own.connects,
      });
      return;
    }

    const parentTrace = findOwningTrace(this);
    if (parentTrace === undefined) return;

    const startOffsetMs = nanosToMs(this.startTime - parentTrace.startedNanos);

    if (this.name === "db.connect") {
      const connectMs =
        typeof this._attributes?.get("db.client.connection.connect_time_ms") === "number"
          ? round1(this._attributes.get("db.client.connection.connect_time_ms") as number)
          : ms;
      parentTrace.connectCount += 1;
      parentTrace.connectTotalMs += connectMs;
      if (parentTrace.connects.length < 20) {
        parentTrace.connects.push({ startOffsetMs, ms: connectMs });
      }
      return;
    }

    const queryText = this._attributes?.get("db.query.text");
    if (typeof queryText === "string") {
      const waitAttr = this._attributes?.get("db.client.connection.wait_time_ms");
      const waitMs = typeof waitAttr === "number" ? round1(waitAttr) : 0;
      parentTrace.sqlCount += 1;
      parentTrace.sqlTotalMs += ms;
      if (ms > parentTrace.sqlMaxMs) parentTrace.sqlMaxMs = ms;
      if (waitMs > parentTrace.maxWaitMs) parentTrace.maxWaitMs = waitMs;
      parentTrace.queries.push({
        startOffsetMs,
        ms,
        waitMs,
        sql: compactSql(queryText),
      });
      return;
    }

    if (this.name.startsWith("perf.")) {
      parentTrace.phases[this.name.slice(5)] = { startOffsetMs, ms };
    }
  }
}

const perfTracer: Tracer.Tracer = {
  span(options) {
    const span = new PerfSpan(options);
    if (options.name.startsWith("rpc.")) {
      activeTraces.set(span, {
        at: DateTime.formatIso(DateTime.makeUnsafe(Number(options.startTime / 1_000_000n))),
        rpc: options.name.slice(4),
        startedNanos: options.startTime,
        sqlCount: 0,
        sqlTotalMs: 0,
        sqlMaxMs: 0,
        maxWaitMs: 0,
        connectCount: 0,
        connectTotalMs: 0,
        phases: {},
        queries: [],
        connects: [],
      });
    }
    return span;
  },
};

/** Enables lightweight in-memory RPC + SQL + connection-pool tracing on this runtime. */
export const layer = Layer.mergeAll(
  Layer.succeed(Tracer.Tracer, perfTracer),
  Layer.succeed(References.TracerEnabled, true),
  Layer.succeed(Statement.SpanPropagationEnabled, true),
);

/** Annotates the current RPC span (if active) with a numeric or boolean attribute. */
export const annotate = (key: string, value: number | boolean) =>
  Effect.serviceOption(Tracer.ParentSpan).pipe(
    Effect.tap((maybeSpan) =>
      Effect.sync(() => {
        if (Option.isSome(maybeSpan) && maybeSpan.value._tag === "Span") {
          maybeSpan.value.attribute(key, value);
        }
      }),
    ),
    Effect.asVoid,
  );

/** Measures the approximate JSON payload size and attaches it to the active RPC span. */
export const annotatePayloadSize = (value: unknown) =>
  Effect.serviceOption(Tracer.ParentSpan).pipe(
    Effect.tap((maybeSpan) =>
      Effect.sync(() => {
        if (Option.isSome(maybeSpan) && maybeSpan.value._tag === "Span") {
          try {
            maybeSpan.value.attribute("perf.payload_bytes", encodeUnknownJson(value).length);
          } catch {
            // Ignore non-serializable payloads.
          }
        }
      }),
    ),
    Effect.asVoid,
  );

export const recordClientTraces = (entries: ReadonlyArray<unknown>) => {
  for (const raw of entries) {
    if (typeof raw !== "object" || raw === null) continue;
    const item = raw as Record<string, unknown>;
    if (
      typeof item["tag"] !== "string" ||
      typeof item["ms"] !== "number" ||
      (item["kind"] !== "unary" && item["kind"] !== "watch")
    ) {
      continue;
    }
    pushCapped(clientTraces, {
      at: typeof item["at"] === "string" ? item["at"] : "",
      tag: item["tag"].slice(0, 80),
      kind: item["kind"],
      ms: round1(item["ms"]),
      path: typeof item["path"] === "string" ? item["path"].slice(0, 160) : "",
      ...(typeof item["payloadBytes"] === "number" ? { payloadBytes: item["payloadBytes"] } : {}),
    });
  }
};

export const snapshotTraces = () => ({
  serverTraces: [...serverTraces],
  clientTraces: [...clientTraces],
});

export const clearTraces = () => {
  serverTraces.length = 0;
  clientTraces.length = 0;
};
