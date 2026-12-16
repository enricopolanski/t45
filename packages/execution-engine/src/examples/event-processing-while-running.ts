import { Deferred, Effect } from "effect";

import * as Adapter from "../adapter.ts";
import * as Core from "../core.ts";
import * as Console from "effect/Console";

class AwaitingApproval extends Core.State<AwaitingApproval>()("AwaitingApproval", {}) {}
class Publishing extends Core.State<Publishing>()("Publishing", {}) {}
class Cancelled extends Core.State<Cancelled>()("Cancelled", {}) {}

class DocumentState extends Core.State<DocumentState>()(
  "DocumentState",
  {},
  {
    states: [AwaitingApproval, Publishing, Cancelled],
    initial: AwaitingApproval,
  },
) {}

class Messages extends Core.MessageGroup.make(
  Core.Message.make("APPROVE"),
  Core.Message.make("CANCEL"),
) {}

class DocumentActor extends Core.Actor<DocumentActor>()(
  "DocumentActor",
  {},
  {
    state: DocumentState,
    messages: Messages,
    transitions: [
      Core.transition(AwaitingApproval, "APPROVE", Publishing),
      Core.transition(Publishing, "CANCEL", Cancelled),
    ],
  },
) {}

const program = Effect.gen(function* () {
  const started = yield* Deferred.make<void>();
  const interrupted = yield* Deferred.make<void>();

  // Stand in for a PDF generator that is still working when CANCEL arrives.
  const generatePdf = Effect.never.pipe(
    Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)),
  );

  const document = DocumentActor.implement({
    APPROVE: ({ updateState }) =>
      Effect.gen(function* () {
        yield* updateState(() => new Publishing({}));
        yield* Deferred.succeed(started, undefined);
        return yield* generatePdf;
      }),
    CANCEL: ({ updateState }) => updateState(() => new Cancelled({})),
  });

  const actor = yield* Adapter.createActor(document);
  yield* Effect.forkChild(actor.send.APPROVE());
  yield* Deferred.await(started);
  yield* Console.log("PDF generation started. Sending CANCEL…");

  // Currently CANCEL waits for APPROVE to finish, so neither can complete.
  yield* actor.send.CANCEL();
  yield* Console.log("CANCEL returned. Waiting for PDF generation to stop…");
  yield* Deferred.await(interrupted);
  if (actor.getState()._tag !== "Cancelled") {
    return yield* Effect.die("FAIL — Expected the document to be Cancelled.");
  }
  yield* Console.log("PASS — PDF generation stopped and the document is Cancelled.");
});

await Effect.runPromise(
  program.pipe(
    Effect.timeout("2 seconds"),
    Effect.scoped,
    Effect.catchTags({
      TimeoutError: () =>
        Effect.gen(function* () {
          yield* Console.error("FAIL — Cancellation did not finish within 2 seconds.");
          process.exitCode = 1;
        }),
    }),
  ),
);
