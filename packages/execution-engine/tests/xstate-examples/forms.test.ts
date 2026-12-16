import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import * as Adapter from "../../src/adapter.ts";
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
    yield* actor.send.CELSIUS({ value: "0" });
    assert.deepInclude(yield* actor.getState(), { _tag: "reading", tempF: 32 });
    yield* actor.send.FAHRENHEIT({ value: "212" });
    assert.deepInclude(yield* actor.getState(), { _tag: "reading", tempC: 100 });
    yield* actor.send.CELSIUS({ value: "" });
    assert.deepInclude(yield* actor.getState(), { _tag: "reading", tempF: "" });
  }),
);

it.effect("rounded-temperature rounds conversions and ignores invalid input", () =>
  Effect.gen(function* () {
    const actor = yield* Adapter.createActor(RoundedTemperature.machine, {
      initial: RoundedTemperature.initial,
    });
    yield* actor.send.changeC({ value: "21" });
    yield* actor.send.changeF({ value: "oops" });
    assert.deepInclude(yield* actor.getState(), { _tag: "reading", celsius: 21, fahrenheit: 70 });
    yield* actor.send.changeF({ value: "32" });
    assert.deepInclude(yield* actor.getState(), { _tag: "reading", celsius: 0 });
  }),
);

it.effect("form validates both steps and preserves input on back", () =>
  Effect.gen(function* () {
    const actor = yield* Adapter.createActor(Form.machine, { initial: Form.initial });
    yield* actor.send.NEXT();
    assert.deepInclude(yield* actor.getState(), { _tag: "name", error: "name is required" });
    yield* actor.send.FILL({ value: "Alex" });
    yield* actor.send.NEXT();
    yield* actor.send.FILL({ value: "bad" });
    yield* actor.send.NEXT();
    assert.deepInclude(yield* actor.getState(), { _tag: "email", error: "email is invalid" });
    yield* actor.send.FILL({ value: "a@b" });
    yield* actor.send.NEXT();
    yield* actor.send.BACK();
    yield* actor.send.NEXT();
    yield* actor.send.NEXT();
    assert.deepInclude(yield* actor.getState(), { _tag: "done", name: "Alex", email: "a@b" });
  }),
);

it.effect("crud edits and deletes only the selected entry", () =>
  Effect.gen(function* () {
    const actor = yield* Adapter.createActor(Crud.machine, { initial: Crud.initial });
    yield* actor.send.select({ id: "entry-1" });
    yield* actor.send.name({ value: "Anne" });
    yield* actor.send.update();
    yield* actor.send.delete();
    assert.deepInclude(yield* actor.getState(), {
      _tag: "directory",
      selectedId: null,
      entries: [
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
    assert.deepInclude(yield* actor.getState(), { _tag: "editing" });
    yield* TestClock.adjust(200);
    yield* actor.send.type({ value: "abc" });
    yield* actor.send.undo();
    assert.deepInclude(yield* actor.getState(), { _tag: "idle", present: "ab" });
    yield* actor.send.redo();
    assert.deepInclude(yield* actor.getState(), { _tag: "idle", present: "abc" });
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
    yield* actor.send.submit();
    assert.deepInclude(yield* actor.getState(), { _tag: "editing" });
    yield* actor.send.rate({ rating: 4 });
    yield* actor.send.comment({ comment: "useful" });
    yield* actor.send.submit();
    yield* actor.waitFor(Feedback.Failed);
    yield* TestClock.adjust(3000);
    yield* actor.waitFor(Feedback.Submitted);
    assert.deepInclude(yield* actor.getState(), { _tag: "submitted", id: "ok" });
  }),
);

it.effect("migration submits complete feedback once", () =>
  Effect.gen(function* () {
    const actor = yield* Adapter.createActor(Migration.machine, { initial: Migration.initial });
    yield* actor.send.rate({ rating: 5 });
    yield* actor.send.comment({ comment: "nice" });
    yield* actor.send.submit();
    yield* TestClock.adjust(50);
    yield* actor.waitFor(Migration.Submitted);
    assert.deepInclude(yield* actor.getState(), { _tag: "submitted", id: "fb-5" });
  }),
);

it.effect("authentication expires on failed refresh and lets the user retry", () =>
  Effect.gen(function* () {
    const actor = yield* Adapter.createActor(Authentication.machine, {
      initial: Authentication.initial,
    }).pipe(
      Effect.provideService(Authentication.Sessions, {
        login: (user) => Effect.succeed({ user, token: "demo", expiresAt: 10000 }),
        refresh: () => Effect.fail("expired"),
      }),
    );
    yield* actor.send.submit({ email: "a@example.com", password: "demo" });
    yield* actor.waitFor(Authentication.Idle);
    yield* TestClock.adjust(4000);
    yield* actor.waitFor(Authentication.SessionExpired);
    yield* actor.send.retry();
    assert.deepInclude(yield* actor.getState(), { _tag: "loggedOut", error: "expired" });
  }),
);

it.effect("signup validates each step and retries a failed signup", () =>
  Effect.gen(function* () {
    const actor = yield* Adapter.createActor(Signup.machine, { initial: Signup.initial });
    yield* actor.send.next();
    assert.deepInclude(yield* actor.getState(), { _tag: "account" });
    yield* actor.send.setEmail({ value: "user@example.com" });
    yield* actor.send.setPassword({ value: "example!" });
    yield* actor.send.next();
    assert.deepInclude(yield* actor.getState(), { _tag: "profile" });
    yield* actor.send.setName({ value: "Ada" });
    yield* actor.send.setRole({ value: "developer" });
    yield* actor.send.next();
    yield* actor.send.submit();
    yield* TestClock.adjust(900);
    yield* actor.waitFor(Signup.SubmitFailed);
    yield* actor.send.retry();
    yield* TestClock.adjust(900);
    yield* actor.waitFor(Signup.Done);
    assert.deepInclude(yield* actor.getState(), { _tag: "done", attempts: 2, error: null });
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
    yield* actor.waitFor(Search.Results);
    yield* actor.send.HIGHLIGHT_PREV();
    yield* actor.send.CHOOSE();
    assert.deepInclude(yield* actor.getState(), { _tag: "chosen", selected: "invoked actor" });
  }),
);
