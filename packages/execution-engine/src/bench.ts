import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { HttpRouter, HttpServer, HttpServerResponse } from "effect/http";

import { ApprovalActor } from "./examples/base.ts";
import { toHtml } from "./visualizer/html.ts";
import * as Console from "effect/Console";

const page = HttpServerResponse.html(toHtml(ApprovalActor));
const loopbackAddresses = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

const routes = HttpRouter.add("GET", "/", (request) =>
  Effect.succeed(
    Option.exists(request.peerAddress, (address) => loopbackAddresses.has(address))
      ? page
      : HttpServerResponse.empty({ status: 403 }),
  ),
);

const server = HttpRouter.serve(routes, { disableListenLog: true }).pipe(
  Layer.provideMerge(NodeHttpServer.layerTest),
  Layer.tap((context) => {
    const { address } = Context.get(context, HttpServer.HttpServer);
    const url = new URL(HttpServer.formatAddress(address));
    url.hostname = "127.0.0.1";
    return Console.log(`Listening on ${url.href}`);
  }),
);

NodeRuntime.runMain(Layer.launch(server));
