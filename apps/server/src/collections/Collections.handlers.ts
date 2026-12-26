import { Authorization, CurrentActor } from "@t45/contracts/auth/Authorization";
import { Collections } from "@t45/contracts/resources/Collections";
import * as Effect from "effect/Effect";

import { CollectionService } from "./CollectionService.ts";

export const layer = Collections.middleware(Authorization).toLayer(
  Effect.gen(function* () {
    const collections = yield* CollectionService;
    return Collections.of({
      "collections.create": (input) =>
        Effect.flatMap(CurrentActor, (actor) => collections.create(actor, input)),
      "collections.update": (input) => collections.update(input),
      "collections.setExtension": (input) => collections.setExtension(input),
      "collections.reorderColumns": (input) => collections.reorderColumns(input),
      "collections.list": () => Effect.flatMap(CurrentActor, collections.list),
      "collections.get": ({ collectionId }) =>
        Effect.flatMap(CurrentActor, (actor) => collections.get(actor, collectionId)),
      "collections.getRecord": (input) =>
        Effect.flatMap(CurrentActor, (actor) => collections.getRecord(actor, input)),
      "collections.getRecords": (input) =>
        Effect.flatMap(CurrentActor, (actor) => collections.getRecords(actor, input)),
      "collections.listLinks": (input) =>
        Effect.flatMap(CurrentActor, (actor) => collections.listLinks(actor, input)),
      "collections.getRecordExtensions": (input) =>
        Effect.flatMap(CurrentActor, (actor) => collections.getRecordExtensions(actor, input)),
      "collections.searchRecords": (input) =>
        Effect.flatMap(CurrentActor, (actor) => collections.searchRecords(actor, input)),
      "collections.findRecordsByPage": (input) =>
        Effect.flatMap(CurrentActor, (actor) => collections.findRecordsByPage(actor, input)),
      "collections.listFieldValues": (input) =>
        Effect.flatMap(CurrentActor, (actor) => collections.listFieldValues(actor, input)),
      "collections.saveRecord": (input) =>
        Effect.flatMap(CurrentActor, (actor) => collections.saveRecord(actor, input)),
      "collections.saveRecords": (input) =>
        Effect.flatMap(CurrentActor, (actor) => collections.saveRecords(actor, input)),
      "collections.deleteRecord": (input) =>
        Effect.flatMap(CurrentActor, (actor) => collections.deleteRecord(actor, input)),
    });
  }),
);
