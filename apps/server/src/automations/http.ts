import { AutomationId, runText } from "@t45/contracts/models/Automation";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

import { ChatRepository } from "../chats/ChatRepository.ts";
import { ChatService } from "../chats/ChatService.ts";
import { AutomationRepository } from "./AutomationRepository.ts";

const decodeId = Schema.decodeUnknownOption(AutomationId);
const notFound = HttpServerResponse.jsonUnsafe({ error: "Not found" }, { status: 404 });

/**
 * A request to an automation's webhook URL runs it, with the request's body after its prompt. The
 * secret in the URL is the only check, so a wrong one answers as an unknown automation. A
 * `reference` query parameter names the run, so agents can wait on it; a request repeating a
 * reference its automation already ran with answers that run instead of starting another.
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
    const request = yield* HttpServerRequest.HttpServerRequest;
    const reference = new URL(request.url, "http://hook").searchParams.get("reference") ?? "";
    const earlier =
      reference === "" ? null : yield* (yield* ChatRepository).origins.latestByReference(reference);
    if (earlier !== null && earlier.automationId === automation.id)
      return HttpServerResponse.jsonUnsafe({ chatId: earlier.chatId }, { status: 200 });
    const body = yield* request.text.pipe(Effect.orDie);
    const trigger =
      reference === ""
        ? { type: "webhook" as const, automationId: automation.id }
        : { type: "webhook" as const, automationId: automation.id, reference };
    const run = yield* (yield* ChatService)
      .startAutomation(trigger, automation.agentId, {
        title: automation.title,
        input: {
          text: runText(automation, body),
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
