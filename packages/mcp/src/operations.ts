import type { Tool } from "@t45/capabilities/tool-host";
import { refuse } from "@t45/capabilities/mcp-stdio";
import { RpcApi } from "@t45/contracts/resources/RpcApi";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import { Rpc, RpcClient, RpcGroup, RpcSchema, RpcSerialization } from "effect/rpc";

import { readDescriptions } from "./descriptions.ts";
import { serverHeaders, serverUrl } from "./server.ts";

/**
 * An operation as plain JSON both ways. The server checks what it is sent, and its answer passes
 * through as it is, so a server with a newer contract than this checkout still answers.
 */
const json = { payload: Schema.Json, success: Schema.Json, error: Schema.Json };

const protocol = () =>
  RpcClient.layerProtocolHttp({
    url: serverUrl("/api/rpc"),
    transformClient: HttpClient.mapRequest(HttpClientRequest.setHeaders(serverHeaders())),
  }).pipe(Layer.provide(RpcSerialization.layerNdjson), Layer.provide(FetchHttpClient.layer));

/** Runs an operation for its answer; a live one answers with its first value, then ends. */
const callOperation = (tag: string, isLive: boolean, payload: Schema.Json) => {
  const answer = isLive
    ? RpcClient.make(RpcGroup.make(Rpc.make(tag, { ...json, stream: true })), {
        disableTracing: true,
        flatten: true,
      }).pipe(
        Effect.flatMap((call) => Stream.runHead(call(tag, payload))),
        Effect.map(Option.getOrNull),
      )
    : RpcClient.make(RpcGroup.make(Rpc.make(tag, json)), {
        disableTracing: true,
        flatten: true,
      }).pipe(Effect.flatMap((call) => call(tag, payload)));
  return Effect.runPromiseExit(answer.pipe(Effect.scoped, Effect.provide(protocol())));
};

const explain = (failure: unknown) =>
  failure !== null &&
  typeof failure === "object" &&
  "message" in failure &&
  typeof failure.message === "string" &&
  failure.message !== ""
    ? failure.message
    : JSON.stringify(failure);

const isReading = (tag: string) => /\.(get|list|search|find|watch)[^.]*$/u.test(tag);

/** Every operation the web app has, as a tool: `workflows.getTicket` is `workflows_getTicket`. */
export const operationTools = (): ReadonlyArray<Tool> => {
  const descriptions = readDescriptions();
  return [...RpcApi.requests.values()].map((rpc): Tool => {
    const tag = rpc._tag;
    const isLive = RpcSchema.isStreamSchema(rpc.successSchema);
    const { schema, definitions } = Schema.toJsonSchemaDocument(rpc.payloadSchema);
    const hasArguments = schema.type === "object";
    return {
      name: tag.replaceAll(".", "_"),
      description: [
        `${tag}.`,
        descriptions.get(tag),
        isLive ? "Answers with the current state only; call it again for a later one." : undefined,
      ]
        .filter(Boolean)
        .join(" "),
      inputSchema: hasArguments
        ? { ...schema, $defs: definitions }
        : { type: "object", properties: {} },
      annotations: { readOnlyHint: isReading(tag) },
      call: async (input) => {
        const exit = await callOperation(tag, isLive, hasArguments ? (input as Schema.Json) : null);
        return Exit.isSuccess(exit)
          ? JSON.stringify(exit.value)
          : refuse(explain(Cause.squash(exit.cause)));
      },
    };
  });
};
