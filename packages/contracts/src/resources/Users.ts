import * as Schema from "effect/Schema";
import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";

import { StringId, NonNegativeInt } from "../models/primitives.ts";
import { Avatar, InvalidAvatar } from "../models/Avatar.ts";
import { DisplayName, Locale, Refused, Role, User } from "../models/User.ts";
import { AccessDenied, RequiredPermission } from "../auth/Authorization.ts";
import { NotFound } from "./errors.ts";

export const UpdateProfileRequest = Schema.Struct({
  displayName: DisplayName,
  avatar: Avatar,
});
export type UpdateProfileRequest = typeof UpdateProfileRequest.Type;

const UserErrors = Schema.Union([Refused, NotFound]);

export const Users = RpcGroup.make(
  Rpc.make("list", { success: Schema.Array(User) }).annotate(RequiredPermission, "users.read"),
  Rpc.make("getProfile", { success: User, error: Schema.Union([NotFound, AccessDenied]) }).annotate(
    RequiredPermission,
    "profile.manage",
  ),
  Rpc.make("updateProfile", {
    payload: UpdateProfileRequest,
    success: User,
    error: Schema.Union([InvalidAvatar, NotFound, AccessDenied]),
  }).annotate(RequiredPermission, "profile.manage"),
  Rpc.make("setLocale", {
    payload: { locale: Schema.NullOr(Locale) },
    error: AccessDenied,
  }).annotate(RequiredPermission, "profile.manage"),
  Rpc.make("approve", {
    payload: { userId: StringId, role: Role },
    success: User,
    error: UserErrors,
  }).annotate(RequiredPermission, "users.manage"),
  Rpc.make("decline", { payload: { userId: StringId }, error: UserErrors }).annotate(
    RequiredPermission,
    "users.manage",
  ),
  Rpc.make("changeRole", {
    payload: { userId: StringId, role: Role },
    success: User,
    error: UserErrors,
  }).annotate(RequiredPermission, "users.manage"),
  Rpc.make("deactivate", {
    payload: { userId: StringId },
    success: User,
    error: UserErrors,
  }).annotate(RequiredPermission, "users.manage"),
  Rpc.make("reactivate", {
    payload: { userId: StringId },
    success: User,
    error: UserErrors,
  }).annotate(RequiredPermission, "users.manage"),
  Rpc.make("signOutElsewhere", {
    success: Schema.Struct({ revokedCount: NonNegativeInt }),
    error: AccessDenied,
  }).annotate(RequiredPermission, "profile.manage"),
).prefix("users.");
