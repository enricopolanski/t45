import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import * as Adapter from "../../src/adapter.ts";
import * as Core from "../../src/core.ts";
import * as Authentication from "../../src/examples/xstate-examples/authentication.ts";
import * as Crud from "../../src/examples/xstate-examples/crud.ts";
import * as Editor from "../../src/examples/xstate-examples/editor.ts";
import * as Feedback from "../../src/examples/xstate-examples/feedback.ts";
import * as Form from "../../src/examples/xstate-examples/form.ts";
import * as Migration from "../../src/examples/xstate-examples/migration.ts";
import * as RoundedTemperature from "../../src/examples/xstate-examples/rounded-temperature.ts";
import * as Search from "../../src/examples/xstate-examples/search.ts";
import * as Signup from "../../src/examples/xstate-examples/signup.ts";
import * as Temperature from "../../src/examples/xstate-examples/temperature.ts";

it.effect("temperature keeps typed text and converts the opposite field", () =>
  Effect.gen(function* () {
    const actor = yield* Adapter.createActor(Temperature.machine, { initial: Temperature.initial });
    assert.deepNestedInclude(yield* actor.send.CELSIUS({ value: "0" }), {
      _tag: "Accepted",
      "state._tag": "reading",
      "state.tempF": 32,
    });
    assert.deepNestedInclude(yield* actor.send.FAHRENHEIT({ value: "212" }), {
      _tag: "Accepted",
      "state._tag": "reading",
      "state.tempC": 100,
    });
    assert.deepNestedInclude(yield* actor.send.CELSIUS({ value: "" }), {
      _tag: "Accepted",
      "state._tag": "reading",
      "state.tempF": "",
    });
  }),
);

it.effect("rounded-temperature rounds conversions and ignores invalid input", () =>
  Effect.gen(function* () {
    const actor = yield* Adapter.createActor(RoundedTemperature.machine, {
      initial: RoundedTemperature.initial,
    });
    yield* actor.send.changeC({ value: "21" });
    assert.deepNestedInclude(yield* actor.send.changeF({ value: "oops" }), {
      _tag: "Accepted",
      "state._tag": "reading",
      "state.celsius": 21,
      "state.fahrenheit": 70,
    });
    assert.deepNestedInclude(yield* actor.send.changeF({ value: "32" }), {
      _tag: "Accepted",
      "state._tag": "reading",
      "state.celsius": 0,
    });
  }),
);

it.effect("form validates both steps and preserves input on back", () =>
  Effect.gen(function* () {
    const actor = yield* Adapter.createActor(Form.machine, { initial: Form.initial });
    assert.deepNestedInclude(yield* actor.send.NEXT(), {
      _tag: "Accepted",
      "state._tag": "name",
      "state.error": "name is required",
    });
    yield* actor.send.FILL({ value: "Alex" });
    yield* actor.send.NEXT();
    yield* actor.send.FILL({ value: "bad" });
    assert.deepNestedInclude(yield* actor.send.NEXT(), {
      _tag: "Accepted",
      "state._tag": "email",
      "state.error": "email is invalid",
    });
    yield* actor.send.FILL({ value: "a@b" });
    yield* actor.send.NEXT();
    yield* actor.send.BACK();
    yield* actor.send.NEXT();
    assert.deepNestedInclude(yield* actor.send.NEXT(), {
      _tag: "Accepted",
      "state._tag": "done",
      "state.name": "Alex",
      "state.email": "a@b",
    });
  }),
);

it.effect("crud edits and deletes only the selected entry", () =>
  Effect.gen(function* () {
    const actor = yield* Adapter.createActor(Crud.machine, { initial: Crud.initial });
    yield* actor.send.select({ id: "entry-1" });
    yield* actor.send.name({ value: "Anne" });
    yield* actor.send.update();
    assert.deepNestedInclude(yield* actor.send.delete(), {
      _tag: "Accepted",
      "state._tag": "directory",
      "state.selectedId": null,
      "state.entries": [
        { id: "entry-0", name: "Hans", surname: "Emil" },
        { id: "entry-2", name: "Roman", surname: "Tisch" },
      ],
    });
  }),
);

it.effect("editor coalesces a typing burst and restores it with redo", () =>
  Effect.gen(function* () {
    const actor = yield* Adapter.createActor(Editor.machine, { initial: Editor.initial });
    yield* actor.send.type({ value: "a" });
    yield* TestClock.adjust(500);
    yield* actor.send.type({ value: "ab" });
    yield* TestClock.adjust(500);
    assert.deepInclude(yield* actor.state, { _tag: "editing" });
    yield* TestClock.adjust(200);
    yield* actor.send.type({ value: "abc" });
    assert.deepNestedInclude(yield* actor.send.undo(), {
      _tag: "Accepted",
      "state._tag": "idle",
      "state.present": "ab",
    });
    assert.deepNestedInclude(yield* actor.send.redo(), {
      _tag: "Accepted",
      "state._tag": "idle",
      "state.present": "abc",
    });
  }),
);

it.effect("feedback ignores incomplete submissions and retries after failure", () =>
  Effect.gen(function* () {
    let calls = 0;
    const actor = yield* Adapter.createActor(Feedback.machine, { initial: Feedback.initial }).pipe(
      Effect.provideService(Feedback.FeedbackApi, {
        submit: () => (++calls === 1 ? Effect.fail("offline") : Effect.succeed("ok")),
      }),
    );
    assert.deepNestedInclude(yield* actor.send.submit(), {
      _tag: "Accepted",
      "state._tag": "editing",
    });
    yield* actor.send.rate({ rating: 4 });
    yield* actor.send.comment({ comment: "useful" });
    yield* actor.send.submit();
    yield* actor.states.pipe(Core.waitFor(Feedback.Failed));
    yield* TestClock.adjust(3000);
    yield* actor.states.pipe(Core.waitFor(Feedback.Submitted));
    assert.deepInclude(yield* actor.state, { _tag: "submitted", id: "ok" });
  }),
);

it.effect("migration submits complete feedback once", () =>
  Effect.gen(function* () {
    const actor = yield* Adapter.createActor(Migration.machine, { initial: Migration.initial });
    yield* actor.send.rate({ rating: 5 });
    yield* actor.send.comment({ comment: "nice" });
    yield* actor.send.submit();
    yield* TestClock.adjust(50);
    yield* actor.states.pipe(Core.waitFor(Migration.Submitted));
    assert.deepInclude(yield* actor.state, { _tag: "submitted", id: "fb-5" });
  }),
);

it.effect("authentication expires on failed refresh and lets the user retry", () =>
  Effect.gen(function* () {
    const actor = yield* Adapter.createActor(Authentication.machine, {
      initial: Authentication.initial,
    }).pipe(
      Effect.provideService(Authentication.Sessions, {
        login: ({ email: user }) => Effect.succeed({ user, token: "demo", expiresAt: 10000 }),
        refresh: () => Effect.fail("expired"),
      }),
    );
    yield* actor.send.submit({ email: "a@example.com", password: "demo" });
    yield* actor.states.pipe(Core.waitFor(Authentication.Idle));
    yield* TestClock.adjust(4000);
    yield* actor.states.pipe(Core.waitFor(Authentication.SessionExpired));
    assert.deepNestedInclude(yield* actor.send.retry(), {
      _tag: "Accepted",
      "state._tag": "loggedOut",
      "state.error": "expired",
    });
  }),
);

it.effect("signup validates each step and retries a failed signup", () =>
  Effect.gen(function* () {
    const actor = yield* Adapter.createActor(Signup.machine, { initial: Signup.initial });
    assert.deepNestedInclude(yield* actor.send.next(), {
      _tag: "Accepted",
      "state._tag": "account",
    });
    yield* actor.send.setEmail({ value: "user@example.com" });
    yield* actor.send.setPassword({ value: "example!" });
    assert.deepNestedInclude(yield* actor.send.next(), {
      _tag: "Accepted",
      "state._tag": "profile",
    });
    yield* actor.send.setName({ value: "Ada" });
    yield* actor.send.setRole({ value: "developer" });
    yield* actor.send.next();
    yield* actor.send.submit();
    yield* TestClock.adjust(900);
    yield* actor.states.pipe(Core.waitFor(Signup.SubmitFailed));
    yield* actor.send.retry();
    yield* TestClock.adjust(900);
    yield* actor.states.pipe(Core.waitFor(Signup.Done));
    assert.deepInclude(yield* actor.state, { _tag: "done", attempts: 2, error: null });
  }),
);

it.effect("search cancels a stale query and wraps selection", () =>
  Effect.gen(function* () {
    const actor = yield* Adapter.createActor(Search.machine, { initial: Search.initial });
    yield* actor.send.QUERY_CHANGED({ query: "err" });
    yield* TestClock.adjust(300);
    yield* TestClock.adjust(100);
    yield* actor.send.QUERY_CHANGED({ query: "actor" });
    yield* TestClock.adjust(300);
    yield* TestClock.adjust(600);
    yield* actor.states.pipe(Core.waitFor(Search.Results));
    yield* actor.send.HIGHLIGHT_PREV();
    assert.deepNestedInclude(yield* actor.send.CHOOSE(), {
      _tag: "Accepted",
      "state._tag": "chosen",
      "state.selected": "invoked actor",
    });
  }),
);
