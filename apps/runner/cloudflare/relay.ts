import type { ExecutionUpdate, RunnerRpcs } from "@t45/contracts/resources/Runner";
import type * as Rpc from "effect/rpc/Rpc";
import type * as RpcGroup from "effect/rpc/RpcGroup";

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

/** Set by the connection itself, not forwarded with a relayed request. */
const CONNECTION_HEADERS = new Set(["host", "content-length", "connection", "accept-encoding"]);

/** Sends a request for T45 back to the server over the execution's stream, and answers with its answer. */
export const relayToServer = async (
  request: Request,
  relay: (request: ServerRequest) => Promise<ServerResponse>,
) => {
  const url = new URL(request.url);
  const headers: Record<string, string> = {};
  for (const [name, value] of request.headers)
    if (!CONNECTION_HEADERS.has(name)) headers[name] = value;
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
