import * as RpcMiddleware from "effect/rpc/RpcMiddleware";
import * as Schema from "effect/Schema";
import type { ChatId } from "../models/Chat.ts";
import { makeId } from "../models/primitives.ts";
import * as Context from "effect/Context";
import type { Permission } from "../models/Permission.ts";

export const AuthSessionId = makeId("AuthSessionId");
export type AuthSessionId = typeof AuthSessionId.Type;

export class AccessDenied extends Schema.TaggedError<AccessDenied>()("AccessDenied", {
  message: Schema.String,
}) {}

export class RequiredPermission extends Context.Service<RequiredPermission, Permission>()(
  "@t45/contracts/auth/Authorization/RequiredPermission",
) {}

export class CurrentSession extends Context.Service<CurrentSession, AuthSessionId>()(
  "@t45/contracts/auth/Authorization/CurrentSession",
) {}

export class CurrentChat extends Context.Service<CurrentChat, ChatId>()(
  "@t45/contracts/auth/Authorization/CurrentChat",
) {}

export class CurrentActor extends Context.Service<
  CurrentActor,
  {
    readonly id: string;
    readonly permissions: ReadonlySet<Permission>;
  }
>()("@t45/contracts/auth/Authorization/CurrentActor") {}

/** Authenticates a member session or an agent execution token. */
export class Authorization extends RpcMiddleware.Service<
  Authorization,
  { provides: CurrentActor }
>()("t45/contracts/Authorization", { error: AccessDenied }) {}
