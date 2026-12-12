import { Organization } from "@t45/contracts/resources/Organization";
import { Authorization } from "@t45/contracts/auth/Authorization";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import { avatarUpload } from "./avatars.ts";
import { OrganizationRepository } from "./OrganizationRepository.ts";

export const layer = Organization.middleware(Authorization).toLayer(
  Effect.gen(function* () {
    const organizations = yield* OrganizationRepository;

    return Organization.of({
      "organization.get": () => organizations.get,
      "organization.update": ({ name, avatar }) =>
        Effect.gen(function* () {
          const upload = yield* avatarUpload(avatar);
          const updatedAt = yield* DateTime.now;
          return yield* organizations.update({ name, avatar, updatedAt }, upload);
        }),
    });
  }),
);
