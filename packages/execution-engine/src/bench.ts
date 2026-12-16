import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { HttpRouter, HttpServer, HttpServerResponse } from "effect/http";

import { ApprovalActor } from "./examples/pure-reducers.ts";
import { DocumentActor } from "./examples/event-processing-while-running.ts";
import { TrafficLightActor } from "./examples/traffic-light.ts";
import { toHtml } from "./visualizer/html.ts";
import * as Console from "effect/Console";

const pages = [
  { path: "/", label: "Approval", actor: ApprovalActor },
  { path: "/document", label: "Document", actor: DocumentActor },
  { path: "/traffic-light", label: "Traffic light", actor: TrafficLightActor },
] as const;

const loopbackAddresses = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

function addPage({ path, actor }: (typeof pages)[number]) {
  const response = HttpServerResponse.html(toHtml(actor, pages));
  return HttpRouter.add("GET", path, (request) =>
    Effect.succeed(
      Option.exists(request.peerAddress, (address) => loopbackAddresses.has(address))
        ? response
        : HttpServerResponse.empty({ status: 403 }),
    ),
  );
}

const routes = pages.map(addPage).reduce((routes, page) => Layer.merge(routes, page));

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
