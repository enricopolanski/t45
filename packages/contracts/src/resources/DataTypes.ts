import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

import { AdminOnly } from "../auth/Authorization.ts";
import { Fields } from "../models/Field.ts";
import { DataType, LosesValues, Refused } from "../models/DataType.ts";
import { StringId } from "../models/primitives.ts";
import { NotFound } from "./errors.ts";

export const DataTypes = RpcGroup.make(
  Rpc.make("list", { success: Schema.Array(DataType) }),
  Rpc.make("create", { payload: DataType.fields, error: Refused }),
  /**
   * Changes the one with this name, and with it the collections that have it: their fields, and
   * their records to fit them.
   */
  Rpc.make("update", {
    payload: {
      ...DataType.fields,
      acceptsLoss: Schema.optionalKey(
        Schema.Boolean.annotate({
          description:
            "Whether records may lose values that have no place any more. Without it, nothing changes and the refusal lists them.",
        }),
      ),
    },
    error: Schema.Union([Refused, LosesValues, NotFound]),
  }),
  /** The collections whose records data can link. */
  Rpc.make("listCollections", {
    success: Schema.Array(
      Schema.Struct({
        id: StringId,
        title: Schema.String,
        dataType: Schema.optionalKey(Schema.String),
      }),
    ),
  }),
  /** What the records of one of them are made of. */
  Rpc.make("getCollection", {
    payload: { id: StringId },
    success: Schema.Struct({ title: Schema.String, fields: Fields }),
    error: NotFound,
  }),
  /** Drawings that use it keep it as it is. */
  Rpc.make("remove", { payload: Struct.pick(DataType.fields, ["name"]), error: Refused }),
)
  .middleware(AdminOnly)
  .prefix("dataTypes.");
