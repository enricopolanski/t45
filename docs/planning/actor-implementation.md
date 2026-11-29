# Unified Actors Replay Guide

This document records the exact changes made for the unified `actors` architecture on top of commit `612e097` (74 files: 8 created, 66 modified, +1318/-873 lines, +445 net; +303 production lines outside migration 026 and `Actor.test.ts`). It is structured in eight dependency-ordered phases so you can rewrite every change manually from a clean checkout while checking each layer as you go.

## Core Architecture and Invariants

- **Shared `actors` key table**: `users` stays the human account table (email, auth subject, locale, sessions, avatars, pending/deactivated lifecycle) and `agents` stays the agent configuration table (model, instructions, files, capabilities, network, conversational flag, published flag, archived lifecycle, plus a new `org_role` column defaulting to `'member'`). A new `actors(id, user_id UNIQUE, agent_id UNIQUE)` table with `CHECK ((user_id IS NOT NULL) != (agent_id IS NOT NULL))` assigns every user and agent a single unique actor ID across both tables.
- **No separate `CurrentUser`, no delegation, no grant machinery**: Authentication resolves both browser sessions and agent execution bearer tokens to one flat `CurrentActor` shape: `{ id: ActorId, role: Role, sessionId?: AuthSessionId, chatId?: ChatId }`. Neither human callers nor agents ever inherit another user's permissions (`effectiveUserId` and `origin`-based authority are gone).
- **One authorization rule for all actors**: Every domain rule (organization admin, collection membership, workflow editor, project admin, step membership, agent management, reviewed-field edits, proposal review, calculation approval, step completion) checks the acting `CurrentActor`'s own ID, role, and active state.
- **Tools vs. permissions**: Capabilities remain tool-wiring only (which MCP server/tools are attached to an agent's runtime), never authorization bypasses or hidden gates on server RPCs.
- **Last active admin invariant**: At least one active `admin` must remain across all users and agents combined. Demoting or deactivating a user, demoting an actor via `actors.changeRole`, or archiving an agent all enforce `lastActiveAdminRefusal` (and project-admin protection on deactivation/archival).
- **Existing IDs preserved without breaking existing databases**: Migration `026_Actors` backfills all existing users keeping `actors.id = users.id`, and backfills all existing agents keeping `actors.id = agents.id` whenever that ID is not already taken (falling back to `'actor:' || lower(hex(randomblob(16)))` only on an actual user/agent ID collision). The `AFTER INSERT` triggers on `users` and `agents` follow the same rule, keeping existing fixtures and databases ID-stable.
- **Deliberately left unchanged**: Physical JSON/column names like `memberUserIds`, `adminUserIds`, `editorUserIds`, `creatorUserId`, and `owner_user_id` stay as-is to avoid unnecessary churn; semantically they now store actor IDs.

## Starting a Clean Replay

Keep this file (`docs/planning/actor-implementation.md`) untracked or saved aside, reset the working tree to `612e097` when you are ready to replay from scratch, and walk through Phases 1 to 8 in order. Note that the typecheck will stay red across Phases 1 through 5 until all consumers of `CurrentUser`, `effectiveUserId`, and `CommandLogEntry` are updated; run targeted model tests in Phase 1 and full checks once Phase 5 and Phase 8 complete.

---

## Phase 1: Contracts and Model Rules (16 files: 3 new, 13 modified)

Define the `Actor` model, unify `CurrentActor`, update authorization helpers to accept actor-shaped inputs, replace `effectiveUserId` with `startedByActorId`, and add the `Actors` RPC group.

### New files

1. `packages/contracts/src/models/Actor.ts`
   - Export `ActorId = StringId.pipe(Schema.brand("ActorId"))` and its type.
   - Export `Actor` as `Schema.Opaque<Actor>()(Schema.Struct({ id: ActorId, kind: Schema.Literals(["user", "agent"]), displayName: TrimmedNonEmptyString, role: Role, isActive: Schema.Boolean, avatar: Schema.NullOr(Avatar) }))`.
   - Export `lastActiveAdminRefusal(actors, target)` checking `target.isActive && target.role === "admin" && !actors.some((actor) => actor.id !== target.id && actor.isActive && actor.role === "admin")`, returning `"last_admin_protected" as const` or `null`.
2. `packages/contracts/src/models/Actor.test.ts`
   - Unit tests for `lastActiveAdminRefusal`: refuses removing the sole active admin whether user or agent, allows when another active admin of either kind exists, allows for non-admins, and allows for already-inactive admins.
3. `packages/contracts/src/resources/Actors.ts`
   - Export `Actors = RpcGroup.make(Rpc.make("list", { success: Schema.Array(Actor) }), Rpc.make("changeRole", { payload: { actorId: ActorId, role: Role }, success: Actor, error: Schema.Union([Refused, NotFound]) }).middleware(AdminOnly)).prefix("actors.")`.

### Modified files

4. `packages/contracts/src/auth/Authorization.ts`
   - Delete `CurrentUser` completely (and remove unused `Effect`, `ChatOrigin`, `State` imports).
   - Change `CurrentActor` service payload from the user/agent union to `{ readonly id: ActorId; readonly role: Role; readonly sessionId?: AuthSessionId; readonly chatId?: ChatId }`.
   - Keep `Authorization` providing `CurrentActor` and `AdminOnly` requiring `CurrentActor`.
5. `packages/contracts/src/auth/Session.ts`
   - Import `ActorId` from `../models/Actor.ts` and add `actorId: ActorId` to the authenticated branch of `AuthSessionState`.
6. `packages/contracts/src/models/User.ts`
   - Delete `lastAdminRefusal` (superseded by `Actor.lastActiveAdminRefusal`; leaving it triggers a `knip` unused export failure).
7. `packages/contracts/src/models/Agent.ts` and `packages/contracts/src/models/Agent.test.ts`
   - Rename `canUse`'s parameter from `userId` to `actorId`.
   - Change `canManage`'s second parameter from `{ readonly userId: string; readonly role: Role }` to `{ readonly id: string; readonly role: Role }`.
   - Add two keys to `REFUSALS`: `last_admin_protected` (`"An organization must keep at least one active admin."`) and `last_project_admin` (`"This agent is the last active admin of a project. Make someone else its admin first."`).
   - Update `Agent.test.ts` fixtures from `userId` to `id`.
8. `packages/contracts/src/models/Automation.ts` and `packages/contracts/src/models/Automation.test.ts`
   - Change `canRun`'s first parameter from `{ readonly userId: string; readonly role: Role; readonly state: State }` to `{ readonly id: string; readonly role: Role; readonly isActive: boolean }`.
   - Replace `canManageUsers(member)` with `actor.isActive && actor.role === "admin"`, and pass `actor.id` to `canUse`. Remove unused `canManageUsers` and `State` imports.
   - Update `Automation.test.ts` fixtures from `{ userId, state }` to `{ id, isActive }`.
9. `packages/contracts/src/models/Collection.ts` and `packages/contracts/src/models/Collection.test.ts`
   - Change `canEditRecords` and `canReadRecords` to accept `{ readonly id: string; readonly role: Role; readonly isActive: boolean }` instead of `state: State`; remove unused `State` import.
   - Add `invalid_member: "Choose an active member or agent."` to `REFUSALS`.
   - Update `Collection.test.ts` fixtures from `state` to `isActive`.
10. `packages/contracts/src/models/ChatOrigin.ts`
    - In both `"manual"` and `"step"` variants of `Trigger`, replace `effectiveUserId: StringId` with `startedByActorId: Schema.NullOr(StringId).pipe(Schema.withDecodingDefaultKey(Effect.succeed(null)))`.
    - Delete `effectiveUserIdOf`.
11. `packages/contracts/src/resources/Automations.ts`
    - Change `AutomationRun.ranBy` from `StringId` to `Schema.NullOr(StringId)`.
12. `packages/contracts/src/resources/Workflows.ts`
    - In `StepView.history`, replace `userId: Schema.NullOr(StringId)` and `agentId: Schema.NullOr(StringId)` with `actorId: Schema.NullOr(StringId)`.
    - In `StepView.automations[].runs[]`, change `ranBy` from `StringId` to `Schema.NullOr(StringId)`.
13. `packages/contracts/src/resources/RpcApi.ts`
    - Import `Actors` from `./Actors.ts` and include it in `RpcApi = Skills.merge(Capabilities, Actors, ...)`.

### Checkpoint

Run `pnpm --filter @t45/contracts test` and `pnpm --filter @t45/contracts typecheck` — all contract tests (including `Actor.test.ts`) should pass cleanly.

---

## Phase 2: Database Migration, Repositories and Wiring (7 files: 2 new, 5 modified)

Add migration `026_Actors`, harden foreign-key handling around table-rebuilding migrations, update `CommandLogRepository` and `ProjectRepository`, build `ActorRepository`, and wire it into `Instance.ts` and `AppRpc.ts`.

### New files

1. `apps/server/src/persistence/Migrations/026_Actors.ts`
   - Create `actors` table:
     ```sql
     CREATE TABLE actors (
       id TEXT PRIMARY KEY NOT NULL,
       user_id TEXT UNIQUE REFERENCES users(id) ON DELETE CASCADE,
       agent_id TEXT UNIQUE REFERENCES agents(id) ON DELETE CASCADE,
       CHECK ((user_id IS NOT NULL) != (agent_id IS NOT NULL))
     )
     ```
   - Backfill users preserving IDs (`INSERT INTO actors (id, user_id) SELECT id, id FROM users`), then backfill agents preserving free IDs and minting `'actor:' || lower(hex(randomblob(16)))` only when `EXISTS (SELECT 1 FROM actors WHERE id = agents.id)`.
   - Rebuild five tables using the standard `CREATE <table>_new` -> `INSERT INTO <table>_new SELECT ...` -> `DROP TABLE <table>` -> `ALTER TABLE <table>_new RENAME TO <table>` -> recreate indexes pattern (do NOT emit `PRAGMA legacy_alter_table`, which is unnecessary with `DROP` + `RENAME` and unsafe on Cloudflare Durable Objects):
     - `agents`: add `org_role TEXT NOT NULL DEFAULT 'member' CHECK (org_role IN ('admin', 'member'))` (populated as `'member'`), retarget `creator_user_id TEXT REFERENCES actors(id)`, recreate `CREATE UNIQUE INDEX agents_name ON agents(name COLLATE NOCASE)`.
     - `workflows`: retarget `creator_user_id TEXT NOT NULL REFERENCES actors(id)`.
     - `step_members` (`WITHOUT ROWID`): rename `user_id` column to `actor_id TEXT NOT NULL REFERENCES actors(id)` with `PRIMARY KEY (project_id, step_id, actor_id)`, recreate index as `CREATE INDEX step_members_actor ON step_members(actor_id)`.
     - `workflow_notifications`: retarget `user_id TEXT NOT NULL REFERENCES actors(id) ON DELETE CASCADE`, recreate `CREATE INDEX workflow_notifications_user ON workflow_notifications(user_id, read_at, created_at)`.
     - `chat_origins`: retarget `owner_user_id TEXT REFERENCES actors(id)`, rewrite `trigger` JSON in the `INSERT` so `$.effectiveUserId` is removed and `$.startedByActorId` is `NULL` whenever `json_extract(trigger, '$.isAutomatic') = 1 OR COALESCE(json_extract(trigger, '$.phase'), 1) >= 2`, else `json_extract(trigger, '$.effectiveUserId')`. Recreate `origins_owner`, `origins_step`, and `origins_automation` indexes.
   - Add two `AFTER INSERT` triggers (`actors_insert_user` on `users`, `actors_insert_agent` on `agents`) that insert `(CASE WHEN EXISTS (SELECT 1 FROM actors WHERE id = NEW.id) THEN 'actor:' || lower(hex(randomblob(16))) ELSE NEW.id END, NEW.id)`.
   - Invalidate ambiguous unclaimed pending uploads whose `uploader_id` matches both a `users` row and an `agents` row: set `uploader_id = 'ambiguous:' || lower(hex(randomblob(16)))` where `step_id IS NULL AND collection_id IS NULL`, not in `chat_attachments`, and not in `workflow_attachments`.
   - Migrate `command_log` rows where `agent_id IS NOT NULL`: if `user_id` is non-null and differs from the agent's resolved actor ID (`COALESCE((SELECT id FROM actors WHERE agent_id = command_log.agent_id), command_log.agent_id)`), stash the old `user_id` into `details` via `json_set(details, '$.legacyAuthorityId', user_id)`; then set `user_id` to that resolved actor ID and `agent_id = NULL`.
2. `apps/server/src/org/ActorRepository.ts`
   - Define `decodeActors` decoding `Actor.fields` with `isActive: Schema.BooleanFromBit` and `avatar: Schema.NullOr(Schema.fromJsonString(Avatar))`.
   - Define shared SQL fragments:
     - `USER_SELECT`: `SELECT actors.id, 'user' AS kind, users.display_name AS "displayName", users.role, CASE WHEN users.state = 'active' THEN 1 ELSE 0 END AS "isActive", ${avatarJson("'/api/avatars/' || users.id")} AS avatar FROM actors JOIN users ON users.id = actors.user_id`
     - `AGENT_SELECT`: `SELECT actors.id, 'agent' AS kind, agents.name AS "displayName", agents.org_role AS role, CASE WHEN agents.status = 'active' THEN 1 ELSE 0 END AS "isActive", NULL AS avatar FROM actors JOIN agents ON agents.id = actors.agent_id`
     - `DIRECTORY = `${USER_SELECT} UNION ALL ${AGENT_SELECT}``
   - Expose methods:
     - `list`: `SELECT * FROM (${DIRECTORY}) ORDER BY "displayName" COLLATE NOCASE, id` (wrapping in a subquery is required by SQLite compound-query `ORDER BY` rules).
     - `get(id)`: `SELECT * FROM (${DIRECTORY}) WHERE id = ?`.
     - `resolveUser(userId)`: `${USER_SELECT} WHERE actors.user_id = ?`.
     - `resolveAgent(agentId)`: `${AGENT_SELECT} WHERE actors.agent_id = ?`.
     - `userIdOf(actorId)`: `SELECT user_id AS "userId" FROM actors WHERE id = ${actorId}`.
     - `changeRole(actorId, role)`: inside `sql.withTransaction`, load `target = yield* get(actorId)` (`NotFound` if null, `Refused({ reason: "invalid_member_state" })` if `!target.isActive`), resolve `userId = yield* userIdOf(actorId)`, return early if `target.role === role`, enforce `lastActiveAdminRefusal(yield* list, target)`, update either `users.role` or `agents.org_role` with `updated_at = now`, and return `{ actor: { ...target, role }, userId }`.

### Modified files

3. `apps/server/src/persistence/Migrations.ts`
   - Import `Migration0026` from `./Migrations/026_Actors.ts` and append `[26, "Actors", Migration0026]` to `migrations`.
   - Wrap `migrate(...)`: execute `yield* sql\`PRAGMA foreign_keys = OFF\``**before**`migrate(...)`(SQLite ignores`PRAGMA foreign_keys = OFF`inside a transaction), restore it via`.pipe(Effect.ensuring(sql\`PRAGMA foreign_keys = ON\`.pipe(Effect.orDie)))`, and when `ran.length > 0`, run `PRAGMA foreign_key_check`and die if`violations.length > 0`.
4. `apps/server/src/persistence/CommandLogRepository.ts`
   - Replace `userId: string | null` and `agentId: string | null` on `CommandLogEntry` with a single `actorId: string | null`.
   - In `append`, insert `entry.actorId` into `user_id` and `null` into `agent_id`.
   - In `listForStep`, select `COALESCE(user_id, agent_id) AS "actorId"` instead of `user_id` and `agent_id`.
5. `apps/server/src/workflows/ProjectRepository.ts`
   - Update `MEMBER_COLUMNS` and all five `members.*` queries (`listForProject`, `stepIdsOf`, `listForUser`, `add`, `remove`) to use SQL column `actor_id` (keeping the TS property alias `actor_id AS "userId"` on `StepMember` to avoid churn).
6. `apps/server/src/Instance.ts`
   - Import `* as ActorRepository from "./org/ActorRepository.ts"` and merge `ActorRepository.layer` into `Store`.
7. `apps/server/src/AppRpc.ts`
   - Import `* as ActorsHandlers from "./org/Actors.handlers.ts"` and merge `ActorsHandlers.layer` into the RPC handler layer (you will create `Actors.handlers.ts` in Phase 3).

---

## Phase 3: Auth, HTTP Routes and Org/Agent/Automation Handlers (9 files: 1 new, 8 modified)

Switch RPC and raw HTTP authentication to resolve unified active actors, add `Actors.handlers.ts`, and update user, agent, and automation handlers.

### New file

1. `apps/server/src/org/Actors.handlers.ts`
   - Implement `Actors.middleware(Authorization)`:
     - `"actors.list"`: return `actors.list`.
     - `"actors.changeRole"`: call `actors.changeRole(actorId, role)`, tap to call `users.revokeAllForUser(userId)` whenever `userId !== null`, and return `actor`.

### Modified files

2. `apps/server/src/auth/Authorization.ts`
   - Remove `CurrentUser`, `CollectionOperations`, and `isAgentOperation`.
   - Inject `ActorRepository`.
   - `authenticateSession(headers)`: validate session cookie via `sessions.authenticate`, require `session.state === "active"`, resolve `actor = yield* actors.resolveUser(session.userId)`, require `actor !== null && actor.isActive`, return `{ id: actor.id, role: actor.role, sessionId: session.sessionId }`.
   - `authenticateExecution(authorization)`: call `chats.authenticateAgent(token)` (mapping `NotFound` -> `denied`), resolve `actor = yield* actors.resolveAgent(agentId)`, require `actor !== null && actor.isActive`, return `{ id: actor.id, role: actor.role, chatId }`.
   - In `AuthorizationMiddleware.of`:
     - If `headers.authorization !== undefined`: refuse streaming RPCs (`if (RpcSchema.isStreamSchema(rpc.successSchema)) return Effect.fail(denied)`), otherwise authenticate via `authenticateExecution` and provide `CurrentActor`. (No `isAgentOperation` allowlist — every RPC enforces its own actor checks.)
     - Otherwise (cookie session): preserve subscribe-before-auth revocation racing on stream RPCs using `currentActor.sessionId`, and provide `CurrentActor`.
   - In `AdminOnly`: switch from `CurrentUser` to `CurrentActor`, checking `actor.role === "admin"`.
3. `apps/server/src/auth/http.ts`
   - Unexport `member` (internal helper only; leaving it exported causes a `knip` error).
   - In `sessionRoute` (`GET /api/auth/session`): resolve `actors.resolveUser(session.userId)`, treat missing `resolved` as unauthenticated, and include `actorId: resolved.id` in the authenticated JSON response.
   - Replace `export const uploader` with `export const actor`: authenticates either a `Bearer` execution token (via `chats.authenticateAgent` -> `actors.resolveAgent`, verifying active) or a session cookie (via `member` -> `actors.resolveUser`, verifying active) and returns `{ id, role, chatId }` or `{ id, role, sessionId }`, or an error `HttpServerResponse`.
4. `apps/server/src/attachments/http.ts`
   - Switch both `GET /api/attachments/*` and `POST /api/attachments` from `member`/`uploader` to `actor`.
   - Pass `currentActor.id` to `workflows.completedStepFileAccess`, `collections.canReadFile`, `attachment.uploader` check, `workflows.canReadStepFile`, and `files.upload`, and pass `currentActor` to `chats.access`.
5. `apps/server/src/org/http.ts`
   - Switch `GET /api/avatars/:userId` from `member` to `actor`.
6. `apps/server/src/org/UserService.ts`
   - Inject `ActorRepository`.
   - Replace `lastAdminRefusal` with `lastActiveAdminRefusal` from `@t45/contracts/models/Actor`.
   - In `requireAnotherAdmin(user)`: resolve `target = yield* actors.resolveUser(user.id)` and if non-null, `yield* refuse(lastActiveAdminRefusal(yield* actors.list, target))`.
7. `apps/server/src/org/Users.handlers.ts`
   - Replace `CurrentUser` with `CurrentActor` and inject `ActorRepository`.
   - Add `ownUserId = Effect.gen(...)` returning `(yield* actors.userIdOf((yield* CurrentActor).id)) ?? (yield* new NotFound())`.
   - Use `ownUserId` in `users.getProfile` and `users.updateProfile`.
   - In `users.setLocale`: resolve `actors.userIdOf(actor.id)` and fail with `AccessDenied({ message: "Only a signed-in user has a locale." })` if null.
   - In `users.deactivate`: resolve `actors.resolveUser(request.userId)` and pass `target.id` to `workflows.memberDeactivated(target.id)` inside the transaction.
   - In `users.signOutElsewhere`: require both `sessionId !== undefined` and `userId !== null`, otherwise fail with `AccessDenied({ message: "Signing out other sessions requires an active browser session." })`.
8. `apps/server/src/agents/Agents.handlers.ts`
   - Replace `CurrentUser` with `CurrentActor`; inject `ActorRepository` and `WorkflowService`.
   - Use `actor` / `actor.id` in `find`, `agents.list`, `agents.create` (`creatorUserId: actor.id`), and `agents.publish` (logging `actorId: actor.id, chatId: actor.chatId ?? null`).
   - In `agents.archive` inside the `agents.modify` transaction: resolve `agentActor = yield* actors.resolveAgent(current.id)`; if non-null, check `lastActiveAdminRefusal(yield* actors.list, agentActor)` (throwing `Refused({ reason: "last_admin_protected" })`) and call `workflowService.memberDeactivated(agentActor.id)` (mapping `UserRefused` to `Refused({ reason: "last_project_admin" })`).
9. `apps/server/src/automations/Automations.handlers.ts`
   - Replace `CurrentUser` with `CurrentActor`.
   - Pass `id` to `canUse` / `canAttachAgent` in `requireUse`, `automations.listForSteps`, and `automations.update`.
   - In `findRunnable`: call `canRun({ ...actor, isActive: true }, ...)`.
   - In `automations.list`: map `ranBy: trigger.startedByActorId`.
   - In `automations.run`: pass `startedByActorId: (yield* CurrentActor).id`.

---

## Phase 4: Chats, Execution Gating and Collections (5 files: 5 modified)

Enforce the executing agent's own project/step access on chats (including queued work on restart) and strip every user-vs-agent branch and capability bypass from `CollectionService`.

1. `apps/server/src/chats/ChatRepository.ts`
   - In `list` (where `member` is passed), switch `member.userId` to `member.id`.
2. `apps/server/src/chats/ChatService.ts`
   - Change `export interface Member` from `{ readonly userId: StringId; readonly role: Role }` to `{ readonly id: StringId; readonly role: Role }`.
   - Inject `ActorRepository`.
   - Add `requireAgentProjectAccess(agentId, projectId)`: resolves the agent's actor via `actors.resolveAgent(agentId)`, requires `actor?.isActive`, and loads `projectAccess.load(actor.id, projectId)` (mapping `NotFound` -> `refuse("agent_unavailable")`).
   - Enforce `requireAgentProjectAccess` alongside the opener's `projectAccess.load` in `post` (for new project conversations), `send` (for follow-up messages), and `answer` (for form answers).
   - Simplify `authenticateAgent(token)`: stop fetching `origin`; return `{ chatId, agentId: chat.agentId }` when `chat?.status === "running"`.
   - Update `listTargets(member)`: intersect `openerProjects = yield* projectAccess.list(member.id)` with each project-requiring agent's own `projectAccess.list(actor.id)` (only active agent actors), labeling `"${project.name}"` when 1 agent is eligible for that project and `"${project.name} · ${agent.name}"` when multiple are.
   - Replace remaining `member.userId` references (`access`, `automationChat`, `send`, `answer`) with `member.id`.
3. `apps/server/src/chats/ChatExecutions.ts`
   - Inject `ActorRepository` and `projectAccess = yield* makeProjectAccess` (from `../workflows/ProjectAssistant.ts`).
   - Add `canExecute(chat)`: resolves `actor = yield* actors.resolveAgent(chat.agentId)` (false if not active); reads `origin = yield* repository.origins.get(chat.id)`; for project conversations checks `projectAccess.load(actor.id, origin.projectId)`; for step automations checks `projectAccess.seesStep(actor.id, origin.trigger.ticketId, origin.trigger.stepId)`; returns `true` for plain conversations and manual automations.
   - At the start of `execute(chat, token, onEnd)` (after `clearQuestions`, **before** `requestOf(chat, token)` or `runner.execute`): if `!(yield* canExecute(chat))`, append report `"Failed: the agent no longer has access to run this."` and `return yield* end(chatId, onEnd, "failed")`. This gates both queued follow-ups and queued executions resumed after a server restart before private files or prompts ever reach the runner.
4. `apps/server/src/chats/Chats.handlers.ts`
   - Remove `CurrentUser` and rename `asMember` to `asActor` using `CurrentActor`.
   - In `chats.report`: check `if (chatId === undefined)` on `CurrentActor` and fail with `AccessDenied({ message: "Only a running execution can report progress." })`.
5. `apps/server/src/collections/CollectionService.ts`
   - Delete `AgentRepository`, `UserRepository`, `COLLECTIONS_CAPABILITY_ID`, `EXTRACTION_SAVING_CAPABILITY_ID`, `type Agent`, `requireCapability`, `canCreate`, and `findReadable`. Inject `ActorRepository`.
   - Unify access helpers:
     - `canRead(caller, target)`: `collection !== null && canReadRecords({ ...caller, isActive: true }, collection)`.
     - `visible(caller)`: filter all collections by `canReadRecords({ ...caller, isActive: true }, owner)`.
     - `find(caller, collectionId)`: return `NotFound` if null or `!(yield* canRead(caller, collection))`. Replace all `findReadable(...)` calls in `getRecord`, `getRecordExtensions`, `searchRecords`, `listFieldValues`, and `saveRecord` foreign-key checks with `find(...)`.
     - `requireWritable(caller, collectionId)`: check `canEditRecords({ ...caller, isActive: true }, owner)` for every caller.
   - Add `requireValidMembers(memberUserIds, existing = [])`: deduplicates IDs and verifies every newly added ID resolves to an active actor in `ActorRepository`, else fails with `Refused({ reason: "invalid_member", detail: ... })`.
   - In `create`: check `caller.role !== "admin"` (`AccessDenied({ message: "Only admins can create collections." })`), wrap draft validation + `requireValidMembers(input.memberUserIds)` + `collections.save` in `records.transaction(...)`.
   - In `update`: validate `memberUserIds = yield* requireValidMembers(draft.memberUserIds, before.memberUserIds)` inside the transaction and save the deduplicated list.
   - In `saveRecord` and `deleteRecord`: pass `caller.id` to `settleFiles`.
   - Simplify `requireReadable(actorId: string, collectionId: string)` and `canReadFile(actorId: string, file: Attachment)` to look up `actors.get(actorId)` and check `canReadRecords(actor, owner)`.

---

## Phase 5: Workflows, Project Access and Script Calculations (6 files: 6 modified)

Remove all user/agent branching in workflows, move script/export runtime checks onto the executing program's own actor, and pass full `CurrentActor` into workflow commands for consistent attribution.

1. `apps/server/src/workflows/ProjectAssistant.ts`
   - Replace `UserRepository` with `ActorRepository`.
   - Rename `userId` parameters to `actorId` in `load`, `list`, and `seesStep`, checking `actor?.isActive` instead of `user?.state === "active"`.
2. `apps/server/src/workflows/ScriptCalculations.ts`
   - Inject `ActorRepository` and `ProjectRepository`; remove unused `Workflow` type import.
   - Drop `workflow: Workflow` from `getProgramAgent(automation)`, `getProgram(automation)`, `getExportProgram(binding)`, `canAttachExport(binding, actorId)`, and `options(actorId)`. Configuration-time calls check `canUse(program.agent, actorId)` for the editing actor.
   - Add `canProgramRunOnStep(agentId, projectId, destinationId, steps, binding)`: resolves `actor = yield* actors.resolveAgent(agentId)` and checks `actor?.isActive === true`, `(yield* projects.members.stepIdsOf(projectId, actor.id)).includes(destinationId)`, and `canReadRecordInputs(actor.id, steps, binding)`.
   - Update `validate(steps, editorId?: string)`: when `editorId` is provided (create/draft edits), verify `canUse(exportProgram.agent, editorId)`, `canUse(program.agent, editorId)`, and `canReadRecordInputs(editorId, steps, binding)`. When `editorId` is omitted (project adoption), check structural/active-program validity only.
   - Update runtime paths (`readRequest`, `readExport`, `exportView`): replace `workflow.creatorUserId` checks with `canProgramRunOnStep(program.agent.id, projectId, destination.id, steps, binding)`. Note that `readExport` and `exportView` check the export program's own agent actor (important when `exportAutomationId` points to a separate agent from the calculator), and `readExport` loads the template with `version.workflowId`.
3. `apps/server/src/workflows/WorkflowService.ts`
   - Delete `AccessDenied`, `effectiveUserIdOf`, `STEP_COMPLETION_CAPABILITY_ID`, and `UserRepository` imports; inject `ActorRepository`.
   - Change `type Caller = CurrentActor["Service"]`.
   - Delete legacy delegation helpers: `loadProject`, `resolvePerson`, `loadStepFor`, `loadStepReader`, and `canRunOnSteps`.
   - Update `actorOf`, `isActivePerson`, `notify`, and `memberOf` to query `ActorRepository` (`actor?.isActive === true`, `actor.role === "admin"`).
   - Simplify `record(command, caller: Pick<Caller, "id" | "chatId"> | null, target, details)`: write `actorId: caller?.id ?? null` and `chatId: caller?.chatId ?? null`.
   - Add `canAgentWorkStep(agentId, work, step)`: requires `agent !== null`, `canWorkSteps(agent, capabilities)`, active `agentActor = yield* actors.resolveAgent(agent.id)`, and `canSeeStep(yield* accessOf(work, agentActor.id), work.ticket, step)`.
   - Update `requireStepAutomation(id, starterId, work, step)`: checks `canUse(agent, starterId)` AND `canAgentWorkStep(automation.agentId, work, step)`.
   - Update `startStepRun` trigger type from `effectiveUserId: string` to `startedByActorId: string | null`.
   - Update `startNextPhase`: check `canAgentWorkStep(next.agentId, work, step)` and start with `{ startedByActorId: null, isAutomatic: true, phase: ended + 1 }`.
   - Update `startEntryAutomations`: remove the `if (step.assignee === null) return "no_assignee"` branch; check `canAgentWorkStep(automation.agentId, work, step)`, start with `{ startedByActorId: null, isAutomatic: true }`, and log `record("workflows.runStepAutomation", null, ...)`.
   - Update script call sites: `requireAttachable` and `getWorkflow` call `scripts.options(actorId)` / `scripts.canAttachExport(calculator, actorId)`; `createWorkflow` and `saveWorkflowDraft` call `scripts.validate(steps, actorId)`; `adoptWorkflowVersion` calls `scripts.validate(version.steps)`; `getStep` calls `scripts.exportView(work.project.id, work.version.steps, definitionOf(work, step))`.
   - Update `getStep` run history mapping to `ranBy: trigger.startedByActorId`.
   - Simplify `requireRecords(actorId, ...)` and `writeField(actorId, ...)` to take plain `actorId: string`.
   - Remove agent restrictions in step commands:
     - `setStepField`: use `loadForCommand(caller.id, input.stepId)` and remove the `isReviewedField` caller gate (actors with step access may edit directly).
     - `proposeStepField`: use `loadForCommand(caller.id, input.stepId)` and set `author: caller.id`.
     - Extract `applyProposalReview(caller, work, step, fieldKey, decisions)` and share it across `approveProposal`, `discardProposal`, and `reviewProposals`.
     - `setProposalFilters`, `confirmRecordEntry`, `commentOnStep`, `attachStepFile`, `markStepDone`: switch from `loadStepFor` to `loadForCommand(caller.id, input.stepId)`.
     - `confirmRecordEntry`: fix attribution by passing `caller` (not bare `actorId`) to `record(...)` and `completeStep(...)`.
     - `attachStepFile`: claim uploads with `actor: caller.id` so an actor can only claim its own uploads.
     - `completeStep`: drop the `actorId` parameter, remove the `typeof caller !== "string"` veto on reviewed calculated steps, pass `caller.chatId ?? null` to `stopStepRuns`, pass `caller.id` to `enterStep`, and remove `typeof caller === "string"` from the `nextStepId` check.
     - `markStepDone`: delete the `STEP_COMPLETION_CAPABILITY_ID` check and `AccessDenied` guard.
   - Pass full `caller: Caller` into every command method (`createWorkflow`, `renameWorkflow`, `setWorkflowEditors`, `archiveWorkflow`, `saveWorkflowDraft`, `createProject`, `adoptWorkflowVersion`, `updateProject`, `addStepMember`, `removeStepMember`, `archiveProject`, `startTicket`, `cancelTicket`, `setRecordAssociation`, `removeAssociatedRecord`, `approveProposal`, `discardProposal`, `reviewProposals`, `setCalculatedStepRow`, `approveCalculatedStep`, `setStepAssignee`, `blockStep`, `unblockStep`, `exportStepResult`, `removeStepFile`, `runStepAutomation`, `stopStepAutomation`) so `record(...)` captures `chatId` whenever an agent executes a command.
   - Simplify read methods (`readStep`, `readStepFields`, `getProjectWorkflow`, `listTickets`, `getTicket`) to take plain `actorId: string` and use `projectAccess.load` / `loadStep` / `accessOf` directly.
4. `apps/server/src/workflows/Workflows.handlers.ts`
   - Delete `CurrentUser`, `asViewer`, and `caller`.
   - Define `asActor` (passes `CurrentActor["Service"]`) and `asActorId` (passes `actor.id`).
   - Wire `workflows.listWorkflows` directly to `workflows.listWorkflows`, all read/watch RPCs to `asActorId`, and all command RPCs to `asActor`.
5. `apps/server/src/workflows/Assignments.handlers.ts`
   - Switch from `CurrentUser` (`userId`) to `CurrentActor` (`id`).
6. `apps/server/src/workflows/Notifications.handlers.ts`
   - Switch all three handlers from `CurrentUser` (`userId`) to `CurrentActor` (`id`).

---

## Phase 6: MCP Capability Tools (4 files: 1 new, 3 modified)

Expose proposal-review and calculation-review tools to step and project MCP servers, and update tool descriptions to reflect actor-owned permissions instead of delegation.

### New file

1. `packages/capabilities/src/step-review-tools.ts`
   - Export `stepReviewTools(bound: Record<string, string> = {})` returning three `rpcTool` entries: `review_proposals` -> `workflows.reviewProposals`, `set_calculated_row` -> `workflows.setCalculatedStepRow`, and `approve_calculation` -> `workflows.approveCalculatedStep`.

### Modified files

2. `packages/capabilities/src/step-tools.ts`
   - Import `stepReviewTools`, spread `...stepReviewTools(step)` after `propose_value`, and update `propose_value`'s description to remove `"which set_field refuses: a member approves or discards it"`.
3. `packages/capabilities/src/project-tools.ts`
   - Import `stepReviewTools`, spread `...stepReviewTools()` after `propose_value`, and update `create_ticket`, `set_field`, and `propose_value` descriptions to remove `"using the member's permissions"` and `"which set_field refuses"`.
4. `packages/capabilities/src/collection-tools.ts`
   - Update `create` tool description from `"for the person you chat with, who must be an admin"` to `"requires organization admin role"` and `"the people besides admins"` to `"the actors besides admins"`.

---

## Phase 7: Web State, Directory, Session Actor ID and Agent Role UI (18 files: 1 new, 17 modified)

Switch frontend identity comparisons to `session.actorId`, unify `WorkDirectory` onto `actors.list`, and add an Agents role-management section in Organization Settings.

### New file

1. `apps/web/src/state/actors.ts`
   - Export `actorsList = apiQuery("actors.list")(undefined)`, `useActors = () => useLoaded(actorsList)`, and `changeActorRole(actorId, role)` calling `mutate(api("actors.changeRole", { actorId, role }), actorsList, translate("Couldn't update the role"))`.

### Modified files

2. `apps/web/src/state/query.ts`
   - Generalize `mutate`'s second parameter to `atoms: Atom.Atom<unknown> | ReadonlyArray<Atom.Atom<unknown>>` and refresh every atom in the array (or single atom).
3. `apps/web/src/state/users.ts`
   - Unexport `usersList` (prevents `knip` unused export once `useWorkDirectory` stops importing it); remove unused `appAtomRegistry` import.
   - Update `updateProfile` to `mutate(api("users.updateProfile", request), [profile, usersList, actorsList], ...)` and `act` to `mutate(request, [usersList, actorsList], ...)`.
4. `apps/web/src/state/agents.ts`
   - Refresh `actorsList` alongside `agentsList` in `agentActions.archive` (`[agentsList, actorsList]`) and `saveAgent` (`appAtomRegistry.refresh(actorsList)`).
5. `apps/web/src/components/settings/OrganizationSettings.tsx`
   - In `PeopleSettings`, read `activeAgents = useActors().filter((actor) => actor.kind === "agent" && actor.isActive)`.
   - Render a conditional `SettingsSection` (`title={t("Agents")}`, `description={t("Manage agent roles.")}`) between active members and deactivated members with an `AgentRoleRow` component calling `changeActorRole(actor.id, role)` via `RoleSelect`.
6. `apps/web/src/i18n/de.ts` and `apps/web/src/i18n/it.ts`
   - Add translations for `"Manage agent roles."` (`"Agentenrollen verwalten."` / `"Gestisci i ruoli degli agenti."`) and `"Couldn't update the role"` (`"Die Rolle konnte nicht geändert werden"` / `"Impossibile aggiornare il ruolo"`).
7. `apps/web/src/components/work/useWorkDirectory.ts`
   - Query only `actorsList` and return `{ actors: useApiQuery(actorsList).data ?? [] }`.
8. `apps/web/src/components/work/workLogic.ts`
   - Change `WorkDirectory` to `{ readonly actors: ReadonlyArray<Actor> }`.
   - In `summarizeHistory`, compare `previous.actorId === entry.actorId` instead of separate `userId` and `agentId`.
   - Simplify `actorName` to look up `directory.actors.find((actor) => actor.id === id)?.displayName ?? translate("Someone")`.
   - Simplify `assignablePeople` to `directory.actors.filter((actor) => actor.isActive).map((actor) => ({ id: actor.id, label: actor.displayName }))`.
9. `apps/web/src/components/work/ActorAvatar.tsx`
   - Look up `found = directory.actors.find((entry) => entry.id === actor)`.
   - If `found?.kind === "agent"`, render the agent badge; otherwise render `<UserAvatar name={found?.displayName ?? ""} {...(found?.avatar ? { avatar: found.avatar } : {})} size="xs" />` (conditional spread is required for `exactOptionalPropertyTypes`).
10. `apps/web/src/components/work/StepPage.tsx`
    - In `StepHistory`, render `<ActorName actor={entry.actorId} />` instead of `entry.agentId ?? entry.userId`.
11. `apps/web/src/components/work/AccountMenu.tsx`
    - Read `actorId = useSession()?.actorId` and pass it to `actorName` and `ActorAvatar`.
12. `apps/web/src/components/workflows/ProjectPeople.tsx`
    - Read `viewerActorId = useSession()?.actorId`, check `left(userId)` via `directory.actors.find((actor) => actor.id === userId)?.isActive === false`, and compare `userId !== viewerActorId`.
13. `apps/web/src/components/agents/AgentList.tsx`
    - Pass `{ id: member.actorId, role: member.role }` to `canManage` in `AgentsSection` and `AgentRow`, and compare `agent.creatorUserId === member?.actorId`.
14. `apps/web/src/components/collections/CollectionPage.tsx` and `apps/web/src/components/collections/RecordPage.tsx`
    - Pass `{ id: viewer.actorId, role: viewer.role, isActive: viewer.state === "active" }` to `canEditRecords`.
15. `apps/web/src/components/settings/AutomationsSettings.tsx`
    - In `AutomationEditorDialog`, read `actorId = useSession()?.actorId` and pass it to `canUse`.
16. `apps/web/src/authBootstrap.test.ts`
    - Add `actorId: ActorId.make("actor-first")` to the `signedIn` fixture.

---

## Phase 8: Existing Test Updates and Verification (9 files: 9 modified)

Update existing server test harnesses and one E2E step membership so they match the new `CurrentActor`, `ActorRepository`, and script-agent membership rules. Do not add new server tests or new E2E specs.

### Modified files

1. `apps/server/src/org/UserService.test.ts`
   - Provide `ActorRepository.layer` alongside `UserRepository.layer` in all five test layer setups.
   - Add `actorId: "user_1"` to the expected `/api/auth/session` response assertion.
   - Update `makeClient` and its two call sites (`users.deactivate`, `users.signOutElsewhere`) to pass `{ id: ActorId.make(...), role, sessionId }`.
2. `apps/server/src/automations/Automations.handlers.test.ts`
   - Update `clientAs` to provide `{ id: ActorId.make(...), role, sessionId }` and expect `startedByActorId: ADMIN` instead of `effectiveUserId: ADMIN`.
3. `apps/server/src/chats/Chats.testkit.ts`
   - Merge `ActorRepository.layer` into `layerPersistence` and switch `seedChat` triggers from `effectiveUserId` to `startedByActorId`.
4. `apps/server/src/chats/ChatExecutions.test.ts`
   - Update `alice` fixture from `userId` to `id`.
5. `apps/server/src/chats/ChatService.test.ts`
   - Update `alice`/`bob`/`admin` fixtures from `userId` to `id`, and switch `startAutomation` trigger fixtures from `effectiveUserId` to `startedByActorId`.
6. `apps/server/src/chats/Chats.handlers.test.ts`
   - Update `clientFor` to provide `{ id: ActorId.make(userId), role, sessionId }`.
7. `apps/server/src/attachments/Attachments.testkit.ts`
   - Merge `ActorRepository.layer` into `layer`.
8. `apps/server/src/attachments/http.test.ts`
   - Seed `user-1` (`member`), `user-2` (`member`), and `admin01` (`admin`) if absent after `seed` so `auth/http.ts`'s `actors.resolveUser` succeeds for mocked session cookies.
9. `e2e/tests/calculation-review.spec.ts`
   - Add `await rpc(page, "workflows.addStepMember", { projectId, stepId: "review", userId: agent.id });` before adopting the workflow version, because script calculators now require their own actor membership on the destination step.

### Verification steps

1. Run `vpr --no-cache pre-commit` (or `vp run pre-commit`) to confirm formatting, lint, typecheck (including Cloudflare worker target), `knip`, builds, all unit tests, and all 6 Playwright E2Es pass.
2. Test migration `026_Actors` against a **temporary copy** of `.t45/cloudflare-alfa/userdata/statev2.sqlite` (never the live file): run `runMigrations` against the copy, verify `PRAGMA foreign_key_check` returns zero rows, verify `ActorRepository.list`, `ChatRepository`, `TicketRepository`, `WorkflowRepository`, and `CommandLogRepository` decode existing rows cleanly, and delete the temporary copy afterward.

---

## Traps and Subtle Bugs to Watch For

- **SQLite `PRAGMA foreign_keys = OFF` inside a transaction is a no-op**: Turning foreign keys off inside `026_Actors.ts` silently does nothing because Effect's migrator runs each migration inside a transaction, causing `DROP TABLE` on a referenced table to fail on commit. It MUST live outside `migrate(...)` in `Migrations.ts`, paired with `Effect.ensuring(PRAGMA foreign_keys = ON)` and `PRAGMA foreign_key_check`.
- **Do not use `PRAGMA legacy_alter_table` in `026_Actors.ts`**: Rebuilding tables via `CREATE _new` -> `INSERT` -> `DROP old` -> `ALTER _new RENAME TO old` does not rename the original table, so `legacy_alter_table` is unnecessary and risks incompatibility on Cloudflare Durable Objects SQLite.
- **SQLite compound-query `ORDER BY` error**: Writing `${USER_SELECT} UNION ALL ${AGENT_SELECT} ORDER BY "displayName", id` fails with `2nd ORDER BY term does not match any column in the result set`. Always wrap the `UNION ALL` in `SELECT * FROM (${DIRECTORY}) ORDER BY ...`.
- **Exact optional properties in `ActorAvatar.tsx`**: Passing `avatar={found?.avatar ?? undefined}` fails `exactOptionalPropertyTypes`; spread conditionally (`{...(found?.avatar ? { avatar: found.avatar } : {})}`).
- **Knip unused exports**: Remember to delete `lastAdminRefusal` in `User.ts`, unexport `member` in `apps/server/src/auth/http.ts`, and unexport `usersList` in `apps/web/src/state/users.ts`.
- **Two subtle attribution/claim bugs in `WorkflowService.ts`**: In `confirmRecordEntry`, pass full `caller` (not `caller.id`) to `record(...)` so `chatId` is logged when an agent confirms an entry. In `attachStepFile`, claim with `caller.id` so one actor cannot hijack another actor's pending upload.
- **Restart & mid-run revocation gating**: `ChatExecutions.canExecute` must run before `requestOf(chat, token)` so a revoked/archived agent with a queued message or a step automation resumed after server restart fails before any prompt or attachment reaches the runner.
- **Separate export program authorization**: `ScriptCalculations.readExport` and `exportView` must run `canProgramRunOnStep` for the export program's own agent (not only the calculator's agent) whenever `exportAutomationId` points to a different agent.
- **Sessionless RPC guard on `users.signOutElsewhere`**: Because `Authorization` no longer has an `isAgentOperation` allowlist, an agent calling `users.signOutElsewhere` has `sessionId === undefined`; failing with `AccessDenied` prevents accidentally revoking anything without a browser session.
