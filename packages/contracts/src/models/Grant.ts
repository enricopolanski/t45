/**
 * Who an execution acts for. A grant is the chain that started it, initiator first and then every
 * program and sender on the way down, plus the scope it may touch. A child's grant is its parent's
 * chain, the sender of the event that started it when someone sent one, and the child's program,
 * within the parent's scope: composition never adds authority. Permissions are never stored in a
 * grant; they are read again for every participant at each turn, job claim, tool call and
 * disclosure, so a revoked membership takes effect at the next operation.
 */
import * as Arr from "effect/Array";
import * as Schema from "effect/Schema";

import type { Role } from "./User.ts";

/**
 * A person, a project, or a program version. An agent acts only as a program: in a conversation
 * its chain is the person who owns it and the agent's program, so it can never do more than both.
 */
export const Principal = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("user"), id: Schema.String }),
  /** A project answers for its tickets; being assigned to a step doesn't. */
  Schema.Struct({ kind: Schema.Literal("project"), id: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("program"), id: Schema.String, version: Schema.Int }),
]);
export type Principal = typeof Principal.Type;

/**
 * What an execution may touch: a project, one of its tickets, one of that ticket's steps (a ticket
 * enters each step once, so a step is also the visit). A child's scope is its parent's, or narrower.
 */
export const Scope = Schema.Struct({
  projectId: Schema.optionalKey(Schema.String),
  ticketId: Schema.optionalKey(Schema.String),
  stepId: Schema.optionalKey(Schema.String),
});
export type Scope = typeof Scope.Type;

export const Grant = Schema.Struct({
  chain: Schema.NonEmptyArray(Principal),
  scope: Scope,
});
export type Grant = typeof Grant.Type;

/** A principal as it stands now, read from the database at the moment of use; an agent's program stands as its agent. */
export type Standing =
  | { readonly kind: "user"; readonly id: string; readonly role: Role; readonly isActive: boolean }
  | {
      readonly kind: "agent";
      readonly id: string;
      readonly role: Role;
      readonly isActive: boolean;
      readonly capabilities: ReadonlyArray<string>;
    }
  | { readonly kind: "project"; readonly id: string; readonly isActive: boolean }
  /** An automation its schedule or webhook runs: first in its chain, it has access of its own. */
  | {
      readonly kind: "automation";
      readonly id: string;
      readonly role: Role;
      readonly isActive: boolean;
    }
  | { readonly kind: "program"; readonly id: string; readonly isActive: boolean };

/** Admins' work: every person in a chain is an admin, and so is an automation that runs by itself. */
export const allowsAdminsOnly = (standing: Standing) =>
  (standing.kind !== "user" && standing.kind !== "automation") || standing.role === "admin";

/** Something an execution does, and who may do it. */
export interface Operation {
  /** Whether one participant may do it on its own: its membership, its role, its ownership. */
  readonly allows: (standing: Standing) => boolean;
  /** Every agent in the chain needs one of these capabilities; none means no capability is needed. */
  readonly capabilities?: ReadonlyArray<string>;
}

/**
 * Every participant must be found, active and allowed. One participant's admin role never stands
 * in for another's missing membership, and every agent needs a capability for the operation.
 */
export const isPermitted = (standings: ReadonlyArray<Standing | null>, operation: Operation) =>
  standings.length > 0 &&
  standings.every(
    (standing) =>
      standing !== null &&
      standing.isActive &&
      operation.allows(standing) &&
      (standing.kind !== "agent" ||
        operation.capabilities === undefined ||
        operation.capabilities.some((id) => standing.capabilities.includes(id))),
  );

/**
 * Whether a program started a chain by itself, no person or project before it: an automation run
 * by its schedule or webhook, which acts as itself.
 */
export const isSelfStarted = (chain: ReadonlyArray<Principal>) => chain[0]?.kind === "program";

const isSamePrincipal = (left: Principal, right: Principal) =>
  left.kind === right.kind && left.id === right.id;

/**
 * The grant of a child: the parent's chain, then whoever sent the event that started it (their
 * principals not already in the chain), then the child's own program. Its scope is the parent's,
 * narrowed by what `narrowing` adds, such as the step a ticket's run works on: whatever the
 * parent's scope names stays the parent's, and a scope without a project, which reaches no
 * project's work, takes nothing, so a child never reaches further than its parent.
 */
export const childGrant = (
  parent: Grant,
  program: { readonly id: string; readonly version: number },
  sender: ReadonlyArray<Principal> | null,
  narrowing: Scope = {},
): Grant => ({
  chain: Arr.append(
    [
      ...parent.chain,
      ...(sender ?? []).filter(
        (principal) => !parent.chain.some((held) => isSamePrincipal(held, principal)),
      ),
    ],
    { kind: "program" as const, id: program.id, version: program.version },
  ),
  scope: parent.scope.projectId === undefined ? parent.scope : { ...narrowing, ...parent.scope },
});

/** The grant of a root: whoever starts it, then its program. */
export const rootGrant = (
  starter: { readonly chain: ReadonlyArray<Principal>; readonly scope: Scope },
  program: { readonly id: string; readonly version: number },
): Grant => ({
  chain: Arr.append(starter.chain, {
    kind: "program" as const,
    id: program.id,
    version: program.version,
  }),
  scope: starter.scope,
});

/** How many programs deep an execution runs: its root's program is 1. */
export const depthOf = (grant: Grant) =>
  grant.chain.filter((principal) => principal.kind === "program").length;

/** Whether starting `programId` under this chain would make a program call itself. */
export const isRecursive = (grant: Grant, programId: string) =>
  grant.chain.some((principal) => principal.kind === "program" && principal.id === programId);

/** The initiator: who an execution's work is attributed to. */
export const initiatorOf = (grant: Grant): Principal => grant.chain[0];
