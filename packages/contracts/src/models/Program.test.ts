import { assert, describe, it } from "@effect/vitest";

import {
  acceptsEvent,
  acceptsValue,
  advanceProgram,
  isValidChart,
  type ProgramChart,
  type ProgramProtocol,
} from "./Program.ts";

const text = { type: "string" };
const document = {
  input: text,
  incoming: { update: text, submit: { type: "boolean" }, revise: text },
  outgoing: { ready: text },
  output: text,
} satisfies ProgramProtocol;

const revision: ProgramChart = {
  initial: "draft",
  states: {
    draft: {
      entry: [{ type: "assign", key: "document", data: { from: "input" } }],
      on: {
        update: [{ actions: [{ type: "assign", key: "document", data: { from: "event" } }] }],
        submit: [{ guard: { read: { from: "event" }, equals: true }, target: "review" }],
      },
    },
    review: {
      invoke: [
        { programId: "reviewer", slot: "editor", input: { from: "memory", path: ["document"] } },
      ],
      on: {
        revise: [
          { actions: [{ type: "send", slot: "editor", event: "change", data: { from: "event" } }] },
        ],
        "$editor.failed": [{ target: "draft" }],
        "$editor.done": [
          {
            target: "published",
            actions: [{ type: "emit", event: "ready", data: { from: "event" } }],
          },
        ],
      },
    },
    published: { type: "final" },
  },
  output: { from: "memory", path: ["document"] },
};

describe("program composition", () => {
  it("uses the last accepted edit and waits for the invoked reviewer's own result", () => {
    assert.isTrue(isValidChart(document, revision));
    const first = advanceProgram(revision, { input: "Draft" })!;
    const edited = advanceProgram(revision, {
      snapshot: first.snapshot,
      event: { type: "update", data: "Revised" },
    })!;
    assert.isNull(
      advanceProgram(revision, {
        snapshot: edited.snapshot,
        event: { type: "submit", data: false },
      }),
    );
    const reviewing = advanceProgram(revision, {
      snapshot: edited.snapshot,
      event: { type: "submit", data: true },
    })!;
    assert.deepEqual(reviewing.effects, [
      { type: "start", slot: "editor", programId: "reviewer", input: "Revised" },
    ]);
    const changed = advanceProgram(revision, {
      snapshot: reviewing.snapshot,
      event: { type: "revise", data: "Check page 2" },
    })!;
    assert.deepEqual(changed.effects, [
      { type: "send", slot: "editor", event: { type: "change", data: "Check page 2" } },
    ]);
    const done = advanceProgram(revision, {
      snapshot: changed.snapshot,
      event: { type: "$editor.done", data: "Accepted" },
    })!;
    assert.deepEqual(done.effects, [
      { type: "stop", slot: "editor" },
      { type: "emit", event: { type: "ready", data: "Accepted" } },
    ]);
    assert.isTrue(done.isDone);
    assert.equal(done.output, "Revised");
  });

  it("revokes invoked work on exit while a spawned monitor remains available", () => {
    const monitor: ProgramChart = {
      initial: "review",
      states: {
        review: {
          entry: [{ type: "spawn", slot: "monitor", programId: "watcher" }],
          invoke: [{ slot: "editor", programId: "reviewer" }],
          on: { reject: [{ target: "draft" }] },
        },
        draft: { on: { cancel: [{ actions: [{ type: "stop", slot: "monitor" }] }] } },
      },
    };
    const reviewing = advanceProgram(monitor, { input: null })!;
    assert.deepEqual(reviewing.effects, [
      { type: "start", slot: "monitor", programId: "watcher", input: null },
      { type: "start", slot: "editor", programId: "reviewer", input: null },
    ]);
    const draft = advanceProgram(monitor, {
      snapshot: reviewing.snapshot,
      event: { type: "reject", data: null },
    })!;
    assert.deepEqual(draft.effects, [{ type: "stop", slot: "editor" }]);
    const cancelled = advanceProgram(monitor, {
      snapshot: draft.snapshot,
      event: { type: "cancel", data: null },
    })!;
    assert.deepEqual(cancelled.effects, [{ type: "stop", slot: "monitor" }]);
  });

  it("restores both parallel regions after a pause without reopening an approved review", () => {
    const chart: ProgramChart = {
      initial: "review",
      states: {
        review: {
          type: "parallel",
          onDone: { target: "published" },
          states: {
            editing: {
              initial: "reading",
              states: {
                reading: {
                  invoke: [{ slot: "editor", programId: "editing" }],
                  on: { "$editor.done": [{ target: "review.editing.accepted" }] },
                },
                accepted: { type: "final" },
              },
            },
            legal: {
              initial: "reading",
              states: {
                reading: {
                  invoke: [{ slot: "lawyer", programId: "legal" }],
                  on: { "$lawyer.done": [{ target: "review.legal.accepted" }] },
                },
                accepted: { type: "final" },
              },
            },
            resume: { type: "history" },
          },
          on: { pause: [{ target: "paused" }] },
        },
        paused: { on: { resume: [{ target: "review.resume" }] } },
        published: { type: "final" },
      },
    };
    assert.isTrue(isValidChart({ incoming: { pause: text, resume: text }, outgoing: {} }, chart));
    const send = (snapshot: string, type: string) =>
      advanceProgram(chart, { snapshot, event: { type, data: null } })!;
    const started = advanceProgram(chart, { input: null })!;
    const accepted = send(started.snapshot, "$editor.done");
    assert.isFalse(accepted.isDone);
    assert.deepEqual(accepted.effects, [{ type: "stop", slot: "editor" }]);
    const paused = send(accepted.snapshot, "pause");
    assert.deepEqual(paused.effects, [{ type: "stop", slot: "lawyer" }]);
    const resumed = send(paused.snapshot, "resume");
    assert.deepEqual(resumed.effects, [
      { type: "start", slot: "lawyer", programId: "legal", input: null },
    ]);
    assert.isTrue(send(resumed.snapshot, "$lawyer.done").isDone);
  });

  it("keeps child completions private and checks the public messages in both directions", () => {
    assert.isFalse(acceptsEvent(document.incoming, { type: "$editor.done", data: "Accepted" }));
    assert.isFalse(acceptsEvent(document.incoming, { type: "submit", data: "true" }));
    assert.isTrue(acceptsEvent(document.incoming, { type: "submit", data: true }));
    assert.isFalse(acceptsEvent(document.outgoing, { type: "ready", data: false }));
    assert.isTrue(acceptsValue(document.output, "Draft"));
    assert.isFalse(acceptsValue(document.output, { answer: "Draft" }));
    assert.isFalse(isValidChart({ ...document, outgoing: {} }, revision));
    assert.isFalse(isValidChart(document, { ...revision, initial: "deleted" }));
    assert.isFalse(
      isValidChart(
        { incoming: {}, outgoing: {} },
        {
          initial: "loop",
          states: {
            loop: {
              initial: "done",
              states: { done: { type: "final" } },
              onDone: { target: "loop" },
            },
          },
        },
      ),
    );
  });
});
