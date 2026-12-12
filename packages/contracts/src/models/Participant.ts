import type { Role } from "./User.ts";

/** Permissions are reloaded at each operation. Only identities cross an execution boundary. */
export type Participant =
  | { readonly kind: "user"; readonly id: string; readonly role: Role }
  | {
      readonly kind: "program";
      readonly id: string;
      readonly role: Role;
      /** A chart uses its author's grants. An automation can require its own memberships. */
      readonly grantsOf: string;
    }
  | {
      readonly kind: "agent";
      readonly id: string;
      readonly role: Role;
      readonly capabilities: ReadonlyArray<string>;
    };

export interface Actor {
  readonly id: string;
  /** A delegated role is the highest role held by everyone in the chain. */
  readonly role: Role;
  /** Granting participants, ending with the performer. */
  readonly authority?: ReadonlyArray<Participant>;
}

/** An inactive or missing participant breaks the entire delegation. */
export const resolveAuthority = (participants: ReadonlyArray<Participant | null>) => {
  const performer = participants.at(-1);
  if (!performer || !participants.every((participant) => participant !== null)) return null;
  const role: Role = participants.every((participant) => participant.role === "admin")
    ? "admin"
    : "member";
  return { id: performer.id, role, authority: participants };
};

export const authorityIds = (actor: Actor) => actor.authority?.map(({ id }) => id) ?? [actor.id];

const grantsOf = (participant: Participant) =>
  participant.kind === "program" ? participant.grantsOf : participant.id;

export const membershipIds = (actor: Actor) =>
  actor.authority ? [...new Set(actor.authority.map(grantsOf))] : [actor.id];

export const isPerson = (actor: Actor) =>
  actor.authority === undefined ||
  (actor.authority.length > 0 && actor.authority.every(({ kind }) => kind === "user"));

/** One participant's admin role cannot substitute for another's missing membership. */
export const hasPermission = (
  actor: Actor,
  allows: (participant: Pick<Participant, "id" | "role">) => boolean,
) =>
  actor.authority === undefined
    ? allows(actor)
    : actor.authority.length > 0 &&
      actor.authority.every((participant) =>
        allows({ id: grantsOf(participant), role: participant.role }),
      );

/** Each program must have a capability for the operation it performs or delegates. */
export const hasCapability = (actor: Actor, ...choices: ReadonlyArray<string>) =>
  actor.authority === undefined ||
  (actor.authority.length > 0 &&
    actor.authority.every(
      (participant) =>
        participant.kind !== "agent" || choices.some((id) => participant.capabilities.includes(id)),
    ));
