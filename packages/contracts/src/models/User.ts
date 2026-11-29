import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

import type { Agent } from "./Agent.ts";
import { Avatar } from "./Avatar.ts";
import { StringId, TrimmedNonEmptyString } from "./primitives.ts";

/** Admins manage the organization and its users. */
export const Role = Schema.Literals(["admin", "member"]);
export type Role = typeof Role.Type;

/** Pending users await approval; deactivation is reversible. */
export const State = Schema.Literals(["pending", "active", "deactivated"]);
export type State = typeof State.Type;

/** Languages members can choose for their own interface. */
export const Locale = Schema.Literals(["en", "de", "it"]);
export type Locale = typeof Locale.Type;

/** A name chosen in the profile editor; the identity provider's initial suggestion may be longer. */
export const DisplayName = TrimmedNonEmptyString.check(Schema.isMaxLength(80));

/** One verified identity in this deployment, including its access and chosen profile. */
export class User extends Schema.Opaque<User>()(
  Schema.Struct({
    id: StringId,
    email: Schema.String,
    displayName: TrimmedNonEmptyString,
    role: Role,
    state: State,
    avatar: Avatar,
    createdAt: Schema.DateTimeUtcFromString,
    updatedAt: Schema.DateTimeUtcFromString,
  }),
) {}

export const canManageUsers = (user: Pick<User, "role" | "state">) =>
  user.state === "active" && user.role === "admin";

const stateRefusal = (user: Pick<User, "state">, state: State) =>
  user.state === state ? null : ("invalid_member_state" as const);

export const pendingRequestRefusal = (user: Pick<User, "state">) => stateRefusal(user, "pending");
export const activeUserRefusal = (user: Pick<User, "state">) => stateRefusal(user, "active");
export const reactivationRefusal = (user: Pick<User, "state">) => stateRefusal(user, "deactivated");

/** The organization must keep another active admin before this one loses access or their role. */
export const lastAdminRefusal = (
  users: ReadonlyArray<Pick<User, "id" | "role" | "state">>,
  agents: ReadonlyArray<Pick<Agent, "id" | "role" | "status">>,
  targetId: string,
) => {
  const activeAdminIds = [
    ...users.filter(canManageUsers),
    ...agents.filter((agent) => agent.status === "active" && agent.role === "admin"),
  ].map(({ id }) => id);
  return activeAdminIds.length === 1 && activeAdminIds[0] === targetId
    ? ("last_admin_protected" as const)
    : null;
};

const REFUSALS = {
  invalid_member_state: "This user's state does not allow this action.",
  last_admin_protected: "An organization must keep at least one active admin.",
  last_project_admin:
    "They are the last active admin of a project. Make someone else its admin first.",
};

export class Refused extends Schema.TaggedError<Refused>()("UserRefused", {
  reason: Schema.Literals(Struct.keys(REFUSALS)),
}) {
  override get message(): string {
    return REFUSALS[this.reason];
  }
}
