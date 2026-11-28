import {
  AccessDenied,
  Authorization,
  CurrentActor,
  CurrentChat,
} from "@t45/contracts/auth/Authorization";
import { Chats } from "@t45/contracts/resources/Chats";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import { ChatService } from "./ChatService.ts";

export const layer = Chats.middleware(Authorization).toLayer(
  Effect.gen(function* () {
    const chats = yield* ChatService;
    const asActor =
      <I, A, E>(call: (input: I, actorId: string) => Effect.Effect<A, E>) =>
      (input: I) =>
        Effect.flatMap(CurrentActor, ({ id }) => call(input, id));

    return Chats.of({
      "chats.report": ({ message }) =>
        Effect.gen(function* () {
          const chatId = yield* Effect.serviceOption(CurrentChat);
          if (Option.isNone(chatId))
            return yield* new AccessDenied({
              message: "Only a running agent can report progress.",
            });
          yield* chats.report(chatId.value, message);
        }),
      "chats.listTargets": () => Effect.flatMap(CurrentActor, ({ id }) => chats.listTargets(id)),
      "chats.watchList": () =>
        Stream.unwrap(Effect.map(CurrentActor, ({ id }) => chats.subscribe(id))),
      "chats.watch": (input) =>
        Stream.unwrap(Effect.map(CurrentActor, ({ id }) => chats.open(input, id))),
      "chats.getHistory": asActor(chats.history),
      "chats.getMessage": asActor(chats.message),
      "chats.send": asActor(chats.send),
      "chats.cancel": asActor(chats.cancel),
      "chats.answer": asActor(chats.answer),
      "chats.dismiss": asActor(chats.dismiss),
      "chats.stop": asActor(chats.stop),
      "chats.rename": asActor(chats.rename),
      "chats.delete": asActor(chats.delete),
    });
  }),
);
