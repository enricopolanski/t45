import { CurrentActor } from "@t45/contracts/auth/Authorization";
import type { Scope } from "@t45/contracts/models/Grant";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { AgentRepository } from "../agents/AgentRepository.ts";

/**
 * Whom a call acts for. A person's call, like anything the server does by itself, acts for its
 * actor alone. A call made with an agent run's token acts for the run's whole chain: every person
 * and agent in it must be allowed what the call does, and only inside the grant's scope.
 */
interface Caller {
  /** The people and agents each check must allow, the caller among them. */
  readonly actorIds: ReadonlyArray<string>;
  /** The projects in the chain: each acts for its own project alone. */
  readonly projectIds: ReadonlyArray<string>;
  /** The run whose token made the call and what its grant's scope reaches; null for a person's. */
  readonly run: { readonly executionId: string; readonly scope: Scope } | null;
}

export const makeCallerOf = Effect.gen(function* () {
  const agents = yield* AgentRepository;
  /**
   * The call `actorId` makes: their run's, when the request came with the token of one of their
   * runs. A check about someone else than the request's caller, such as whether an agent may work
   * on a step, reads that one's own access instead.
   */
  return Effect.fnUntraced(function* (actorId: string): Effect.fn.Return<Caller> {
    const current = Option.getOrUndefined(yield* Effect.serviceOption(CurrentActor));
    if (current?.id !== actorId || current.grant === undefined || current.chatId === undefined)
      return { actorIds: [actorId], projectIds: [], run: null };
    const actorIds: Array<string> = [];
    const projectIds: Array<string> = [];
    for (const principal of current.grant.chain) {
      if (principal.kind === "project") projectIds.push(principal.id);
      // A workflow or an automation is no member of anything: only an agent's program has access.
      else if (principal.kind === "user" || (yield* agents.get(principal.id)) !== null)
        actorIds.push(principal.id);
    }
    return {
      actorIds,
      projectIds,
      run: { executionId: current.chatId, scope: current.grant.scope },
    };
  });
});
