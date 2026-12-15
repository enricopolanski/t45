import * as Cause from "effect/Cause";
import { hasProperty } from "effect/Predicate";
import * as SqlError from "effect/sql/SqlError";

/** Whether PostgreSQL refused a value (SQLSTATE classes 22 and 23), as it would on every try. */
const isValueRefused = ({ reason }: SqlError.SqlError) =>
  hasProperty(reason.cause, "code") && /^2[23]/u.test(String(reason.cause.code));

/** Whether the database itself failed an effect: T45's repositories and runtime die on that. */
export const isDatabaseFailure = (cause: Cause.Cause<unknown>) =>
  cause.reasons.some(
    (reason) =>
      Cause.isDieReason(reason) &&
      SqlError.isSqlError(reason.defect) &&
      !isValueRefused(reason.defect),
  );
