import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import * as Adapter from "../../src/adapter.ts";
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
    yield* actor.send.pay();
    assert.deepInclude(yield* actor.getState(), { _tag: "shopping", items: 0 });
    yield* actor.send.addItem();
    yield* actor.send.pay();
    assert.deepInclude(yield* actor.getState(), { _tag: "paid", items: 1 });
    yield* actor.send.reset();
    assert.deepInclude(yield* actor.getState(), { _tag: "shopping", items: 0 });
  }),
);

it.effect("expense auto-approves at the threshold", () =>
  Effect.gen(function* () {
    const actor = yield* Adapter.createActor(Expense.machine, { initial: Expense.initial });
    yield* actor.send.submit({ amount: 100 });
    yield* actor.send.pay();
    assert.deepInclude(yield* actor.getState(), { _tag: "paid", amount: 100, approver: "auto" });
  }),
);

it.effect("expense requires review above the threshold", () =>
  Effect.gen(function* () {
    const actor = yield* Adapter.createActor(Expense.machine, { initial: Expense.initial });
    yield* actor.send.submit({ amount: 101 });
    yield* actor.send.pay();
    assert.deepInclude(yield* actor.getState(), { _tag: "inReview" });
    yield* actor.send.reject({ reason: "over budget" });
    assert.deepInclude(yield* actor.getState(), {
      _tag: "rejected",
      amount: 101,
      reason: "over budget",
    });
  }),
);

it.effect("expense keeps the approver on payment", () =>
  Effect.gen(function* () {
    const actor = yield* Adapter.createActor(Expense.machine, { initial: Expense.initial });
    yield* actor.send.submit({ amount: 200 });
    yield* actor.send.approve({ approver: "Jo" });
    yield* actor.send.pay();
    assert.deepInclude(yield* actor.getState(), { _tag: "paid", approver: "Jo" });
  }),
);

it.effect("fulfillment keeps carrier and amount through delivery", () =>
  Effect.gen(function* () {
    const actor = yield* Adapter.createActor(Fulfillment.machine, { initial: Fulfillment.initial });
    yield* actor.send.pay({ amount: 30 });
    yield* actor.send.ship({ carrier: "Post" });
    yield* actor.send.cancel({ reason: "too late" });
    yield* actor.send.deliver();
    assert.deepInclude(yield* actor.getState(), { _tag: "delivered", carrier: "Post", paid: 30 });
  }),
);

it.effect("fulfillment retains payment when cancelled before shipment", () =>
  Effect.gen(function* () {
    const actor = yield* Adapter.createActor(Fulfillment.machine, { initial: Fulfillment.initial });
    yield* actor.send.pay({ amount: 30 });
    yield* actor.send.cancel({ reason: "duplicate" });
    assert.deepInclude(yield* actor.getState(), {
      _tag: "cancelled",
      paid: 30,
      cancelReason: "duplicate",
    });
  }),
);

it.effect("order preserves failed attempts through delivery", () =>
  Effect.gen(function* () {
    const actor = yield* Adapter.createActor(Order.machine, { initial: Order.initial });
    yield* actor.send.CHECKOUT();
    assert.deepInclude(yield* actor.getState(), { _tag: "cart" });
    yield* actor.send.ADD_ITEM();
    yield* actor.send.CHECKOUT();
    yield* actor.send.PAYMENT_FAILED();
    yield* actor.send.PAYMENT_OK();
    yield* actor.send.SHIP();
    yield* actor.send.DELIVER();
    assert.deepInclude(yield* actor.getState(), { _tag: "delivered", items: 1, attempts: 1 });
  }),
);

it.effect("order allows cancellation before payment", () =>
  Effect.gen(function* () {
    const actor = yield* Adapter.createActor(Order.machine, { initial: Order.initial });
    yield* actor.send.ADD_ITEM();
    yield* actor.send.CHECKOUT();
    yield* actor.send.CANCEL();
    assert.deepInclude(yield* actor.getState(), { _tag: "cancelled" });
  }),
);

it.effect("model-checkout recovers from invalid ZIP and declined card", () =>
  Effect.gen(function* () {
    const actor = yield* Adapter.createActor(ModelCheckout.machine, {
      initial: ModelCheckout.initial,
    });
    yield* actor.send.startCheckout();
    yield* actor.send.submitAddress({ zip: "12" });
    assert.deepInclude(yield* actor.getState(), {
      _tag: "shipping",
      error: "Enter a 5-digit ZIP code",
    });
    yield* actor.send.submitAddress({ zip: "10001" });
    yield* actor.send.pay({ card: "50" });
    assert.deepInclude(yield* actor.getState(), { _tag: "declined", error: "Card declined" });
    yield* actor.send.retry();
    yield* actor.send.pay({ card: "40" });
    assert.deepInclude(yield* actor.getState(), { _tag: "confirmed", paid: true, zip: "10001" });
  }),
);

it.effect("auction keeps only increasing bids until close", () =>
  Effect.gen(function* () {
    const actor = yield* Adapter.createActor(Auction.machine, { initial: Auction.initial });
    yield* actor.send.bid({ bidder: "A", amount: 10 });
    yield* actor.send.bid({ bidder: "B", amount: 9 });
    yield* actor.send.bid({ bidder: "C", amount: 14 });
    yield* TestClock.adjust(2000);
    assert.deepInclude(yield* actor.getState(), {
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
    const first = yield* actor.waitFor(ParallelChecks.Checking);
    assert.equal(first.inventory._tag, "done");
    assert.equal(first.payment._tag, "running");
    assert.equal(first.fraud._tag, "running");
    yield* TestClock.adjust(599);
    const second = yield* actor.waitFor(ParallelChecks.Checking);
    assert.deepEqual(second.inventory, first.inventory);
    assert.equal(second.fraud._tag, "done");
    assert.equal(second.payment._tag, "running");
    yield* TestClock.adjust(1);
    yield* actor.waitFor(ParallelChecks.Approved);
    assert.deepInclude(yield* actor.getState(), {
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
    yield* actor.waitFor(Polling.Polling);
    yield* TestClock.adjust(500);
    yield* TestClock.adjust(500);
    yield* TestClock.adjust(500);
    yield* actor.waitFor(Polling.Succeeded);
    assert.deepInclude(yield* actor.getState(), { _tag: "succeeded", polls: 3, jobId: "42" });
  }),
);

it.effect("long-approval expires after two reminders", () =>
  Effect.gen(function* () {
    const actor = yield* Adapter.createActor(LongApproval.machine, {
      initial: LongApproval.initial,
    });
    yield* TestClock.adjust(100);
    yield* actor.waitFor(LongApproval.AwaitingDecision);
    yield* TestClock.adjust(700);
    yield* TestClock.adjust(100);
    yield* actor.waitFor(LongApproval.AwaitingDecision);
    yield* TestClock.adjust(700);
    yield* TestClock.adjust(100);
    yield* actor.waitFor(LongApproval.LastChance);
    yield* TestClock.adjust(700);
    assert.deepInclude(yield* actor.getState(), { _tag: "expired", reminders: 2 });
  }),
);

it.effect("long-approval records the decision and stops reminding", () =>
  Effect.gen(function* () {
    const actor = yield* Adapter.createActor(LongApproval.machine, {
      initial: LongApproval.initial,
    });
    yield* TestClock.adjust(100);
    yield* actor.waitFor(LongApproval.AwaitingDecision);
    yield* actor.send.reject({ reason: "late" });
    yield* TestClock.adjust(100);
    yield* actor.waitFor(LongApproval.Settled);
    assert.deepInclude(yield* actor.getState(), {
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
    yield* actor.send.acquire({ id: "9" });
    assert.deepInclude(yield* actor.getState(), {
      _tag: "open",
      tokens: 0,
      waiting: ["3", "4", "5", "6", "7", "8", "9"],
    });
    yield* TestClock.adjust(1400);
    assert.deepInclude(yield* actor.getState(), {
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
    assert.deepInclude(yield* actor.getState(), { _tag: "cancelling" });
    yield* TestClock.adjust(200);
    yield* actor.waitFor(Deadline.Cancelled);
    assert.deepInclude(yield* actor.getState(), { _tag: "cancelled" });
  }),
);

it.effect("deadline allows shipment only after confirmation", () =>
  Effect.gen(function* () {
    const actor = yield* Adapter.createActor(Deadline.machine, { initial: Deadline.initial });
    yield* actor.send.ship();
    assert.deepInclude(yield* actor.getState(), { _tag: "awaitingConfirmation" });
    yield* actor.send.confirm();
    yield* actor.send.ship();
    assert.deepInclude(yield* actor.getState(), { _tag: "completed" });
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
    yield* actor.waitFor(RetryPolicy.BackingOff);
    yield* TestClock.adjust(199);
    assert.deepInclude(yield* actor.getState(), { _tag: "backingOff", attempts: 1 });
    yield* TestClock.adjust(1);
    yield* actor.waitFor(RetryPolicy.BackingOff);
    yield* TestClock.adjust(399);
    assert.deepInclude(yield* actor.getState(), { _tag: "backingOff", attempts: 2 });
    yield* TestClock.adjust(1);
    yield* actor.waitFor(RetryPolicy.Stored);
    assert.deepInclude(yield* actor.getState(), {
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
    yield* actor.waitFor(RetryPolicy.BackingOff);
    yield* TestClock.adjust(200);
    yield* TestClock.adjust(400);
    yield* TestClock.adjust(800);
    yield* TestClock.adjust(1600);
    yield* actor.waitFor(RetryPolicy.GaveUp);
    assert.deepInclude(yield* actor.getState(), { _tag: "gaveUp", attempts: 5, error: "offline" });
  }),
);

it.effect("provision compensates a missing item", () =>
  Effect.gen(function* () {
    const actor = yield* Adapter.createActor(Provision.machine, { initial: Provision.initial });
    yield* TestClock.adjust(200);
    yield* actor.waitFor(Provision.Failed);
    assert.deepInclude(yield* actor.getState(), {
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
    const { results } = yield* actor.waitFor(Batch.Done);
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
