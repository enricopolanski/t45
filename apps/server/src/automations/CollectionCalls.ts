/** The server's half of the `Collections` capability: does what programs ask of T45's collections. */
import { Collections } from "@t45/charts/capabilities/Collections";
import type { CurrentActor } from "@t45/contracts/auth/Authorization";
import type { CapabilityAnswer, CapabilityCall } from "@t45/contracts/resources/Runner";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { CollectionService } from "../collections/CollectionService.ts";

type Person = Pick<CurrentActor["Service"], "id" | "role">;

const MAX_FOUND = 1000;
const { find, save } = Collections.tools;
const decodeFind = Schema.decodeUnknownEffect(Schema.toCodecJson(find.input));
const decodeSave = Schema.decodeUnknownEffect(Schema.toCodecJson(save.input));

const done = (output: Schema.Json): CapabilityAnswer => ({ _tag: "Done", output });
const refused = (error: string): CapabilityAnswer => ({ _tag: "Refused", error });

/** Answers calls with the rights of the person that the run works for. */
export const makeCollectionCalls = Effect.gen(function* () {
  const collections = yield* CollectionService;

  const findRecords = Effect.fnUntraced(function* (person: Person, input: Schema.Json) {
    const { collection, where } = yield* decodeFind(input);
    const { records, hasMore } = yield* collections.searchRecords(person, {
      collectionId: collection,
      filters: where,
      limit: MAX_FOUND,
    });
    // Less than all of them would look like all of them.
    if (hasMore) return refused(`More than ${MAX_FOUND} records match. Look for fewer.`);
    return done(records.map(({ key, values }) => ({ key, values })));
  });

  const saveRecord = Effect.fnUntraced(function* (person: Person, input: Schema.Json) {
    const { collection: collectionId, key, values } = yield* decodeSave(input);
    const { primaryKeyFieldId } = yield* collections.get(person, collectionId);
    const saved = yield* collections.saveRecord(person, {
      collectionId,
      values: key === undefined ? values : { ...values, [primaryKeyFieldId]: key },
    });
    return done({ key: saved.key });
  });

  const refuse = ({ message }: { readonly message: string }) => Effect.succeed(refused(message));
  return (
    person: Person,
    { tool, input }: Pick<CapabilityCall, "tool" | "input">,
  ): Effect.Effect<CapabilityAnswer> =>
    Effect.gen(function* () {
      return tool === "find" ? yield* findRecords(person, input) : yield* saveRecord(person, input);
    }).pipe(
      Effect.catchTags({
        NotFound: () => Effect.succeed(refused("There is no such collection.")),
        AccessDenied: refuse,
        CollectionRefused: refuse,
        SchemaError: refuse,
      }),
    );
});
