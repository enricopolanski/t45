import { WEBSITE_LOGINS } from "@t45/contracts/models/Collection";
import { secretMask } from "@t45/contracts/models/Field";
import type { BrowserLogin } from "@t45/contracts/resources/Runner";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";

import type { CollectionRecordRepository } from "../collections/CollectionRecordRepository.ts";

type Records = CollectionRecordRepository["Service"];

const { collectionId, passwordFieldId, sessionFieldId } = WEBSITE_LOGINS;

export const listLoginNames = (records: Records) =>
  Effect.map(records.secretsOf(collectionId, passwordFieldId), (held) =>
    held.map(({ key }) => key),
  );

/** The login of this name, with all that a browser needs of it. */
export const findLogin = Effect.fnUntraced(function* (records: Records, name: string) {
  const [passwords, sessions] = yield* Effect.all([
    records.secretsOf(collectionId, passwordFieldId),
    records.secretsOf(collectionId, sessionFieldId),
  ]);
  const found = passwords.find(({ key }) => key === name);
  if (!found) return null;
  const read = (fieldId: string) => String(found.values[fieldId] ?? "");
  return {
    name,
    website: read(WEBSITE_LOGINS.websiteFieldId),
    username: read(WEBSITE_LOGINS.usernameFieldId),
    password: found.secret,
    customerNumber: read(WEBSITE_LOGINS.customerNumberFieldId),
    email: read(WEBSITE_LOGINS.emailFieldId),
    session: sessions.find(({ key }) => key === name)?.secret ?? null,
  } satisfies BrowserLogin;
});

/** Keeps what a browser had of the login, for the next one that uses it. */
export const saveSession = Effect.fnUntraced(function* (
  records: Records,
  name: string,
  session: Redacted.Redacted,
) {
  const record = yield* records.get(collectionId, name);
  if (record === null) return;
  const value = Redacted.value(session);
  yield* records.transaction(
    Effect.gen(function* () {
      yield* records.save({
        ...record,
        values: { ...record.values, [sessionFieldId]: secretMask(value) },
        updatedAt: yield* DateTime.now,
      });
      yield* records.saveSecrets(collectionId, name, { [sessionFieldId]: value });
    }),
  );
});
