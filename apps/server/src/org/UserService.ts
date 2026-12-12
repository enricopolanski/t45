import {
  Refused,
  type Role,
  type User,
  activeUserRefusal,
  lastAdminRefusal,
  pendingRequestRefusal,
  reactivationRefusal,
} from "@t45/contracts/models/User";
import { NotFound } from "@t45/contracts/resources/errors";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import { AgentRepository } from "../agents/AgentRepository.ts";
import * as Authentication from "../auth/Authentication.ts";
import { UserRepository } from "./UserRepository.ts";

type Target = { readonly userId: string };
type RoleChange = Target & { readonly role: Role };

const make = Effect.gen(function* () {
  const authentication = yield* Authentication.make;
  const agents = yield* AgentRepository;
  const users = yield* UserRepository;

  const change = <A, E>(userId: string, update: (user: User) => Effect.Effect<A, E>) =>
    users.withMembershipLock(
      Effect.gen(function* () {
        const target = yield* users.get(userId);
        if (!target) return yield* new NotFound();
        return yield* update(target);
      }),
    );

  const refuse = (reason: Refused["reason"] | null) =>
    reason === null ? Effect.void : Effect.fail(new Refused({ reason }));

  const save = (user: User, upload?: Uint8Array | null) =>
    Effect.flatMap(DateTime.now, (updatedAt) => users.update({ ...user, updatedAt }, upload));

  const changeAccess = Effect.fnUntraced(function* (target: User, next: User) {
    yield* refuse(activeUserRefusal(target));
    if (target.role === next.role && target.state === next.state) return target;
    if (target.role === "admin")
      yield* refuse(lastAdminRefusal(yield* users.list, yield* agents.listSummaries, target.id));
    const saved = yield* save(next);
    yield* authentication.revokeAllForUser(target.id);
    return saved;
  });

  return {
    ...authentication,
    approve: ({ userId, role }: RoleChange) =>
      change(userId, (target) =>
        refuse(pendingRequestRefusal(target)).pipe(
          Effect.andThen(save({ ...target, role, state: "active" })),
        ),
      ),
    decline: ({ userId }: Target) =>
      change(userId, (target) =>
        refuse(pendingRequestRefusal(target)).pipe(
          Effect.andThen(authentication.revokeAllForUser(userId)),
          Effect.andThen(users.remove(userId)),
        ),
      ),
    changeRole: ({ userId, role }: RoleChange) =>
      change(userId, (target) => changeAccess(target, { ...target, role })),
    // A project may refuse deactivation. Its check and session revocation commit together.
    deactivate: (
      { userId }: Target,
      onDeactivated: (id: string) => Effect.Effect<void, Refused> = () => Effect.void,
    ) =>
      change(userId, (target) =>
        changeAccess(target, { ...target, state: "deactivated" }).pipe(
          Effect.tap(() => onDeactivated(userId)),
        ),
      ),
    reactivate: ({ userId }: Target) =>
      change(userId, (target) =>
        refuse(reactivationRefusal(target)).pipe(
          Effect.andThen(save({ ...target, state: "active" })),
        ),
      ),
    updateProfile: (
      userId: string,
      profile: Pick<User, "displayName" | "avatar">,
      upload: Uint8Array | null = null,
    ) => change(userId, (target) => save({ ...target, ...profile }, upload)),
  };
});

/** Membership and profiles share authentication's session store and revocation feed. */
export class UserService extends Context.Service<UserService, Effect.Success<typeof make>>()(
  "t45/org/UserService",
) {
  static readonly make = make;
}
