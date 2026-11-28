import { ACCESS_TOKENS } from "@t45/contracts/models/Collection";
import { permissionsOf } from "@t45/contracts/models/Permission";
import * as Crypto from "effect/Crypto";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { AgentRepository } from "../agents/AgentRepository.ts";
import { ChatService } from "../chats/ChatService.ts";
import { CollectionRecordRepository } from "../collections/CollectionRecordRepository.ts";
import { UserRepository } from "../org/UserRepository.ts";
import { hashToken } from "./Authentication.ts";

/**
 * Who a Bearer token signs in, or null: the agent of the running chat the token executes, or the
 * actor named by the access tokens record keyed by its hash. Either must be active.
 */
export const makeBearerActor = Effect.gen(function* () {
  const chats = yield* ChatService;
  const agents = yield* AgentRepository;
  const users = yield* UserRepository;
  const records = yield* CollectionRecordRepository;
  const crypto = yield* Crypto.Crypto;
  const activeActor = Effect.fnUntraced(function* (id: string) {
    const agent = yield* agents.get(id);
    if (agent !== null)
      return agent.status === "active" ? { id, permissions: permissionsOf(agent.role) } : null;
    const user = yield* users.get(id);
    return user?.state === "active" ? { id, permissions: permissionsOf(user.role) } : null;
  });
  return Effect.fnUntraced(function* (authorization: string) {
    const token = authorization.replace(/^Bearer /, "");
    const execution = yield* Effect.option(chats.authenticateAgent(token));
    if (Option.isSome(execution)) {
      const actor = yield* activeActor(execution.value.agentId);
      return actor === null ? null : { chatId: execution.value.chatId, actor };
    }
    const record = yield* records.get(ACCESS_TOKENS.collectionId, yield* hashToken(crypto, token));
    const actorId = record?.values[ACCESS_TOKENS.actorIdFieldId];
    const actor = typeof actorId === "string" ? yield* activeActor(actorId) : null;
    return actor === null ? null : { chatId: null, actor };
  });
});
