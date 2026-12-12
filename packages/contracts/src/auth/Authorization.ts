import * as Context from "effect/Context";
import * as RpcMiddleware from "effect/rpc/RpcMiddleware";
import * as Schema from "effect/Schema";
import type { AutomationId } from "../models/Automation.ts";
import type { ChatId } from "../models/Chat.ts";
import { makeId } from "../models/primitives.ts";
import type { Actor } from "../models/Participant.ts";
import type { ChatOrigin } from "../models/ChatOrigin.ts";

export const AuthSessionId = makeId("AuthSessionId");
export type AuthSessionId = typeof AuthSessionId.Type;

export class AccessDenied extends Schema.TaggedError<AccessDenied>()("AccessDenied", {
  message: Schema.String,
}) {}

/** Who a request runs as: a person or an agent. */
export class CurrentActor extends Context.Service<
  CurrentActor,
  Actor & {
    /** The execution whose scope bounds this delegation, even through nested calls. */
    readonly origin?: ChatOrigin;
    readonly automationIds?: ReadonlyArray<AutomationId>;
    /** The session or running chat it signed in with, when any. */
    readonly sessionId?: AuthSessionId;
    readonly chatId?: ChatId;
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
