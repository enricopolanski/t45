import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as Schema from "effect/Schema";

import { AdminOnly } from "../auth/Authorization.ts";
import { StringId, Title, TrimmedNonEmptyString } from "../models/primitives.ts";
import {
  Execution,
  Program,
  ProgramChart,
  ProgramEvent,
  ProgramProtocol,
  Refused,
} from "../models/Program.ts";

const address = { executionId: StringId };
export const Programs = RpcGroup.make(
  Rpc.make("create", {
    payload: { name: Title, protocol: ProgramProtocol, chart: ProgramChart },
    success: Program,
    error: Refused,
  }),
)
  .middleware(AdminOnly)
  .add(
    Rpc.make("list", { success: Schema.Array(Program) }),
    Rpc.make("start", {
      payload: { programId: TrimmedNonEmptyString, input: Schema.optionalKey(Schema.Json) },
      success: Execution,
      error: Refused,
    }),
    Rpc.make("getExecution", { payload: address, success: Execution, error: Refused }),
    Rpc.make("watchExecution", {
      payload: address,
      success: Execution,
      error: Refused,
      stream: true,
    }),
    Rpc.make("send", {
      payload: { ...address, event: ProgramEvent },
      success: Execution,
      error: Refused,
    }),
    Rpc.make("stop", { payload: address, success: Execution, error: Refused }),
  )
  .prefix("programs.");
