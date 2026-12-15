import * as Context from "effect/Context";
import * as RpcMiddleware from "effect/rpc/RpcMiddleware";
import * as Schema from "effect/Schema";
import type { ChatId } from "../models/Chat.ts";
import type { Grant } from "../models/Grant.ts";
import { makeId } from "../models/primitives.ts";
import type { Role } from "../models/User.ts";

export const AuthSessionId = makeId("AuthSessionId");
export type AuthSessionId = typeof AuthSessionId.Type;

export class AccessDenied extends Schema.TaggedError<AccessDenied>()("AccessDenied", {
  message: Schema.String,
}) {}

/** Who a request runs as: a person or an agent. */
export class CurrentActor extends Context.Service<
  CurrentActor,
  {
    readonly id: string;
    readonly role: Role;
    /** The session or running chat it signed in with, when any. */
    readonly sessionId?: AuthSessionId;
    readonly chatId?: ChatId;
    /** For an agent's token, the grant of the execution it runs: whom its tool calls act for, and where. */
    readonly grant?: Grant;
  }
>()("@t45/contracts/auth/Authorization/CurrentActor") {}

/** Authenticates a member session or an agent execution token. */
export class Authorization extends RpcMiddleware.Service<
  Authorization,
  { provides: CurrentActor }
>()("t45/contracts/Authorization", { error: AccessDenied }) {}

export class AdminOnly extends RpcMiddleware.Service<AdminOnly, { requires: CurrentActor }>()(
  "t45/contracts/AdminOnly",
  { error: AccessDenied },
) {}
