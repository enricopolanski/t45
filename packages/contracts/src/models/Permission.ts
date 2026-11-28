import * as Schema from "effect/Schema";
import type { Role } from "./User.ts";

/** Actions an actor can perform independently of how those grants were assigned. */
const BASE_PERMISSIONS = [
  "organization.read",
  "users.read",
  "profile.manage",
  "agents.use",
  "automations.read",
  "skills.read",
  "capabilities.read",
  "collections.use",
  "chats.use",
  "workflows.use",
] as const;

const ADMIN_PERMISSIONS = [
  "organization.manage",
  "users.manage",
  "agents.manage",
  "automations.manage",
  "skills.manage",
  "capabilities.manage",
  "collections.manage",
  "workflows.manage",
] as const;

export const Permission = Schema.Literals([...BASE_PERMISSIONS, ...ADMIN_PERMISSIONS]);
export type Permission = typeof Permission.Type;

const ROLE_PERMISSIONS: Readonly<Record<Role, ReadonlySet<Permission>>> = {
  admin: new Set(Permission.literals),
  member: new Set(BASE_PERMISSIONS),
};

/** Permissions granted by an organization role preset. */
export const permissionsOf = (role: Role): ReadonlySet<Permission> => ROLE_PERMISSIONS[role];

export const hasPermission = (
  actor: { readonly permissions: ReadonlySet<Permission> },
  permission: Permission,
) => actor.permissions.has(permission);
