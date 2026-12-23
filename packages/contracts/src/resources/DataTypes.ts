import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

import { AdminOnly } from "../auth/Authorization.ts";
import { DataType, Refused } from "../models/DataType.ts";

export const DataTypes = RpcGroup.make(
  Rpc.make("list", { success: Schema.Array(DataType) }),
  /** Adds a data type, or replaces the one with its name. */
  Rpc.make("save", { payload: DataType.fields, error: Refused }),
  /** Drawings that use it keep it as it is. */
  Rpc.make("remove", { payload: Struct.pick(DataType.fields, ["name"]), error: Refused }),
)
  .middleware(AdminOnly)
  .prefix("dataTypes.");
