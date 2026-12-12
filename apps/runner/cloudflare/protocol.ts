import { ExecutionRequest, type RunnerRpcs } from "@t45/contracts/resources/Runner";
import * as Schema from "effect/Schema";
import type * as Rpc from "effect/rpc/Rpc";
import type * as RpcGroup from "effect/rpc/RpcGroup";

type RunnerRpc = RpcGroup.Rpcs<typeof RunnerRpcs>;
export type Payload<Tag extends RunnerRpc["_tag"]> = Rpc.Payload<Rpc.ExtractTag<RunnerRpc, Tag>>;

/** Both Durable Object bindings receive the execution as JSON. */
const ExecutionRequestJson = Schema.fromJsonString(Schema.toCodecJson(ExecutionRequest));
export const decodeRequest = Schema.decodeSync(ExecutionRequestJson);
export const encodeRequest = Schema.encodeSync(ExecutionRequestJson);
