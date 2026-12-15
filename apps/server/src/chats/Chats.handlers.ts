import { AccessDenied, Authorization, CurrentActor } from "@t45/contracts/auth/Authorization";
import { AgentRunInput } from "@t45/contracts/models/AgentProgram";
import { ResultRefused } from "@t45/contracts/models/Automation";
import { Refused } from "@t45/contracts/models/Chat";
import { checkValue } from "@t45/contracts/models/ValueSchema";
import { Chats } from "@t45/contracts/resources/Chats";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { Runtime } from "../runtime/Runtime.ts";
import { ChatService } from "./ChatService.ts";

const decodeRunInput = Schema.decodeUnknownSync(Schema.toCodecJson(AgentRunInput));

export const layer = Chats.middleware(Authorization).toLayer(
  Effect.gen(function* () {
    const chats = yield* ChatService;
    const runtime = yield* Runtime;
    const currentMember = Effect.map(CurrentActor, ({ id, role }) => ({ userId: id, role }));
    const asMember =
      <I, A, E>(
        call: (input: I, member: Effect.Success<typeof currentMember>) => Effect.Effect<A, E>,
      ) =>
      (input: I) =>
        Effect.flatMap(currentMember, (member) => call(input, member));

    return Chats.of({
      "chats.report": ({ message }) =>
        Effect.gen(function* () {
          const actor = yield* CurrentActor;
          if (actor.chatId === undefined)
            return yield* new AccessDenied({
              message: "Only a running agent can report progress.",
            });
          yield* chats.report(actor.chatId, actor.id, message);
        }),
      "chats.writeRunReport": (report) =>
        Effect.gen(function* () {
          const actor = yield* CurrentActor;
          if (actor.chatId === undefined)
            return yield* new AccessDenied({
              message: "Only a running agent can write its run's report.",
            });
          yield* chats.writeRunReport(actor.chatId, actor.id, report);
        }),
      "chats.returnRunResult": ({ result }) =>
        Effect.gen(function* () {
          const { id, chatId } = yield* CurrentActor;
          if (chatId === undefined)
            return yield* new AccessDenied({
              message: "Only a running agent can return its run's result.",
            });
          const execution = yield* runtime.read(chatId);
          if (execution?.status !== "running") return yield* new Refused({ reason: "not_running" });
          // The run is held to the schema its input carried when it started.
          const { resultSchema } = decodeRunInput(execution.input);
          if (resultSchema === null) return yield* new ResultRefused({});
          const checked = checkValue(resultSchema, result);
          if (Result.isFailure(checked))
            return yield* new ResultRefused({ mismatch: checked.failure });
          yield* chats.saveRunResult(chatId, id, checked.success);
        }),
      "chats.listTargets": () => Effect.flatMap(currentMember, chats.listTargets),
      "chats.getStepChat": asMember(chats.getStepChat),
      "chats.watchList": () =>
        Stream.unwrap(Effect.map(currentMember, (member) => chats.subscribe(member))),
      "chats.watch": (input) =>
        Stream.unwrap(Effect.map(currentMember, (member) => chats.open(input, member))),
      "chats.getHistory": asMember(chats.history),
      "chats.getMessage": asMember(chats.message),
      "chats.send": asMember(chats.send),
      "chats.cancel": asMember(chats.cancel),
      "chats.answer": asMember(chats.answer),
      "chats.dismiss": asMember(chats.dismiss),
      "chats.stop": asMember(chats.stop),
      "chats.rename": asMember(chats.rename),
      "chats.resend": asMember(chats.resend),
      "chats.delete": asMember(chats.delete),
    });
  }),
);
