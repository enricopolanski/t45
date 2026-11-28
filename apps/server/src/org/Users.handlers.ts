import {
  AccessDenied,
  Authorization,
  CurrentActor,
  CurrentSession,
} from "@t45/contracts/auth/Authorization";
import { Users } from "@t45/contracts/resources/Users";
import { NotFound } from "@t45/contracts/resources/errors";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import { avatarUpload } from "./avatars.ts";
import { UserService } from "./UserService.ts";
import { UserRepository } from "./UserRepository.ts";
import { WorkflowService } from "../workflows/WorkflowService.ts";

export const layer = Users.middleware(Authorization).toLayer(
  Effect.gen(function* () {
    const service = yield* UserService;
    const users = yield* UserRepository;
    const workflows = yield* WorkflowService;
    const sql = yield* SqlClient.SqlClient;

    const ownUser = Effect.gen(function* () {
      const { id } = yield* CurrentActor;
      return (yield* users.get(id)) ?? (yield* new NotFound());
    });

    return Users.of({
      "users.list": () => users.list,
      "users.getProfile": () => ownUser,
      "users.updateProfile": ({ displayName, avatar }) =>
        Effect.gen(function* () {
          const user = yield* ownUser;
          const upload = yield* avatarUpload(avatar);
          return yield* service.updateProfile(user.id, { displayName, avatar }, upload);
        }),
      "users.setLocale": ({ locale }) =>
        Effect.gen(function* () {
          const user = yield* users.get((yield* CurrentActor).id);
          if (user === null)
            return yield* new AccessDenied({ message: "Only a signed-in user has a locale." });
          yield* users.setLocale(user.id, locale);
        }),
      "users.approve": (request) => service.approve(request),
      "users.decline": (request) => service.decline(request),
      "users.changeRole": (request) => service.changeRole(request),
      // Workflows can refuse the deactivation, which rolls it back; the member's revoked sessions
      // are announced only once it all commits.
      "users.deactivate": (request) =>
        service.deactivate(request).pipe(
          Effect.tap(() => workflows.memberDeactivated(request.userId)),
          sql.withTransaction,
          Effect.catchTags({ SqlError: Effect.die }),
        ),
      "users.reactivate": (request) => service.reactivate(request),
      "users.signOutElsewhere": () =>
        Effect.gen(function* () {
          const { id } = yield* CurrentActor;
          const sessionId = yield* Effect.serviceOption(CurrentSession);
          if (Option.isNone(sessionId))
            return yield* new AccessDenied({
              message: "Signing out other sessions requires an active browser session.",
            });
          const revokedCount = yield* service.revokeAllForUser(id, sessionId.value);
          return { revokedCount };
        }),
    });
  }),
);
