import { Authorization } from "@t45/contracts/auth/Authorization";
import { DataTypes } from "@t45/contracts/resources/DataTypes";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { CollectionService } from "../collections/CollectionService.ts";
import { DataTypeRepository } from "./DataTypeRepository.ts";

export const layer = DataTypes.middleware(Authorization).toLayer(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const dataTypes = yield* DataTypeRepository;
    const collections = yield* CollectionService;
    return {
      "dataTypes.list": () => dataTypes.list,
      "dataTypes.create": (dataType) => dataTypes.create(dataType),
      // Both change or neither does.
      "dataTypes.update": (dataType) =>
        dataTypes
          .update(dataType)
          .pipe(
            Effect.andThen(collections.followDataTypes),
            sql.withTransaction,
            Effect.catchTags({ SqlError: Effect.die }),
          ),
      "dataTypes.remove": ({ name }) => dataTypes.remove(name),
    };
  }),
);
