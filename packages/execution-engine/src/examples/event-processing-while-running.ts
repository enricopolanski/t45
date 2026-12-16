import * as NodeAssert from "node:assert/strict";
import { Console, Deferred, Effect, Schema } from "effect";

import * as Adapter from "../adapter.ts";
import * as Core from "../core.ts";

class AwaitingApproval extends Core.State<AwaitingApproval>()("AwaitingApproval", {}) {}
class Publishing extends Core.State<Publishing>()("Publishing", {}) {}
class Published extends Core.State<Published>()("Published", { url: Schema.String }) {}
class Failed extends Core.State<Failed>()("Failed", { reason: Schema.String }) {}
class Cancelled extends Core.State<Cancelled>()("Cancelled", {}) {}

class DocumentState extends Core.State<DocumentState>()(
  "DocumentState",
  {},
  {
    states: [AwaitingApproval, Publishing, Published, Failed, Cancelled],
    initial: AwaitingApproval,
  },
) {}

class Messages extends Core.MessageGroup.make(
  Core.Message.make("APPROVE"),
  Core.Message.make("CANCEL"),
) {}

class GeneratePdf extends Core.Program<GeneratePdf>()("GeneratePdf", {
  output: Schema.String,
  failure: Schema.String,
}) {}

export class DocumentActor extends Core.Actor<DocumentActor>()(
  "DocumentActor",
  {},
  {
    state: DocumentState,
    messages: Messages,
    transitions: [
      Core.transition({
        from: AwaitingApproval,
        to: Publishing,
        tag: "APPROVE",
        triggers: Core.invoke(GeneratePdf, { onDone: Published, onFailure: Failed }),
      }),
      Core.transition({ from: Publishing, to: Cancelled, tag: "CANCEL" }),
    ],
  },
) {}

const reducers = DocumentActor.reducers({
  APPROVE: () => new Publishing(),
  GeneratePdf: {
    done: ({ payload: url }) => new Published({ url }),
    failed: ({ payload: reason }) => new Failed({ reason }),
  },
  CANCEL: () => new Cancelled(),
});

function startPublishing(generatePdf: Effect.Effect<string, string>) {
  return Effect.gen(function* () {
    const document = DocumentActor.implement({
      reducers,
      programs: { GeneratePdf: () => generatePdf },
    });
    const actor = yield* Adapter.createActor(document);
    yield* actor.send.APPROVE();
    return { actor, outcome: actor.waitFor(Published, Failed, Cancelled) };
  });
}

const succeedingProgram = Effect.gen(function* () {
  const url = "https://example.com/document.pdf";
  const { outcome } = yield* startPublishing(Effect.succeed(url));
  NodeAssert.deepEqual(yield* outcome, new Published({ url }));
  yield* Console.log(`PASS — Published at ${url}`);
});

const failingProgram = Effect.gen(function* () {
  const reason = "the document template is missing.";
  const { outcome } = yield* startPublishing(Effect.fail(reason));
  NodeAssert.deepEqual(yield* outcome, new Failed({ reason }));
  yield* Console.log(`PASS — Failed because ${reason}`);
});

const cancelledProgram = Effect.gen(function* () {
  const started = yield* Deferred.make<void>();
  const interrupted = yield* Deferred.make<void>();

  const generatePdf = Effect.andThen(Deferred.succeed(started, undefined), Effect.never).pipe(
    Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)),
  );

  const { actor, outcome } = yield* startPublishing(generatePdf);
  yield* Deferred.await(started);
  yield* actor.send.CANCEL();
  NodeAssert.deepEqual(yield* outcome, new Cancelled());
  yield* Deferred.await(interrupted);
  yield* Console.log("PASS — Cancelled while PDF generation was running.");
});

for (const program of [succeedingProgram, failingProgram, cancelledProgram]) {
  await Effect.runPromise(program.pipe(Effect.timeout("2 seconds"), Effect.scoped));
}
