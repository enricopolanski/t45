import { assert, it } from "@effect/vitest";
import { Agent } from "@t45/contracts/models/Agent";
import { AutomationId } from "@t45/contracts/models/Automation";
import { Capability } from "@t45/contracts/models/Capability";
import { ChatId } from "@t45/contracts/models/Chat";
import { Skill } from "@t45/contracts/models/Skill";
import * as Adapter from "@t45/execution-engine/adapter";
import * as Core from "@t45/execution-engine/core";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";

import {
  AskedForResult,
  automationRun,
  BetweenPhases,
  Completed,
  RunFailed,
  RUNNER_LOST,
  RunStopped,
  Waiting,
  Working,
} from "../src/automation-run.ts";
import { OpenCode } from "../src/capabilities/OpenCode.ts";
import { type AutomationDefinition, hashOf } from "../src/definition.ts";
import { RunAgent } from "../src/programs/run-agent.ts";

const phaseOf = (phase: number) => ({
  chatId: ChatId.make(`00000000-0000-4000-8000-00000000000${phase}`),
  phase,
});
const onePhase = {
  phases: [phaseOf(0)],
  skipReason: null,
  queue: null,
  asksForResult: false,
} as const;
const twoPhases = { ...onePhase, phases: [phaseOf(0), phaseOf(1)] } as const;
const askingForResult = { ...onePhase, asksForResult: true } as const;
const firstTurn = {
  ...phaseOf(0),
  remaining: [],
  skipReason: null,
  queue: null,
  asksForResult: false,
  result: null,
};
const completedWith = (result: Schema.Json) => new Completed({ result, skipReason: null });

type Input = (typeof automationRun)["definition"]["input"]["Type"];
type Outcome = "ended" | "failed" | "keyRefused";

/** A run whose agent's turns each wait for the test to end them. */
const startRun = (input: Input) =>
  Effect.gen(function* () {
    const turns = yield* Queue.unbounded<{
      readonly outcome: Deferred.Deferred<Outcome, string>;
      readonly interrupted: Deferred.Deferred<void>;
    }>();
    const run = yield* Adapter.createActor(automationRun, { input }).pipe(
      Effect.provideService(OpenCode, {
        runTurn: () =>
          Effect.gen(function* () {
            const outcome = yield* Deferred.make<Outcome, string>();
            const interrupted = yield* Deferred.make<void>();
            yield* Queue.offer(turns, { outcome, interrupted });
            return yield* Deferred.await(outcome).pipe(
              Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)),
            );
          }),
      }),
    );
    const endTurn = (outcome: Outcome) =>
      Effect.flatMap(Queue.take(turns), (turn) => Deferred.succeed(turn.outcome, outcome));
    const end = run.states.pipe(Core.waitFor(Completed, RunFailed, RunStopped));
    return { run, turns, endTurn, end };
  });

/** Until a phase ended, and the next one waits for its chat. */
const waitForGap = ({ states }: Effect.Success<ReturnType<typeof startRun>>["run"]) =>
  states.pipe(Core.waitFor(BetweenPhases));

/** A run asked for the result its first turn ended without. */
const startAskedRun = Effect.gen(function* () {
  const started = yield* startRun(askingForResult);
  yield* started.endTurn("ended");
  yield* started.run.states.pipe(Core.waitFor(AskedForResult));
  return started;
});

it.effect("a run completes once its agent's turn ends well", () =>
  Effect.gen(function* () {
    const { run, endTurn, end } = yield* startRun(onePhase);
    assert.deepEqual(yield* run.state, new Working(firstTurn));
    yield* endTurn("ended");
    assert.deepEqual(yield* end, completedWith(null));
  }),
);

it.effect("a queued run starts its agent only when its turn comes, once", () =>
  Effect.gen(function* () {
    const queue = { name: "Research", maxRuns: 1 };
    const { run, turns, endTurn, end } = yield* startRun({ ...onePhase, queue });
    assert.deepEqual(yield* run.state, new Waiting({ ...firstTurn, queue }));
    assert.equal(yield* Queue.size(turns), 0);
    assert.equal((yield* run.send.TURN_CAME())._tag, "Accepted");
    assert.deepEqual(yield* run.state, new Working({ ...firstTurn, queue }));
    assert.equal((yield* run.send.TURN_CAME())._tag, "Refused");
    yield* endTurn("ended");
    assert.deepEqual(yield* end, completedWith(null));
    assert.equal(yield* Queue.size(turns), 0);
  }),
);

it.effect("a run keeps its queue place through a refused key, its phases and its reminder", () =>
  Effect.gen(function* () {
    const queue = { name: "Research", maxRuns: 1 };
    const { run, turns, endTurn } = yield* startRun({ ...twoPhases, queue, asksForResult: true });
    yield* run.send.TURN_CAME();
    yield* endTurn("keyRefused");
    yield* endTurn("ended");
    yield* Queue.take(turns);
    const asked = new AskedForResult({
      ...firstTurn,
      remaining: [phaseOf(1)],
      queue,
      asksForResult: true,
    });
    assert.deepEqual(yield* run.state, asked);
  }),
);

it.effect("the next phase starts once the one before ends well and its chat is there", () =>
  Effect.gen(function* () {
    const { run, turns, endTurn, end } = yield* startRun(twoPhases);
    const first = { ...firstTurn, remaining: [phaseOf(1)] };
    assert.deepEqual(yield* run.state, new Working(first));
    yield* endTurn("ended");
    assert.deepEqual(yield* waitForGap(run), new BetweenPhases(first));
    assert.equal(yield* Queue.size(turns), 0);
    yield* run.send.START_PHASE();
    const second = yield* Queue.take(turns);
    assert.deepEqual(yield* run.state, new Working({ ...firstTurn, ...phaseOf(1) }));
    yield* Deferred.succeed(second.outcome, "ended");
    assert.deepEqual(yield* end, completedWith(null));
  }),
);

it.effect("a run completes without the phases that can't start, and says why", () =>
  Effect.gen(function* () {
    const { run, turns, endTurn, end } = yield* startRun(twoPhases);
    yield* endTurn("ended");
    yield* waitForGap(run);
    yield* run.send.SKIP_PHASES({ reason: "step_too_large" });
    assert.deepEqual(yield* end, new Completed({ result: null, skipReason: "step_too_large" }));
    assert.equal(yield* Queue.size(turns), 0);

    const cut = yield* startRun({ ...onePhase, skipReason: "automation_unavailable" });
    yield* cut.endTurn("ended");
    assert.deepEqual(
      yield* cut.end,
      new Completed({ result: null, skipReason: "automation_unavailable" }),
    );
  }),
);

it.effect("a run stopped between two phases doesn't start the next", () =>
  Effect.gen(function* () {
    const { run, turns, endTurn } = yield* startRun(twoPhases);
    yield* endTurn("ended");
    yield* waitForGap(run);
    yield* run.send.STOP();
    assert.equal((yield* run.send.START_PHASE())._tag, "Refused");
    assert.deepEqual(yield* run.state, new RunStopped());
    assert.equal(yield* Queue.size(turns), 0);
  }),
);

it.effect("a run whose step is done between two phases completes, and skips none", () =>
  Effect.gen(function* () {
    const messages = [
      (run: Effect.Success<ReturnType<typeof startRun>>["run"]) => run.send.START_PHASE(),
      (run: Effect.Success<ReturnType<typeof startRun>>["run"]) =>
        run.send.SKIP_PHASES({ reason: "step_too_large" }),
    ];
    for (const send of messages) {
      const { run, turns, endTurn } = yield* startRun(twoPhases);
      yield* endTurn("ended");
      yield* waitForGap(run);
      yield* run.send.CLOSE_STEP();
      assert.deepEqual(yield* run.state, new BetweenPhases(firstTurn));
      yield* send(run);
      assert.deepEqual(yield* run.state, completedWith(null));
      assert.equal(yield* Queue.size(turns), 0);
    }
  }),
);

it.effect("a phase that fails ends the run without starting the next", () =>
  Effect.gen(function* () {
    const { turns, endTurn, end } = yield* startRun(twoPhases);
    yield* endTurn("failed");
    assert.deepEqual(yield* end, new RunFailed({ reason: null }));
    assert.equal(yield* Queue.size(turns), 0);
  }),
);

it.effect("a run keeps the last result its agent returned, while its turn goes on", () =>
  Effect.gen(function* () {
    const { run, turns, end } = yield* startRun(askingForResult);
    const turn = yield* Queue.take(turns);
    yield* run.send.RETURN_RESULT({ result: { total: 1 } });
    yield* run.send.RETURN_RESULT({ result: { total: 2 } });
    assert.deepEqual(
      yield* run.state,
      new Working({ ...firstTurn, asksForResult: true, result: { total: 2 } }),
    );
    // The first turn still decides, so no result replaced it.
    yield* Deferred.succeed(turn.outcome, "ended");
    assert.deepEqual(yield* end, completedWith({ total: 2 }));
    assert.equal(yield* Queue.size(turns), 0);
  }),
);

it.effect("a run asked for its missing result completes with it", () =>
  Effect.gen(function* () {
    const { run, endTurn, end } = yield* startAskedRun;
    yield* run.send.RETURN_RESULT({ result: { total: 1 } });
    yield* endTurn("ended");
    assert.deepEqual(yield* end, completedWith({ total: 1 }));
  }),
);

it.effect("a run is asked for its missing result only once", () =>
  Effect.gen(function* () {
    const { turns, endTurn, end } = yield* startAskedRun;
    yield* endTurn("ended");
    assert.deepEqual(yield* end, completedWith(null));
    assert.equal(yield* Queue.size(turns), 0);
  }),
);

it.effect("a run fails when its turn fails after the reminder", () =>
  Effect.gen(function* () {
    const { endTurn, end } = yield* startAskedRun;
    yield* endTurn("failed");
    assert.deepEqual(yield* end, new RunFailed({ reason: null }));
  }),
);

it.effect("a refused key starts the same turn again, as often as keys are refused", () =>
  Effect.gen(function* () {
    const { run, turns, endTurn, end } = yield* startRun(twoPhases);
    const working = yield* run.state;
    yield* endTurn("keyRefused");
    yield* endTurn("keyRefused");
    const third = yield* Queue.take(turns);
    assert.deepEqual(yield* run.state, working);
    yield* Deferred.fail(third.outcome, "No key works for Ada's models.");
    assert.deepEqual(yield* end, new RunFailed({ reason: "No key works for Ada's models." }));
  }),
);

it.effect("a key refused after the reminder doesn't ask for the result again", () =>
  Effect.gen(function* () {
    const { run, turns, endTurn, end } = yield* startAskedRun;
    const asked = yield* run.state;
    yield* endTurn("keyRefused");
    const again = yield* Queue.take(turns);
    assert.deepEqual(yield* run.state, asked);
    yield* Deferred.succeed(again.outcome, "ended");
    assert.deepEqual(yield* end, completedWith(null));
  }),
);

it.effect("a run whose step is done finishes its turn but starts no further phase", () =>
  Effect.gen(function* () {
    const { run, turns, end } = yield* startRun(twoPhases);
    const turn = yield* Queue.take(turns);
    yield* run.send.CLOSE_STEP();
    assert.deepEqual(yield* run.state, new Working(firstTurn));
    yield* Deferred.succeed(turn.outcome, "ended");
    assert.deepEqual(yield* end, completedWith(null));
    assert.equal(yield* Queue.size(turns), 0);
  }),
);

it.effect("a run whose step is done while it waits runs only its first phase", () =>
  Effect.gen(function* () {
    const queue = { name: "Research", maxRuns: 1 };
    const { run, turns, endTurn, end } = yield* startRun({ ...twoPhases, queue });
    yield* run.send.CLOSE_STEP();
    assert.deepEqual(yield* run.state, new Waiting({ ...firstTurn, queue }));
    yield* run.send.TURN_CAME();
    yield* endTurn("ended");
    assert.deepEqual(yield* end, completedWith(null));
    assert.equal(yield* Queue.size(turns), 0);
  }),
);

it.effect("a run whose step is done after the reminder starts no further phase", () =>
  Effect.gen(function* () {
    const { run, turns, endTurn, end } = yield* startRun({ ...twoPhases, asksForResult: true });
    yield* endTurn("ended");
    const reminded = yield* Queue.take(turns);
    yield* run.send.CLOSE_STEP();
    assert.deepEqual(yield* run.state, new AskedForResult({ ...firstTurn, asksForResult: true }));
    yield* Deferred.succeed(reminded.outcome, "ended");
    assert.deepEqual(yield* end, completedWith(null));
    assert.equal(yield* Queue.size(turns), 0);
  }),
);

it.effect("stopping a run interrupts its agent, also after the reminder", () =>
  Effect.gen(function* () {
    const working = yield* startRun(onePhase);
    const asked = yield* startAskedRun;
    yield* Effect.forEach([working, asked], ({ run, turns }) =>
      Effect.gen(function* () {
        const { interrupted } = yield* Queue.take(turns);
        yield* run.send.STOP();
        yield* Deferred.await(interrupted);
        assert.deepEqual(yield* run.state, new RunStopped());
        assert.equal((yield* run.send.RETURN_RESULT({ result: 1 }))._tag, "Refused");
      }),
    );
  }),
);

it.effect("a run stopped while it waits never starts its agent", () =>
  Effect.gen(function* () {
    const { run, turns } = yield* startRun({ ...onePhase, queue: { name: "One", maxRuns: 1 } });
    yield* run.send.STOP();
    assert.equal((yield* run.send.TURN_CAME())._tag, "Refused");
    assert.deepEqual(yield* run.state, new RunStopped());
    assert.equal(yield* Queue.size(turns), 0);
  }),
);

const stoppedUnexpectedly = new RunFailed({ reason: "the run stopped unexpectedly." });

it.effect("an agent that fails or is cancelled fails the run, even with a result", () =>
  Effect.gen(function* () {
    const runs = yield* Effect.all([startRun(askingForResult), startAskedRun]);
    const failed = yield* Effect.forEach(runs, ({ run, turns, end }) =>
      Effect.gen(function* () {
        yield* run.send.RETURN_RESULT({ result: 1 });
        yield* Deferred.fail((yield* Queue.take(turns)).outcome, "The sandbox is full.");
        return yield* end;
      }),
    );
    const reason = "The sandbox is full.";
    assert.deepEqual(failed, [new RunFailed({ reason }), new RunFailed({ reason })]);

    const others = yield* Effect.all([startRun(askingForResult), startAskedRun]);
    const cancelled = yield* Effect.forEach(others, ({ run, turns, end }) =>
      Effect.gen(function* () {
        yield* run.send.RETURN_RESULT({ result: 1 });
        yield* Deferred.interrupt((yield* Queue.take(turns)).outcome);
        return yield* end;
      }),
    );
    assert.deepEqual(cancelled, [stoppedUnexpectedly, stoppedUnexpectedly]);
  }),
);

it.effect("an agent that ends without saying how its turn ended fails the run", () =>
  Effect.gen(function* () {
    const silent = RunAgent.implement({ run: () => Effect.void });
    const run = yield* Adapter.createActor(
      { ...automationRun, programs: { RunAgent: silent } },
      { input: onePhase },
    );
    assert.deepEqual(
      yield* run.states.pipe(Core.waitFor(Completed, RunFailed)),
      stoppedUnexpectedly,
    );
  }),
);

// Programs in this process can't get lost, so the chart is told without one.
const lose = (state: Working | AskedForResult, reason?: string) =>
  automationRun.reduce(
    state,
    "RunAgent.Lost",
    new Core.Lost(reason === undefined ? {} : { reason }),
  )?.next;

it("a lost agent fails a run that has no result", () => {
  const lost = new RunFailed({ reason: RUNNER_LOST });
  assert.deepEqual(lose(new Working(firstTurn)), lost);
  assert.deepEqual(lose(new AskedForResult({ ...firstTurn, asksForResult: true })), lost);
});

it("a run whose sandbox died fails with what the runner says of it", () => {
  const reason = "The sandbox ran out of memory.";
  assert.deepEqual(lose(new Working(firstTurn), reason), new RunFailed({ reason }));
});

it("a lost agent fails a run that was started for more than its result", () => {
  const lost = new RunFailed({ reason: RUNNER_LOST });
  assert.deepEqual(lose(new Working({ ...firstTurn, result: { total: 1 } })), lost);
});

it("a lost agent completes a run that returned its result", () => {
  const turn = { ...firstTurn, asksForResult: true, result: { total: 1 } };
  const completed = completedWith({ total: 1 });
  assert.deepEqual(lose(new Working(turn)), completed);
  assert.deepEqual(lose(new AskedForResult(turn)), completed);
});

it.effect("a phase doesn't count the result of the phase before as its own", () =>
  Effect.gen(function* () {
    const { run, turns } = yield* startRun(twoPhases);
    const first = yield* Queue.take(turns);
    yield* run.send.RETURN_RESULT({ result: { total: 1 } });
    yield* Deferred.succeed(first.outcome, "ended");
    yield* waitForGap(run);
    yield* run.send.START_PHASE();
    yield* Queue.take(turns);
    assert.deepEqual(yield* run.state, new Working({ ...firstTurn, ...phaseOf(1) }));
  }),
);

const at = "2026-01-01T00:00:00.000Z";
const agent = Schema.decodeSync(Agent)({
  id: "agent-1",
  name: "Ada",
  instructions: "Be brief.",
  model: "provider/model",
  fallbackModel: null,
  lastResortModel: "provider/small",
  files: {},
  skills: ["skill-1"],
  capabilities: ["capability-1"],
  permissions: { network: "open" },
  isConversational: false,
  hasSummarizer: false,
  isContainerless: false,
  creatorUserId: null,
  isPublished: true,
  status: "active",
  role: "member",
  createdAt: at,
  updatedAt: at,
});
const skill = Schema.decodeSync(Skill)({
  id: "skill-1",
  name: "research",
  description: "How to research.",
  content: "Read first.",
  files: { "a.md": "A", "b.md": "B" },
  createdAt: at,
  updatedAt: at,
});
const capability = Schema.decodeSync(Capability)({
  id: "capability-1",
  name: "Browser",
  description: "Opens pages.",
});
const automation = {
  id: AutomationId.make("automation-1"),
  title: "Research",
  resultSchema: { type: "object" },
  runQueue: { name: "Research", maxRuns: 1 },
};
const phase = {
  prompt: "Find sources.",
  stepContext: "included",
  agent,
  skills: [skill],
  capabilities: [capability],
} as const;
const definition: AutomationDefinition = { automation, phases: [phase] };

it("changing any part of a definition changes its version, reordering its keys doesn't", () => {
  const changed: readonly AutomationDefinition[] = [
    { ...definition, automation: null },
    { ...definition, automation: { ...automation, title: "Sources" } },
    { ...definition, automation: { ...automation, resultSchema: { type: "array" } } },
    { ...definition, automation: { ...automation, runQueue: { name: "Research", maxRuns: 2 } } },
    { ...definition, phases: [phase, phase] },
    { ...definition, phases: [{ ...phase, prompt: "Find more sources." }] },
    { ...definition, phases: [{ ...phase, stepContext: "on_demand" }] },
    { ...definition, phases: [{ ...phase, agent: { ...agent, instructions: "Be thorough." } }] },
    { ...definition, phases: [{ ...phase, agent: { ...agent, model: "provider/other" } }] },
    { ...definition, phases: [{ ...phase, skills: [] }] },
    { ...definition, phases: [{ ...phase, skills: [{ ...skill, content: "Ask first." }] }] },
    { ...definition, phases: [{ ...phase, capabilities: [] }] },
    { ...definition, phases: [{ ...phase, capabilities: [{ ...capability, note: "Slow." }] }] },
  ];
  assert.equal(new Set([definition, ...changed].map(hashOf)).size, changed.length + 1);

  const files = { "b.md": "B", "a.md": "A" };
  assert.equal(
    hashOf({ phases: [{ ...phase, skills: [{ ...skill, files }] }], automation }),
    hashOf(definition),
  );
});
