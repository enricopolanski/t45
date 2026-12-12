import { RunnerRpcs } from "@t45/contracts/resources/Runner";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import { RpcSerialization, RpcServer } from "effect/rpc";

/** Authenticate before reading the body. Binary framing keeps a VM disk out of base64. */
export const makeRoutes = <E>(
  token: Effect.Effect<string, E>,
  maxFrameSize: number | "unbounded",
) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const bearer = yield* token;
      const rpc = yield* RpcServer.toHttpEffect(RunnerRpcs, {
        disableTracing: true,
        disableFatalDefects: true,
      });
      return HttpRouter.add(
        "POST",
        "/rpc",
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          if (!bearer || request.headers.authorization !== `Bearer ${bearer}`)
            return HttpServerResponse.empty({ status: 401 });
          if (
            maxFrameSize !== "unbounded" &&
            !(Number(request.headers["content-length"]) <= maxFrameSize)
          )
            return HttpServerResponse.empty({ status: 413 });
          return yield* rpc;
        }),
      );
    }),
  ).pipe(Layer.provide(RpcSerialization.layerSchemaBinary({ maxFrameSize })));
