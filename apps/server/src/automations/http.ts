import { AutomationId } from "@t45/contracts/models/Automation";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

import { AutomationRepository } from "./AutomationRepository.ts";
import { AutomationRuns } from "./AutomationRuns.ts";

const decodeId = Schema.decodeUnknownOption(AutomationId);
const notFound = HttpServerResponse.jsonUnsafe({ error: "Not found" }, { status: 404 });

/**
 * A request to an automation's webhook URL runs it for its sponsor, with the request's body after
 * its prompt. The secret in the URL is the only check of the caller, so a wrong one answers as an
 * unknown automation; while the sponsor can't run it, the request is refused with why. A
 * `reference` query parameter names the run, so agents can wait on it: a request repeating the
 * reference and body answers the run the first started, and another body under it is refused.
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
    const body = yield* request.text.pipe(Effect.orDie);
    const run = yield* (yield* AutomationRuns)
      .startForSponsor(
        automation,
        {
          title: automation.title,
          trigger:
            reference === ""
              ? { type: "webhook", automationId: automation.id }
              : { type: "webhook", automationId: automation.id, reference },
          text: body,
          request: null,
        },
        reference === "" ? undefined : `webhook:${automation.id}:${reference}`,
      )
      .pipe(Effect.result);
    if (Result.isSuccess(run))
      return HttpServerResponse.jsonUnsafe({ executionId: run.success }, { status: 202 });
    const { failure } = run;
    if (failure._tag === "AutomationPaused") {
      yield* Effect.logWarning("Refused a webhook request: its automation is paused", {
        automationId: automation.id,
        reason: failure.reason,
      });
      return HttpServerResponse.jsonUnsafe({ error: failure.message }, { status: 403 });
    }
    return HttpServerResponse.jsonUnsafe(
      { error: failure.message },
      { status: failure.reason === "command_reused" ? 409 : 422 },
    );
  }),
);

export const layer = webhook;
