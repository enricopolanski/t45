import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import * as Adapter from "../../src/adapter.ts";
import * as Core from "../../src/core.ts";
import * as Auction from "../../src/examples/xstate-examples/auction.ts";
import * as Batch from "../../src/examples/xstate-examples/batch.ts";
import * as Checkout from "../../src/examples/xstate-examples/checkout.ts";
import * as Deadline from "../../src/examples/xstate-examples/deadline.ts";
import * as Expense from "../../src/examples/xstate-examples/expense.ts";
import * as Fulfillment from "../../src/examples/xstate-examples/fulfillment.ts";
import * as LongApproval from "../../src/examples/xstate-examples/long-approval.ts";
import * as ModelCheckout from "../../src/examples/xstate-examples/model-checkout.ts";
import * as Order from "../../src/examples/xstate-examples/order.ts";
import * as ParallelChecks from "../../src/examples/xstate-examples/parallel-checks.ts";
import * as Polling from "../../src/examples/xstate-examples/polling.ts";
import * as Provision from "../../src/examples/xstate-examples/provision.ts";
import * as RateLimiter from "../../src/examples/xstate-examples/rate-limiter.ts";
import * as RetryPolicy from "../../src/examples/xstate-examples/retry-policy.ts";

it.effect("checkout rejects empty carts and resets paid orders", () =>
  Effect.gen(function* () {
    const actor = yield* Adapter.createActor(Checkout.machine, { initial: Checkout.initial });
    assert.deepNestedInclude(yield* actor.send.pay(), {
      _tag: "Accepted",
      "state._tag": "shopping",
      "state.items": 0,
    });
    yield* actor.send.addItem();
    assert.deepNestedInclude(yield* actor.send.pay(), {
      _tag: "Accepted",
      "state._tag": "paid",
      "state.items": 1,
    });
    assert.deepNestedInclude(yield* actor.send.reset(), {
      _tag: "Accepted",
      "state._tag": "shopping",
      "state.items": 0,
    });
  }),
);

it.effect("expense auto-approves at the threshold", () =>
  Effect.gen(function* () {
    const actor = yield* Adapter.createActor(Expense.machine, { initial: Expense.initial });
    yield* actor.send.submit({ amount: 100 });
    assert.deepNestedInclude(yield* actor.send.pay(), {
      _tag: "Accepted",
      "state._tag": "paid",
      "state.amount": 100,
      "state.approver": "auto",
    });
  }),
);

it.effect("expense requires review above the threshold", () =>
  Effect.gen(function* () {
    const actor = yield* Adapter.createActor(Expense.machine, { initial: Expense.initial });
    yield* actor.send.submit({ amount: 101 });
    assert.deepEqual(
      yield* actor.send.pay(),
      new Core.Refused({ reason: '"inReview" has no transition for "pay".' }),
    );
    assert.deepInclude(yield* actor.state, { _tag: "inReview" });
    assert.deepNestedInclude(yield* actor.send.reject({ reason: "over budget" }), {
      _tag: "Accepted",
      "state._tag": "rejected",
      "state.amount": 101,
      "state.reason": "over budget",
    });
  }),
);

it.effect("expense keeps the approver on payment", () =>
  Effect.gen(function* () {
    const actor = yield* Adapter.createActor(Expense.machine, { initial: Expense.initial });
    yield* actor.send.submit({ amount: 200 });
    yield* actor.send.approve({ approver: "Jo" });
    assert.deepNestedInclude(yield* actor.send.pay(), {
      _tag: "Accepted",
      "state._tag": "paid",
      "state.approver": "Jo",
    });
  }),
);

it.effect("fulfillment keeps carrier and amount through delivery", () =>
  Effect.gen(function* () {
    const actor = yield* Adapter.createActor(Fulfillment.machine, { initial: Fulfillment.initial });
    yield* actor.send.pay({ amount: 30 });
    yield* actor.send.ship({ carrier: "Post" });
    assert.deepEqual(
      yield* actor.send.cancel({ reason: "too late" }),
      new Core.Refused({ reason: '"shipped" has no transition for "cancel".' }),
    );
    assert.deepNestedInclude(yield* actor.send.deliver(), {
      _tag: "Accepted",
      "state._tag": "delivered",
      "state.carrier": "Post",
      "state.paid": 30,
    });
  }),
);

it.effect("fulfillment retains payment when cancelled before shipment", () =>
  Effect.gen(function* () {
    const actor = yield* Adapter.createActor(Fulfillment.machine, { initial: Fulfillment.initial });
    yield* actor.send.pay({ amount: 30 });
    assert.deepNestedInclude(yield* actor.send.cancel({ reason: "duplicate" }), {
      _tag: "Accepted",
      "state._tag": "cancelled",
      "state.paid": 30,
      "state.cancelReason": "duplicate",
    });
  }),
);

it.effect("order preserves failed attempts through delivery", () =>
  Effect.gen(function* () {
    const actor = yield* Adapter.createActor(Order.machine, { initial: Order.initial });
    assert.deepNestedInclude(yield* actor.send.CHECKOUT(), {
      _tag: "Accepted",
      "state._tag": "cart",
    });
    yield* actor.send.ADD_ITEM();
    yield* actor.send.CHECKOUT();
    yield* actor.send.PAYMENT_FAILED();
    yield* actor.send.PAYMENT_OK();
    yield* actor.send.SHIP();
    assert.deepNestedInclude(yield* actor.send.DELIVER(), {
      _tag: "Accepted",
      "state._tag": "delivered",
      "state.items": 1,
      "state.attempts": 1,
    });
  }),
);

it.effect("order allows cancellation before payment", () =>
  Effect.gen(function* () {
    const actor = yield* Adapter.createActor(Order.machine, { initial: Order.initial });
    yield* actor.send.ADD_ITEM();
    yield* actor.send.CHECKOUT();
    assert.deepNestedInclude(yield* actor.send.CANCEL(), {
      _tag: "Accepted",
      "state._tag": "cancelled",
    });
  }),
);

it.effect("model-checkout recovers from invalid ZIP and declined card", () =>
  Effect.gen(function* () {
    const actor = yield* Adapter.createActor(ModelCheckout.machine, {
      initial: ModelCheckout.initial,
    });
    yield* actor.send.startCheckout();
    assert.deepNestedInclude(yield* actor.send.submitAddress({ zip: "12" }), {
      _tag: "Accepted",
      "state._tag": "shipping",
      "state.error": "Enter a 5-digit ZIP code",
    });
    yield* actor.send.submitAddress({ zip: "10001" });
    assert.deepNestedInclude(yield* actor.send.pay({ card: "50" }), {
      _tag: "Accepted",
      "state._tag": "declined",
      "state.error": "Card declined",
    });
    yield* actor.send.retry();
    assert.deepNestedInclude(yield* actor.send.pay({ card: "40" }), {
      _tag: "Accepted",
      "state._tag": "confirmed",
      "state.paid": true,
      "state.zip": "10001",
    });
  }),
);

it.effect("auction keeps only increasing bids until close", () =>
  Effect.gen(function* () {
    const actor = yield* Adapter.createActor(Auction.machine, { initial: Auction.initial });
    yield* actor.send.bid({ bidder: "A", amount: 10 });
    yield* actor.send.bid({ bidder: "B", amount: 9 });
    yield* actor.send.bid({ bidder: "C", amount: 14 });
    yield* TestClock.adjust(2000);
    assert.deepInclude(yield* actor.state, {
      _tag: "closed",
      bidCount: 2,
      winner: { bidder: "C", amount: 14 },
    });
  }),
);

it.effect("parallel-checks waits for the slowest check", () =>
  Effect.gen(function* () {
    const actor = yield* Adapter.createActor(ParallelChecks.machine, {
      initial: ParallelChecks.initial,
    });
    yield* TestClock.adjust(300);
    const first = yield* actor.states.pipe(Core.waitFor(ParallelChecks.Checking));
    assert.equal(first.inventory._tag, "done");
    assert.equal(first.payment._tag, "running");
    assert.equal(first.fraud._tag, "running");
    yield* TestClock.adjust(599);
    const second = yield* actor.states.pipe(Core.waitFor(ParallelChecks.Checking));
    assert.deepEqual(second.inventory, first.inventory);
    assert.equal(second.fraud._tag, "done");
    assert.equal(second.payment._tag, "running");
    yield* TestClock.adjust(1);
    yield* actor.states.pipe(Core.waitFor(ParallelChecks.Approved));
    assert.deepInclude(yield* actor.state, {
      _tag: "approved",
      inventory: "in stock",
      payment: "authorized",
      fraud: "clean",
    });
  }),
);

it.effect("polling waits between requests until the job succeeds", () =>
  Effect.gen(function* () {
    let polls = 0;
    const actor = yield* Adapter.createActor(Polling.machine, { initial: Polling.initial }).pipe(
      Effect.provideService(Polling.Jobs, {
        submit: () => Effect.succeed("42"),
        status: () => Effect.succeed(++polls === 3 ? "succeeded" : "running"),
      }),
    );
    yield* actor.states.pipe(Core.waitFor(Polling.Polling));
    yield* TestClock.adjust(500);
    yield* TestClock.adjust(500);
    yield* TestClock.adjust(500);
    yield* actor.states.pipe(Core.waitFor(Polling.Succeeded));
    assert.deepInclude(yield* actor.state, { _tag: "succeeded", polls: 3, jobId: "42" });
  }),
);

it.effect("long-approval expires after two reminders", () =>
  Effect.gen(function* () {
    const actor = yield* Adapter.createActor(LongApproval.machine, {
      initial: LongApproval.initial,
    });
    yield* TestClock.adjust(100);
    yield* actor.states.pipe(Core.waitFor(LongApproval.AwaitingDecision));
    yield* TestClock.adjust(700);
    yield* TestClock.adjust(100);
    yield* actor.states.pipe(Core.waitFor(LongApproval.AwaitingDecision));
    yield* TestClock.adjust(700);
    yield* TestClock.adjust(100);
    yield* actor.states.pipe(Core.waitFor(LongApproval.LastChance));
    yield* TestClock.adjust(700);
    assert.deepInclude(yield* actor.state, { _tag: "expired", reminders: 2 });
  }),
);

it.effect("long-approval records the decision and stops reminding", () =>
  Effect.gen(function* () {
    const actor = yield* Adapter.createActor(LongApproval.machine, {
      initial: LongApproval.initial,
    });
    yield* TestClock.adjust(100);
    yield* actor.states.pipe(Core.waitFor(LongApproval.AwaitingDecision));
    yield* actor.send.reject({ reason: "late" });
    yield* TestClock.adjust(100);
    yield* actor.states.pipe(Core.waitFor(LongApproval.Settled));
    assert.deepInclude(yield* actor.state, {
      _tag: "settled",
      outcome: "rejected: late",
      reminders: 0,
    });
  }),
);

it.effect("rate-limiter serves queued requests FIFO", () =>
  Effect.gen(function* () {
    const actor = yield* Adapter.createActor(RateLimiter.machine, { initial: RateLimiter.initial });
    yield* actor.send.acquire({ id: "0" });
    yield* actor.send.acquire({ id: "1" });
    yield* actor.send.acquire({ id: "2" });
    yield* actor.send.acquire({ id: "3" });
    yield* actor.send.acquire({ id: "4" });
    yield* actor.send.acquire({ id: "5" });
    yield* actor.send.acquire({ id: "6" });
    yield* actor.send.acquire({ id: "7" });
    yield* actor.send.acquire({ id: "8" });
    assert.deepNestedInclude(yield* actor.send.acquire({ id: "9" }), {
      _tag: "Accepted",
      "state._tag": "open",
      "state.tokens": 0,
      "state.waiting": ["3", "4", "5", "6", "7", "8", "9"],
    });
    yield* TestClock.adjust(1400);
    assert.deepInclude(yield* actor.state, {
      _tag: "drained",
      granted: ["0", "1", "2", "3", "4", "5", "6", "7", "8", "9"],
    });
  }),
);

it.effect("deadline keeps a single deadline across confirmation", () =>
  Effect.gen(function* () {
    const actor = yield* Adapter.createActor(Deadline.machine, { initial: Deadline.initial });
    yield* TestClock.adjust(1500);
    yield* actor.send.confirm();
    yield* TestClock.adjust(500);
    assert.deepInclude(yield* actor.state, { _tag: "cancelling" });
    yield* TestClock.adjust(200);
    yield* actor.states.pipe(Core.waitFor(Deadline.Cancelled));
    assert.deepInclude(yield* actor.state, { _tag: "cancelled" });
  }),
);

it.effect("deadline allows shipment only after confirmation", () =>
  Effect.gen(function* () {
    const actor = yield* Adapter.createActor(Deadline.machine, { initial: Deadline.initial });
    assert.deepNestedInclude(yield* actor.send.ship(), {
      _tag: "Accepted",
      "state._tag": "awaitingConfirmation",
    });
    yield* actor.send.confirm();
    assert.deepNestedInclude(yield* actor.send.ship(), {
      _tag: "Accepted",
      "state._tag": "completed",
    });
  }),
);

it.effect("retry-policy backs off exponentially before a successful attempt", () =>
  Effect.gen(function* () {
    let calls = 0;
    const actor = yield* Adapter.createActor(RetryPolicy.machine, {
      initial: RetryPolicy.initial,
    }).pipe(
      Effect.provideService(RetryPolicy.Records, {
        store: () => (++calls < 3 ? Effect.fail("offline") : Effect.succeed("record")),
      }),
    );
    yield* actor.states.pipe(Core.waitFor(RetryPolicy.BackingOff));
    yield* TestClock.adjust(199);
    assert.deepInclude(yield* actor.state, { _tag: "backingOff", attempts: 1 });
    yield* TestClock.adjust(1);
    yield* actor.states.pipe(Core.waitFor(RetryPolicy.BackingOff));
    yield* TestClock.adjust(399);
    assert.deepInclude(yield* actor.state, { _tag: "backingOff", attempts: 2 });
    yield* TestClock.adjust(1);
    yield* actor.states.pipe(Core.waitFor(RetryPolicy.Stored));
    assert.deepInclude(yield* actor.state, {
      _tag: "stored",
      recordId: "record",
      attempts: 2,
    });
  }),
);

it.effect("retry-policy gives up after five failed calls", () =>
  Effect.gen(function* () {
    const actor = yield* Adapter.createActor(RetryPolicy.machine, {
      initial: RetryPolicy.initial,
    }).pipe(Effect.provideService(RetryPolicy.Records, { store: () => Effect.fail("offline") }));
    yield* actor.states.pipe(Core.waitFor(RetryPolicy.BackingOff));
    yield* TestClock.adjust(200);
    yield* TestClock.adjust(400);
    yield* TestClock.adjust(800);
    yield* TestClock.adjust(1600);
    yield* actor.states.pipe(Core.waitFor(RetryPolicy.GaveUp));
    assert.deepInclude(yield* actor.state, { _tag: "gaveUp", attempts: 5, error: "offline" });
  }),
);

it.effect("provision compensates a missing item", () =>
  Effect.gen(function* () {
    const actor = yield* Adapter.createActor(Provision.machine, { initial: Provision.initial });
    yield* TestClock.adjust(200);
    yield* actor.states.pipe(Core.waitFor(Provision.Failed));
    assert.deepInclude(yield* actor.state, {
      _tag: "failed",
      id: "A",
      problem: "MissingItem",
    });
  }),
);

it.effect("batch settles every order despite individual failures", () =>
  Effect.gen(function* () {
    const actor = yield* Adapter.createActor(Batch.machine, { initial: Batch.initial });
    yield* TestClock.adjust(200);
    const { results } = yield* actor.states.pipe(Core.waitFor(Batch.Done));
    assert.sameDeepMembers(
      [...results],
      [
        { id: "A", status: "provisioned" },
        { id: "B", status: "failed: MissingItem" },
        { id: "C", status: "failed: InvalidQuantity" },
      ],
    );
  }),
);
