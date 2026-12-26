import { Authorization } from "@t45/contracts/auth/Authorization";
import { LosesValues } from "@t45/contracts/models/DataType";
import { DataTypes } from "@t45/contracts/resources/DataTypes";
import { NotFound } from "@t45/contracts/resources/errors";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as SqlClient from "effect/sql/SqlClient";

import { CollectionRepository } from "../collections/CollectionRepository.ts";
import { CollectionService } from "../collections/CollectionService.ts";
import { DataTypeRepository } from "./DataTypeRepository.ts";

export const layer = DataTypes.middleware(Authorization).toLayer(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const dataTypes = yield* DataTypeRepository;
    const collections = yield* CollectionRepository;
    const { followDataTypes } = yield* CollectionService;
    return {
      "dataTypes.list": () => dataTypes.list,
      "dataTypes.create": (dataType) => dataTypes.create(dataType),
      // The data type, its collections and their records change together or not at all. To say what
      // records would lose, all of it happens and is taken back.
      "dataTypes.update": ({ acceptsLoss, ...dataType }) =>
        Effect.gen(function* () {
          yield* dataTypes.update(dataType);
          const losses = yield* followDataTypes;
          if (losses.length > 0 && acceptsLoss !== true) return yield* new LosesValues({ losses });
        }).pipe(sql.withTransaction, Effect.catchTags({ SqlError: Effect.die })),
      "dataTypes.remove": ({ name }) => dataTypes.remove(name),
      "dataTypes.getCollection": ({ id }) =>
        collections.get(id).pipe(
          Effect.filterOrFail(Predicate.isNotNull, () => new NotFound()),
          Effect.map(({ title, fields }) => ({ title, fields })),
        ),
      // A subcollection's records are details of its parent's, under the same keys.
      "dataTypes.listCollections": () =>
        collections.list.pipe(
          Effect.map((all) =>
            all.flatMap(({ id, title, dataType, extension }) =>
              extension === undefined ? [{ id, title, ...(dataType && { dataType }) }] : [],
            ),
          ),
        ),
    };
  }),
);
