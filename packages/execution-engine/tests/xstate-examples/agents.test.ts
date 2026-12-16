import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import * as Adapter from "../../src/adapter.ts";
import * as Conversation from "../../src/examples/xstate-examples/conversation.ts";
import * as EvalHarness from "../../src/examples/xstate-examples/eval-harness.ts";
import * as HumanReview from "../../src/examples/xstate-examples/human-review.ts";
import * as Memory from "../../src/examples/xstate-examples/memory.ts";
import * as Streaming from "../../src/examples/xstate-examples/streaming.ts";
import * as StructuredOutput from "../../src/examples/xstate-examples/structured-output.ts";
import * as Voice from "../../src/examples/xstate-examples/voice.ts";

it.effect("voice allows interruption while clarifying", () =>
  Effect.gen(function* () {
    const actor = yield* Adapter.createActor(Voice.machine, { initial: Voice.initial });
    yield* actor.send.answered();
    yield* TestClock.adjust(300);
    yield* actor.send.utterance({ text: "what?" });
    assert.deepInclude(yield* actor.getState(), { _tag: "clarifying" });
    yield* actor.send.utterance({ text: "my bill" });
    yield* TestClock.adjust(300);
    assert.deepInclude(yield* actor.getState(), {
      _tag: "ended",
      resolution: "billing question answered",
      transcript: ["what?", "my bill"],
    });
  }),
);

it.effect("voice allows the caller to hang up during transfer", () =>
  Effect.gen(function* () {
    const actor = yield* Adapter.createActor(Voice.machine, { initial: Voice.initial });
    yield* actor.send.answered();
    yield* TestClock.adjust(300);
    yield* actor.send.utterance({ text: "human" });
    yield* actor.send.hangup();
    assert.deepInclude(yield* actor.getState(), {
      _tag: "ended",
      intent: "human",
      resolution: "waiting for a human",
    });
  }),
);

it.effect("human-review requires approval after editing", () =>
  Effect.gen(function* () {
    const actor = yield* Adapter.createActor(HumanReview.machine, { initial: HumanReview.initial });
    yield* TestClock.adjust(150);
    yield* actor.waitFor(HumanReview.AwaitingApproval);
    yield* actor.send.edit({ args: "revised" });
    yield* actor.send.approve();
    yield* TestClock.adjust(150);
    yield* actor.waitFor(HumanReview.Done);
    assert.deepInclude(yield* actor.getState(), { _tag: "done", args: "revised" });
  }),
);

it.effect("human-review escalates an unanswered proposal", () =>
  Effect.gen(function* () {
    const actor = yield* Adapter.createActor(HumanReview.machine, { initial: HumanReview.initial });
    yield* TestClock.adjust(150);
    yield* actor.waitFor(HumanReview.AwaitingApproval);
    yield* TestClock.adjust(1500);
    assert.deepInclude(yield* actor.getState(), { _tag: "escalated" });
  }),
);

it.effect("streaming discards partial text before retrying", () =>
  Effect.gen(function* () {
    const actor = yield* Adapter.createActor(Streaming.machine, { initial: Streaming.initial });
    yield* TestClock.adjust(360);
    assert.deepInclude(yield* actor.getState(), { _tag: "retrying", text: "" });
    yield* TestClock.adjust(150);
    yield* TestClock.adjust(720);
    assert.deepInclude(yield* actor.getState(), {
      _tag: "done",
      text: "State machines make streaming boring.",
      attempts: 1,
    });
  }),
);

it.effect("streaming keeps buffered text on cancellation", () =>
  Effect.gen(function* () {
    const actor = yield* Adapter.createActor(Streaming.machine, { initial: Streaming.initial });
    yield* TestClock.adjust(120);
    yield* actor.send.cancel();
    assert.deepInclude(yield* actor.getState(), { _tag: "cancelled", text: "State " });
  }),
);

it.effect("conversation interrupts a reply and closes after inactivity", () =>
  Effect.gen(function* () {
    const actor = yield* Adapter.createActor(Conversation.machine, {
      initial: Conversation.initial,
    });
    yield* actor.send.userMessage({ text: "first" });
    yield* TestClock.adjust(200);
    yield* TestClock.adjust(300);
    assert.deepInclude(yield* actor.getState(), { _tag: "responding" });
    yield* actor.send.userMessage({ text: "wait" });
    assert.deepInclude(yield* actor.getState(), {
      _tag: "listening",
      transcript: [
        { role: "user", text: "first" },
        { role: "assistant", text: "(interrupted)" },
        { role: "user", text: "wait" },
      ],
    });
    yield* TestClock.adjust(200);
    yield* TestClock.adjust(300);
    yield* TestClock.adjust(500);
    assert.deepInclude(yield* actor.getState(), { _tag: "idle" });
    yield* TestClock.adjust(1200);
    assert.deepInclude(yield* actor.getState(), { _tag: "sessionEnded" });
  }),
);

it.effect("memory compacts the oldest four messages once the window overflows", () =>
  Effect.gen(function* () {
    const actor = yield* Adapter.createActor(Memory.machine, { initial: Memory.initial });
    yield* actor.send.userMessage({ text: "one" });
    yield* TestClock.adjust(80);
    yield* actor.send.userMessage({ text: "two" });
    yield* TestClock.adjust(80);
    yield* actor.send.userMessage({ text: "three" });
    yield* TestClock.adjust(80);
    yield* actor.send.userMessage({ text: "four" });
    yield* TestClock.adjust(80);
    yield* TestClock.adjust(150);
    assert.deepInclude(yield* actor.getState(), {
      _tag: "chatting",
      compactions: 1,
      summary: "earlier: one; two",
    });
    yield* actor.send.endSession();
    assert.deepInclude(yield* actor.getState(), { _tag: "ended" });
  }),
);

it.effect("eval-harness requests clarification before retrieving an answer", () =>
  Effect.gen(function* () {
    const actor = yield* Adapter.createActor(EvalHarness.machine, { initial: EvalHarness.initial });
    yield* actor.send.ask({ question: "why" });
    yield* actor.send.answer();
    assert.deepInclude(yield* actor.getState(), { _tag: "clarifying" });
    yield* actor.send.clarify();
    yield* actor.send.retrieved();
    yield* actor.send.answer();
    assert.deepInclude(yield* actor.getState(), { _tag: "done", answered: true, retrieved: true });
  }),
);

it.effect("eval-harness aborts without producing an answer", () =>
  Effect.gen(function* () {
    const actor = yield* Adapter.createActor(EvalHarness.machine, { initial: EvalHarness.initial });
    yield* actor.send.ask({ question: "which document?" });
    yield* actor.send.abort();
    assert.deepInclude(yield* actor.getState(), {
      _tag: "done",
      answered: false,
      retrieved: false,
    });
  }),
);

it.effect("structured-output recovers from two invalid responses", () =>
  Effect.gen(function* () {
    const actor = yield* Adapter.createActor(StructuredOutput.machine, {
      initial: StructuredOutput.initial,
    });
    yield* TestClock.adjust(120);
    yield* TestClock.adjust(120);
    yield* TestClock.adjust(120);
    const outcome = yield* actor.waitFor(StructuredOutput.Succeeded);
    assert.equal(outcome.attempt, 2);
    assert.deepEqual(outcome.task, {
      title: "Summarize",
      priority: "high",
      tags: ["agent", "xstate"],
    });
  }),
);

it.effect("structured-output stops retrying after three invalid responses", () =>
  Effect.gen(function* () {
    const actor = yield* Adapter.createActor(StructuredOutput.machine, {
      initial: new StructuredOutput.Starting({ spec: "Summarize", alwaysInvalid: true }),
    });
    yield* TestClock.adjust(360);
    const failure = yield* actor.waitFor(StructuredOutput.Failed);
    assert.equal(failure.attempt, 3);
    assert.equal(failure.feedback, "Invalid task");
  }),
);
