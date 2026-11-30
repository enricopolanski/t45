import { AutomationId } from "@t45/contracts/models/Automation";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

import { ChatService } from "../chats/ChatService.ts";
import { AutomationRepository } from "./AutomationRepository.ts";

const decodeId = Schema.decodeUnknownOption(AutomationId);
const notFound = HttpServerResponse.jsonUnsafe({ error: "Not found" }, { status: 404 });

/**
 * A request to an automation's webhook URL runs it, with the request's body after its prompt. The
 * secret in the URL is the only check, so a wrong one answers as an unknown automation.
 */
const webhook = HttpRouter.add(
  "POST",
  "/api/hooks/:automationId/:token",
  Effect.gen(function* () {
    const { automationId = "", token = "" } = yield* HttpRouter.params;
    const id = decodeId(automationId);
    if (Option.isNone(id)) return notFound;
    const automation = yield* (yield* AutomationRepository).get(id.value);
    if (
      automation?.schedule?.type !== "webhook" ||
      automation.webhookToken === undefined ||
      automation.webhookToken !== token
    )
      return notFound;
    const body = (yield* (yield* HttpServerRequest.HttpServerRequest).text.pipe(
      Effect.orDie,
    )).trim();
    const run = yield* (yield* ChatService)
      .startAutomation({ type: "webhook", automationId: automation.id }, automation.agentId, {
        title: automation.title,
        input: {
          text: body === "" ? automation.prompt : `${automation.prompt}\n\n${body}`,
          attachments: [],
        },
      })
      .pipe(Effect.catchTags({ NotFound: Effect.die }), Effect.result);
    return Result.isSuccess(run)
      ? HttpServerResponse.jsonUnsafe({ chatId: run.success }, { status: 202 })
      : HttpServerResponse.jsonUnsafe({ error: run.failure.message }, { status: 422 });
  }),
);

export const layer = webhook;
