import { assert, it } from "@effect/vitest";
import * as Core from "@t45/execution-engine/core";
import { makeHost } from "@t45/execution-engine/host";
import { makeMemoryStorage } from "@t45/execution-engine/memory";
import type { Report, StartedRun } from "@t45/execution-engine/programs";
import * as Effect from "effect/Effect";
import type * as Schema from "effect/Schema";

import type { Blueprint, BlueprintTransition, Field, Trigger } from "../src/model/blueprint.ts";
import { compileChart, type CompileOptions } from "../src/model/compileBlueprint.ts";

const articles: Field = { name: "articles", type: { type: "list", of: "string" } };
const makeState = (name: string, fields: readonly Field[] = []) => ({
  id: name,
  name,
  parent: null,
  fields,
});
const lead = (
  from: string,
  on: Trigger | string,
  to: string,
  starts?: string,
): BlueprintTransition => ({
  id: `${from} ${typeof on === "string" ? on : on.type} ${to}`,
  from,
  on: typeof on === "string" ? { type: "message", message: on } : on,
  branches: [{ to, values: {}, ...(starts !== undefined && { starts }) }],
});
const makeProgram = (name: string, input: readonly Field[], emits: readonly string[]) => ({
  name,
  input,
  accepts: [],
  emits,
});

/** Finds articles in a document and is done, or stays where it is when the work goes wrong. */
const extraction: Blueprint = {
  name: "Extraction",
  rootName: "ExtractionState",
  initial: "Waiting",
  states: [
    makeState("Waiting"),
    makeState("Reading", [{ name: "document", type: "file" }]),
    makeState("ArticlesExtracted", [articles]),
  ],
  messages: [
    { name: "START", payload: [{ name: "document", type: "file" }] },
    { name: "FOUND", payload: [articles] },
  ],
  programs: [makeProgram("Read", [{ name: "document", type: "file" }], ["FOUND"])],
  transitions: [
    lead("Waiting", "START", "Reading", "Read"),
    lead("Reading", "FOUND", "ArticlesExtracted"),
    lead("Reading", { type: "stop", program: "Read", stop: "Stopped" }, "Reading"),
  ],
};
/** Has the articles extracted by the other chart. */
const analysis: Blueprint = {
  name: "Analysis",
  rootName: "AnalysisState",
  initial: "Idle",
  states: [
    makeState("Idle"),
    makeState("Extracting", [{ name: "document", type: "file" }]),
    makeState("Done", [articles]),
  ],
  messages: [
    { name: "RECEIVED", payload: [{ name: "document", type: "file" }] },
    { name: "ARTICLES_EXTRACTED", payload: [articles] },
  ],
  programs: [makeProgram("Extract", [{ name: "document", type: "file" }], ["ARTICLES_EXTRACTED"])],
  transitions: [
    lead("Idle", "RECEIVED", "Extracting", "Extract"),
    lead("Extracting", "ARTICLES_EXTRACTED", "Done"),
    lead("Extracting", { type: "stop", program: "Extract", stop: "Stopped" }, "Extracting"),
  ],
};

const startServer = (chart: Core.Statechart) =>
  Effect.gen(function* () {
    const started: StartedRun[] = [];
    let report!: Report;
    const host = yield* makeHost({
      storage: makeMemoryStorage(),
      resolve: () => Effect.succeed(chart),
      programs: (given) =>
        Effect.sync(() => {
          report = given;
          return {
            start: (run) => Effect.sync(() => void started.push(run)),
            send: () => Effect.void,
            stop: () => Effect.void,
          };
        }),
    });
    yield* host.start({ id: "run", chart: "Analysis", version: "1" });
    let sent = 0;
    const send = (actor: string, tag: string, payload: Schema.Json) =>
      host.sendToProgram({ actor, id: `sent-${++sent}`, version: "1", tag, payload });
    const say = (tag: string, payload: Schema.Json, hasStopped = false) => {
      const { id } = started.at(-1)!;
      return report(id, { id: `${id}/1`, version: "1", tag, payload, hasStopped });
    };
    return { host, started, send, say };
  });

const compileBoth = (options: CompileOptions = {}) =>
  compileChart(analysis, {
    canTryAgain: true,
    ...options,
    implementProgram: (name, contract) =>
      compileChart(extraction, {
        canTryAgain: true,
        program: { name, contract },
        implementProgram: () => "the code",
      }),
  });

it.effect(
  "a drawing does the work of another one: what sets it off comes in, its end answers",
  () =>
    Effect.gen(function* () {
      const { host, started, send, say } = yield* startServer(compileBoth());
      yield* send("run", "RECEIVED", { document: "offer.pdf" });
      const child = (yield* host.saved("run"))!.runs[0]!.id;
      assert.deepEqual((yield* host.saved(child))?.state, {
        _tag: "Reading",
        document: "offer.pdf",
      });
      assert.deepEqual(started.at(-1)?.input, { document: "offer.pdf" });

      yield* say("FOUND", { articles: ["nail", "screw"] });
      const run = yield* host.saved("run");
      assert.deepEqual(run?.state, { _tag: "Done", articles: ["nail", "screw"] });
      assert.isTrue(run?.isAtEnd);
      assert.deepEqual((yield* host.saved(child))?.stop, { _tag: "Ended" });
    }),
);

it.effect("work that went wrong where the drawing doesn't say what then can be tried again", () =>
  Effect.gen(function* () {
    const { host, started, send, say } = yield* startServer(compileBoth());
    yield* send("run", "RECEIVED", { document: "offer.pdf" });
    const child = (yield* host.saved("run"))!.runs[0]!.id;
    yield* say("Read.Failed", { _tag: "Failed", error: "no text" }, true);
    // Neither it nor the chart that waits for it is over.
    for (const id of ["run", child]) {
      const { isAtEnd, stop } = (yield* host.saved(id))!;
      assert.deepEqual({ isAtEnd, stop }, { isAtEnd: false, stop: null });
    }
    assert.equal((yield* send(child, "Read.TryAgain", null))._tag, "Accepted");
    assert.lengthOf(started, 2);
    assert.deepEqual(started[1]?.input, started[0]?.input);
    yield* say("FOUND", { articles: [] });
    assert.isTrue((yield* host.saved("run"))?.isAtEnd);
  }),
);

it.effect("reducers that people wrote choose the next step, on plain data", () =>
  Effect.gen(function* () {
    const calls: unknown[] = [];
    const { host, send } = yield* startServer(
      compileBoth({
        callReducer: (call) => {
          calls.push(call);
          return { _tag: "Extracting", document: "another.pdf" };
        },
      }),
    );
    yield* send("run", "RECEIVED", { document: "offer.pdf" });
    assert.deepEqual(calls, [
      {
        program: null,
        name: "RECEIVED",
        states: [{ _tag: "Idle" }],
        isJoin: false,
        payload: { document: "offer.pdf" },
      },
    ]);
    assert.deepEqual((yield* host.saved("run"))?.state, {
      _tag: "Extracting",
      document: "another.pdf",
    });
  }),
);

it.effect("a step that the code can't go to is the chart's failure", () =>
  Effect.gen(function* () {
    const { host, send } = yield* startServer(
      compileBoth({ callReducer: () => ({ _tag: "Somewhere" }) }),
    );
    yield* Effect.exit(send("run", "RECEIVED", { document: "offer.pdf" }));
    assert.deepEqual((yield* host.saved("run"))?.stop, {
      _tag: "Failed",
      error: "The code returned something else than one of the steps: Somewhere.",
    });
  }),
);

it("a drawing with values written as code can't run without anyone to run them", () => {
  const [first, ...rest] = analysis.transitions;
  const [branch] = first!.branches;
  const written = {
    ...analysis,
    transitions: [
      { ...first!, branches: [{ ...branch!, values: { document: "payload.document" } }] },
      ...rest,
    ],
  };
  assert.throws(() => compileChart(written), "values written as code");
});
