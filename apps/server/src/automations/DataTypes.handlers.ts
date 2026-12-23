import { Authorization } from "@t45/contracts/auth/Authorization";
import { DataTypes } from "@t45/contracts/resources/DataTypes";
import * as Effect from "effect/Effect";

import { DataTypeRepository } from "./DataTypeRepository.ts";

export const layer = DataTypes.middleware(Authorization).toLayer(
  Effect.gen(function* () {
    const dataTypes = yield* DataTypeRepository;
    return {
      "dataTypes.list": () => dataTypes.list,
      "dataTypes.save": (dataType) => dataTypes.save(dataType),
      "dataTypes.remove": ({ name }) => dataTypes.remove(name),
    };
  }),
);
