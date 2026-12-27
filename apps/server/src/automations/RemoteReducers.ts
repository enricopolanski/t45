/**
 * Has the runner decide the next steps of a chart whose reducers people wrote: the server never runs
 * their code. The engine asks at once and can't wait, so an answer that isn't here yet is `Undecided`,
 * and it asks again once it is.
 */
import { REDUCED, type Reduced, type ReduceRequest } from "@t45/execution-engine/guest";
import { Undecided } from "@t45/execution-engine/settle";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { RunnerService } from "../runner/RunnerService.ts";

/** Enough for the runner to restart. */
const pauses = Schedule.max([Schedule.exponential("200 millis"), Schedule.recurs(7)]);
/** Reducers only choose and copy data, so one that takes longer never ends. */
const LONGEST = "20 seconds";
const MOST_ANSWERS = 100;
const encodeKey = Schema.encodeSync(Schema.fromJsonString(Schema.Json));

export const makeRemoteReducers = Effect.gen(function* () {
  const runner = yield* RunnerService;
  const random = yield* SecureRandom.SecureRandom;

  const ask = Effect.fnUntraced(
    function* (code: string, request: ReduceRequest) {
      const run = { runId: yield* random.uuidV4(), code, input: request, capabilities: [] };
      const event = yield* runner.runProgram(run).pipe(
        Stream.filter(({ _tag }) => _tag !== "Heartbeat" && _tag !== "Update"),
        Stream.runHead,
        Effect.map(Option.getOrUndefined),
      );
      if (event?._tag === "Message" && event.tag === REDUCED) return event.payload as Reduced;
      const reason = event?._tag === "Failed" ? event.error : event?._tag;
      return yield* Effect.die(new Error(`The runner gave no next state: ${reason}.`));
    },
    Effect.timeoutOrElse({
      duration: LONGEST,
      orElse: () => Effect.succeed<Reduced>({ error: "Choosing the next step took too long." }),
    }),
    Effect.sandbox,
    Effect.retry(pauses),
    Effect.orDie,
  );

  /** Reducers are pure, so the state that one chose once is its answer to the same request. */
  return (bundle: string) => {
    const answers = new Map<string, Reduced>();
    return (request: ReduceRequest): Schema.Json => {
      const key = encodeKey(request);
      const answer = answers.get(key);
      if (answer === undefined)
        throw new Undecided(
          Effect.map(ask(bundle, request), (answer) => {
            if (answers.size >= MOST_ANSWERS) answers.clear();
            answers.set(key, answer);
          }),
        );
      if ("state" in answer) return answer.state;
      // Told once: a busy runner may be fast enough the next time.
      answers.delete(key);
      throw new Error(answer.error);
    };
  };
});
