import * as NodeAssert from "node:assert/strict";
import { Console, Deferred, Effect, Schema } from "effect";

import * as Adapter from "../adapter.ts";
import * as Core from "../core.ts";

class AwaitingApproval extends Core.State<AwaitingApproval>()("AwaitingApproval", {}) {}
class Publishing extends Core.State<Publishing>()("Publishing", {}) {}
class Published extends Core.State<Published>()("Published", { url: Schema.String }) {}
class Rejected extends Core.State<Rejected>()("Rejected", { reason: Schema.String }) {}
class Failed extends Core.State<Failed>()("Failed", { reason: Schema.String }) {}
class Cancelled extends Core.State<Cancelled>()("Cancelled", {}) {}

class DocumentState extends Core.State<DocumentState>()(
  "DocumentState",
  {},
  {
    states: [AwaitingApproval, Publishing, Published, Rejected, Failed, Cancelled],
    initial: AwaitingApproval,
  },
) {}

class Messages extends Core.MessageGroup.make(
  Core.Message.make("APPROVE"),
  Core.Message.make("CANCEL"),
) {}

class GeneratePdf extends Core.Program<GeneratePdf>()("GeneratePdf", {
  outgoing: Core.MessageGroup.make(
    Core.Message.make("PDF_GENERATED", { payload: { url: Schema.String } }),
    Core.Message.make("PDF_REJECTED", { payload: { reason: Schema.String } }),
  ),
}) {}

const DocumentActor = Core.Actor()("DocumentActor", { incoming: Messages }).statechart({
  state: DocumentState,
  transitions: [
    Core.transition({
      from: AwaitingApproval,
      to: Publishing,
      tag: "APPROVE",
      triggers: GeneratePdf,
    }),
    Core.transition({ from: Publishing, to: Published, tag: "PDF_GENERATED" }),
    Core.transition({ from: Publishing, to: Rejected, tag: "PDF_REJECTED" }),
    Core.transition({ from: Publishing, to: Failed, when: GeneratePdf.Failed }),
    Core.transition({ from: Publishing, to: Failed, when: GeneratePdf.Stopped }),
    Core.transition({ from: Publishing, to: Cancelled, tag: "CANCEL" }),
  ],
});

const reducers = DocumentActor.reducers({
  APPROVE: () => new Publishing(),
  PDF_GENERATED: ({ payload }) => new Published(payload),
  PDF_REJECTED: ({ payload }) => new Rejected(payload),
  GeneratePdf: {
    Failed: ({ payload }) => new Failed({ reason: payload.error }),
    Stopped: ({ payload }) => new Failed({ reason: payload._tag }),
  },
  CANCEL: () => new Cancelled(),
});

function startPublishing(generatePdf: Core.Code<typeof GeneratePdf.definition, never>) {
  return Effect.gen(function* () {
    const document = DocumentActor.implement({ reducers, programs: { GeneratePdf: generatePdf } });
    const actor = yield* Adapter.createActor(document);
    yield* actor.send.APPROVE();
    return {
      actor,
      outcome: actor.states.pipe(Core.waitFor(Published, Rejected, Failed, Cancelled)),
    };
  });
}

const succeedingProgram = Effect.gen(function* () {
  const url = "https://example.com/document.pdf";
  const { outcome } = yield* startPublishing(
    GeneratePdf.implement({ run: ({ emit }) => emit.PDF_GENERATED({ url }) }),
  );
  NodeAssert.deepEqual(yield* outcome, new Published({ url }));
  yield* Console.log(`PASS — Published at ${url}`);
});

const rejectedProgram = Effect.gen(function* () {
  const reason = "the document template is missing.";
  const { outcome } = yield* startPublishing(
    GeneratePdf.implement({ run: ({ emit }) => emit.PDF_REJECTED({ reason }) }),
  );
  NodeAssert.deepEqual(yield* outcome, new Rejected({ reason }));
  yield* Console.log(`PASS — Rejected because ${reason}`);
});

const failingProgram = Effect.gen(function* () {
  const reason = "the PDF service crashed.";
  const { outcome } = yield* startPublishing(
    GeneratePdf.implement({ run: () => Effect.die(new Error(reason)) }),
  );
  NodeAssert.deepEqual(yield* outcome, new Failed({ reason }));
  yield* Console.log(`PASS — Failed because ${reason}`);
});

const cancelledProgram = Effect.gen(function* () {
  const started = yield* Deferred.make<void>();
  const interrupted = yield* Deferred.make<void>();

  const generatePdf = Effect.andThen(Deferred.succeed(started, undefined), Effect.never).pipe(
    Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)),
  );

  const { actor, outcome } = yield* startPublishing(
    GeneratePdf.implement({ run: () => generatePdf }),
  );
  yield* Deferred.await(started);
  yield* actor.send.CANCEL();
  NodeAssert.deepEqual(yield* outcome, new Cancelled());
  yield* Deferred.await(interrupted);
  yield* Console.log("PASS — Cancelled while PDF generation was running.");
});

for (const program of [succeedingProgram, rejectedProgram, failingProgram, cancelledProgram]) {
  await Effect.runPromise(program.pipe(Effect.timeout("2 seconds"), Effect.scoped));
}
