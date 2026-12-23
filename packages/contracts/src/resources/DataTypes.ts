import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

import { AdminOnly } from "../auth/Authorization.ts";
import { DataType, Refused } from "../models/DataType.ts";
import { NotFound } from "./errors.ts";

export const DataTypes = RpcGroup.make(
  Rpc.make("list", { success: Schema.Array(DataType) }),
  Rpc.make("create", { payload: DataType.fields, error: Refused }),
  /** Changes the one with this name, and with it the fields of the collections that have it. */
  Rpc.make("update", { payload: DataType.fields, error: Schema.Union([Refused, NotFound]) }),
  /** Drawings that use it keep it as it is. */
  Rpc.make("remove", { payload: Struct.pick(DataType.fields, ["name"]), error: Refused }),
)
  .middleware(AdminOnly)
  .prefix("dataTypes.");
