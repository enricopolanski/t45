import { Authorization, CurrentActor } from "@t45/contracts/auth/Authorization";
import { Collections } from "@t45/contracts/resources/Collections";
import * as Effect from "effect/Effect";

import { CollectionService } from "./CollectionService.ts";

export const layer = Collections.middleware(Authorization).toLayer(
  Effect.gen(function* () {
    const collections = yield* CollectionService;
    const forActor =
      <Input, A, E>(run: (actor: CurrentActor["Service"], input: Input) => Effect.Effect<A, E>) =>
      (input: Input) =>
        Effect.flatMap(CurrentActor, (actor) => run(actor, input));
    return Collections.of({
      "collections.create": forActor(collections.create),
      "collections.update": collections.update,
      "collections.setExtension": collections.setExtension,
      "collections.reorderColumns": collections.reorderColumns,
      "collections.list": () => Effect.flatMap(CurrentActor, collections.list),
      "collections.get": ({ collectionId }) =>
        Effect.flatMap(CurrentActor, (actor) => collections.get(actor, collectionId)),
      "collections.getRecord": forActor(collections.getRecord),
      "collections.getRecords": forActor(collections.getRecords),
      "collections.getRecordExtensions": forActor(collections.getRecordExtensions),
      "collections.searchRecords": forActor(collections.searchRecords),
      "collections.findRecordsByPage": forActor(collections.findRecordsByPage),
      "collections.listFieldValues": forActor(collections.listFieldValues),
      "collections.saveRecord": forActor(collections.saveRecord),
      "collections.saveRecords": forActor(collections.saveRecords),
      "collections.deleteRecord": forActor(collections.deleteRecord),
    });
  }),
);
