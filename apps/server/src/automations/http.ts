import { AutomationId } from "@t45/contracts/models/Automation";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

import { Schedules } from "./Schedules.ts";
import { AutomationRepository } from "./AutomationRepository.ts";

const decodeId = Schema.decodeUnknownOption(AutomationId);
const notFound = HttpServerResponse.jsonUnsafe({ error: "Not found" }, { status: 404 });

/** Reject unknown secrets before reading the body. The grant is checked again under lock. */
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
    const body = yield* request.text.pipe(Effect.orDie);
    const run = yield* (yield* Schedules)
      .webhook(id.value, token, reference, body)
      .pipe(Effect.result);
    if (Result.isFailure(run))
      return run.failure.reason === "unavailable"
        ? notFound
        : HttpServerResponse.jsonUnsafe({ error: run.failure.message }, { status: 422 });
    if (run.success === null) return notFound;
    return HttpServerResponse.jsonUnsafe(
      { chatId: run.success.chatId },
      {
        status: run.success.started ? 202 : 200,
      },
    );
  }),
);

export const layer = webhook;
