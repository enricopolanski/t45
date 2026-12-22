import { AccessDenied, Authorization, CurrentActor } from "@t45/contracts/auth/Authorization";
import { Chats } from "@t45/contracts/resources/Chats";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import { ChatService } from "./ChatService.ts";

export const layer = Chats.middleware(Authorization).toLayer(
  Effect.gen(function* () {
    const chats = yield* ChatService;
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
          yield* chats.report(actor.chatId, message);
        }),
      "chats.writeRunReport": (report) =>
        Effect.gen(function* () {
          const actor = yield* CurrentActor;
          if (actor.chatId === undefined)
            return yield* new AccessDenied({
              message: "Only a running agent can write its run's report.",
            });
          yield* chats.writeRunReport(actor.chatId, report);
        }),
      "chats.returnRunResult": ({ result }) =>
        Effect.gen(function* () {
          const { chatId } = yield* CurrentActor;
          if (chatId === undefined)
            return yield* new AccessDenied({
              message: "Only a running agent can return its run's result.",
            });
          yield* chats.returnRunResult(chatId, result);
        }),
      "chats.listTargets": () => Effect.flatMap(currentMember, chats.listTargets),
      "chats.getStepChat": asMember(chats.getStepChat),
      "chats.getChartAutomationChat": asMember(chats.getChartAutomationChat),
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
      "chats.delete": asMember(chats.delete),
    });
  }),
);
