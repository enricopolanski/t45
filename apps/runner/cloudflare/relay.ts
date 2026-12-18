// @effect-diagnostics globalFetch:off
import type { ExecutionUpdate, RunnerRpcs } from "@t45/contracts/resources/Runner";
import type * as Rpc from "effect/rpc/Rpc";
import type * as RpcGroup from "effect/rpc/RpcGroup";

import { TOOL_TOKEN_PLACEHOLDER } from "../src/AgentSetup.ts";

type RunnerRpc = RpcGroup.Rpcs<typeof RunnerRpcs>;

/** A request an agent's tools send to T45, which the execution passes to the server over its stream. */
export type ServerRequest = Omit<
  Extract<ExecutionUpdate, { _tag: "serverRequest" }>,
  "_tag" | "requestId"
>;
export type ServerResponse = Omit<
  Rpc.Payload<Rpc.ExtractTag<RunnerRpc, "respond">>,
  "rootId" | "requestId"
>;

/** Set by the connection itself, not forwarded with a request for T45. */
const CONNECTION_HEADERS = new Set(["host", "connection", "accept-encoding"]);

/** Sends a request for T45 back to the server over the execution's stream, and answers with its answer. */
export const relayToServer = async (
  request: Request,
  relay: (request: ServerRequest) => Promise<ServerResponse>,
) => {
  const url = new URL(request.url);
  const headers: Record<string, string> = {};
  for (const [name, value] of request.headers)
    // The relayed body travels whole, so its length is set again.
    if (!CONNECTION_HEADERS.has(name) && name !== "content-length") headers[name] = value;
  const answer = await relay({
    method: request.method,
    path: `${url.pathname}${url.search}`,
    headers,
    body: new Uint8Array(await request.arrayBuffer()),
  });
  const hasBody = answer.status !== 204 && answer.status !== 304 && request.method !== "HEAD";
  return new Response(hasBody ? answer.body : null, {
    status: answer.status,
    headers: answer.headers,
  });
};

/**
 * Sends a request for T45 straight to the server at `serverUrl`, the tool token in place of its
 * placeholder, with both bodies streamed. Only the path and query move over, so no path can name
 * another host, and a redirect goes back to the agent, as the relay's would, instead of carrying
 * the token on.
 */
export const fetchServerDirectly = (request: Request, serverUrl: string, toolToken: string) => {
  const url = new URL(request.url);
  const target = new URL(serverUrl);
  target.pathname = url.pathname;
  target.search = url.search;
  const headers = new Headers();
  for (const [name, value] of request.headers)
    if (!CONNECTION_HEADERS.has(name))
      headers.set(name, value.replaceAll(TOOL_TOKEN_PLACEHOLDER, toolToken));
  return fetch(target, { method: request.method, headers, body: request.body, redirect: "manual" });
};
