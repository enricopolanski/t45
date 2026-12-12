import {
  type Agent,
  canManage,
  canUse,
  hasOnlyInstructionOrModelChanges,
  isBuiltIn,
  LAST_RESORT_MODEL,
  parseModelReference,
  Refused,
} from "@t45/contracts/models/Agent";
import { lastAdminRefusal } from "@t45/contracts/models/User";
import { NotFound } from "@t45/contracts/resources/errors";
import { Agents } from "@t45/contracts/resources/Agents";
import { AccessDenied, Authorization, CurrentActor } from "@t45/contracts/auth/Authorization";
import * as Cache from "effect/Cache";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

import { AutomationRepository } from "../automations/AutomationRepository.ts";
import { CollectionRecordRepository } from "../collections/CollectionRecordRepository.ts";
import { UserRepository } from "../org/UserRepository.ts";
import { CommandLogRepository } from "../persistence/CommandLogRepository.ts";
import { WorkflowRepository } from "../workflows/WorkflowRepository.ts";
import { AgentRepository } from "./AgentRepository.ts";
import { apiKeys } from "./ApiKeys.ts";
import { SkillRepository } from "./SkillRepository.ts";
import { CapabilityRepository } from "../capabilities/CapabilityRepository.ts";

/** OpenCode Go's models, OpenAI-style (`{ data: [{ id }] }`) with their efforts; listing them needs no key. */
const MODELS_URL = "https://opencode.ai/zen/go/v1/models";

const decodeModels = HttpClientResponse.schemaBodyJson(
  Schema.Struct({
    data: Schema.Array(
      Schema.Struct({
        id: Schema.NonEmptyString,
        capabilities: Schema.Struct({
          reasoning: Schema.Struct({
            effort: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
          }),
        }),
      }),
    ),
  }),
);

/** The models Anthropic offers a key. */
const ANTHROPIC_MODELS_URL = "https://api.anthropic.com/v1/models?limit=1000";

/** The efforts Anthropic's models can offer, which OpenCode names its Anthropic variants after. */
const ANTHROPIC_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;

/** OpenCode's model catalog, which names OpenAI's models and the efforts OpenCode offers each. */
const CATALOG_URL = "https://models.opencode.ai/api.json";

const decodeCatalog = HttpClientResponse.schemaBodyJson(
  Schema.Struct({
    openai: Schema.Struct({
      models: Schema.Record(
        Schema.String,
        Schema.Struct({
          id: Schema.NonEmptyString,
          name: Schema.NonEmptyString,
          tool_call: Schema.Boolean,
          status: Schema.optionalKey(Schema.String),
          reasoning_options: Schema.optionalKey(
            Schema.Array(
              Schema.Struct({
                type: Schema.String,
                values: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
              }),
            ),
          ),
        }),
      ),
    }),
  }),
);

const EffortSupport = Schema.Struct({ supported: Schema.Boolean });

const decodeAnthropicModels = HttpClientResponse.schemaBodyJson(
  Schema.Struct({
    data: Schema.Array(
      Schema.Struct({
        id: Schema.NonEmptyString,
        display_name: Schema.NonEmptyString,
        capabilities: Schema.Struct({
          effort: Schema.Struct({
            low: EffortSupport,
            medium: EffortSupport,
            high: EffortSupport,
            xhigh: EffortSupport,
            max: EffortSupport,
          }),
        }),
      }),
    ),
  }),
);

export const layer = Agents.middleware(Authorization).toLayer(
  Effect.gen(function* () {
    const users = yield* UserRepository;
    const agents = yield* AgentRepository;
    const collectionRecords = yield* CollectionRecordRepository;
    const skills = yield* SkillRepository;
    const capabilities = yield* CapabilityRepository;
    const automations = yield* AutomationRepository;
    const workflows = yield* WorkflowRepository;
    const commandLog = yield* CommandLogRepository;
    const httpClient = yield* HttpClient.HttpClient;
    const random = yield* SecureRandom.SecureRandom;
    const currentMember = Effect.map(CurrentActor, ({ id, role }) => ({ userId: id, role }));

    /** An agent the member doesn't manage is as good as missing. */
    const find = Effect.fnUntraced(function* (agentId: string) {
      const member = yield* currentMember;
      const agent = yield* agents.get(agentId);
      if (agent === null || !canManage(agent, member)) return yield* new NotFound();
      return agent;
    });
    const findCustom = (agentId: string) =>
      find(agentId).pipe(
        Effect.filterOrFail(
          (agent) => !isBuiltIn(agent),
          () => new Refused({ reason: "built_in" }),
        ),
      );
    const openCodeGoModels = yield* httpClient.get(MODELS_URL).pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap(decodeModels),
      Effect.map(({ data }) =>
        data.map(({ id, capabilities }) => ({
          slug: `opencode-go/${id}`,
          name: id,
          efforts: capabilities.reasoning.effort ?? [],
        })),
      ),
      Effect.cachedWithTTL("5 minutes"),
    );
    /** The models Anthropic offers each of its keys in the API keys collection, by the key's name. */
    const anthropicModels = yield* Cache.make({
      capacity: 16,
      timeToLive: "5 minutes",
      lookup: (name: string) =>
        Effect.gen(function* () {
          const stored = (yield* apiKeys(collectionRecords)).find(
            (key) => key.provider === "anthropic" && !key.isRefused && key.name === name,
          );
          if (stored === undefined) return [];
          const response = yield* httpClient.execute(
            HttpClientRequest.get(ANTHROPIC_MODELS_URL).pipe(
              HttpClientRequest.setHeaders({
                "x-api-key": Redacted.value(stored.secret),
                "anthropic-version": "2023-06-01",
              }),
            ),
          );
          const { data } = yield* decodeAnthropicModels(
            yield* HttpClientResponse.filterStatusOk(response),
          );
          return data.map(({ id, display_name, capabilities }) => ({
            slug: `anthropic/${id}`,
            name: `${display_name} (Anthropic)`,
            efforts: ANTHROPIC_EFFORTS.filter((effort) => capabilities.effort[effort].supported),
          }));
        }).pipe(
          // Anthropic failing to answer leaves the other providers' models offered.
          Effect.orElseSucceed(() => []),
        ),
    });
    const openAiModels = yield* httpClient.get(CATALOG_URL).pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap(decodeCatalog),
      Effect.map(({ openai }) =>
        Object.values(openai.models)
          .filter((model) => model.tool_call && model.status !== "deprecated")
          .map(({ id, name, reasoning_options }) => ({
            slug: `openai/${id}`,
            name: `${name} (OpenAI)`,
            efforts: (reasoning_options ?? [])
              .flatMap((option) => (option.type === "effort" ? (option.values ?? []) : []))
              .filter((effort) => effort !== "default"),
          })),
      ),
      // The catalog failing to answer leaves the other providers' models offered.
      Effect.orElseSucceed(() => []),
      Effect.cachedWithTTL("5 minutes"),
    );
    /** OpenCode Go's models, and Anthropic's and OpenAI's once the API keys collection has a key for them. */
    const models = Effect.gen(function* () {
      const keys = (yield* apiKeys(collectionRecords)).filter((key) => !key.isRefused);
      const anthropicKey = keys.find((key) => key.provider === "anthropic");
      const hasOpenAiKey = keys.some((key) => key.provider === "openai");
      const lists = yield* Effect.all(
        [
          openCodeGoModels,
          anthropicKey === undefined
            ? Effect.succeed([])
            : Cache.get(anthropicModels, anthropicKey.name),
          hasOpenAiKey ? openAiModels : Effect.succeed([]),
        ],
        { concurrency: "unbounded" },
      );
      return lists.flat();
    }).pipe(Effect.timeout("15 seconds"));
    /** Only changed models require the provider, so setup edits can survive an outage. */
    const requireSetup = Effect.fnUntraced(function* (
      draft: Pick<Agent, "skills" | "capabilities"> &
        Partial<Pick<Agent, "model" | "fallbackModel" | "lastResortModel">>,
      before?: Agent,
    ) {
      const changed = (["model", "fallbackModel", "lastResortModel"] as const)
        .map((field) => (draft[field] === before?.[field] ? null : draft[field]))
        .filter((model) => typeof model === "string");
      if (changed.length) {
        const offered = yield* models.pipe(Effect.orElseSucceed(() => []));
        for (const model of changed) {
          const { slug, effort } = parseModelReference(model);
          const entry = offered.find((candidate) => candidate.slug === slug);
          if (!entry || (effort !== null && !entry.efforts.includes(effort)))
            return yield* new Refused({ reason: "model_unavailable" });
        }
      }
      for (const id of new Set(draft.skills)) {
        if (!(yield* skills.get(id))) return yield* new Refused({ reason: "skill_not_found" });
      }
      for (const id of new Set(draft.capabilities)) {
        if (!(yield* capabilities.get(id)))
          return yield* new Refused({ reason: "capability_not_found" });
      }
    });

    const changeMembership = (
      id: string,
      change: (agent: Agent) => Effect.Effect<Agent, Refused>,
    ) =>
      agents
        .modify(
          id,
          Effect.fnUntraced(function* (current) {
            const next = yield* change(current);
            if (current === next) return current;
            if (current.role === "admin" && current.status === "active") {
              const refusal = lastAdminRefusal(
                yield* users.list,
                yield* agents.listSummaries,
                current.id,
              );
              if (refusal !== null) return yield* new Refused({ reason: refusal });
            }
            return { ...next, updatedAt: yield* DateTime.now };
          }),
        )
        .pipe(users.withMembershipLock);

    return Agents.of({
      "agents.list": () =>
        Effect.gen(function* () {
          const member = yield* currentMember;
          return (yield* agents.listSummaries).filter(
            (agent) => canUse(agent, member.userId) || canManage(agent, member),
          );
        }),
      "agents.listModels": () =>
        models.pipe(
          Effect.map((models) => ({ models, reason: null })),
          Effect.orElseSucceed(() => ({
            models: [],
            reason: "OpenCode Go did not answer.",
          })),
        ),
      "agents.get": ({ agentId }) => find(agentId),
      "agents.archive": ({ agentId }) =>
        Effect.gen(function* () {
          yield* findCustom(agentId);
          return yield* changeMembership(
            agentId,
            Effect.fnUntraced(function* (current) {
              if (current.status === "archived") return current;
              for (const automation of yield* automations.listForAgent(current.id)) {
                if ((yield* workflows.listAttaching(automation.id)).length > 0)
                  return yield* new Refused({ reason: "attached_to_workflow" });
              }
              return { ...current, status: "archived" as const };
            }),
          );
        }),
      "agents.create": (draft) =>
        Effect.gen(function* () {
          yield* requireSetup(draft);
          const now = yield* DateTime.now;
          const agent: Agent = {
            id: yield* random.uuidV4(),
            hasSummarizer: false,
            isContainerless: false,
            fallbackModel: null,
            lastResortModel: LAST_RESORT_MODEL,
            ...draft,
            creatorUserId: (yield* CurrentActor).id,
            isPublished: false,
            status: "active",
            role: "member",
            createdAt: now,
            updatedAt: now,
          };
          yield* agents.save(agent);
          return agent;
        }),
      "agents.publish": ({ agentId }) =>
        agents.modify(
          agentId,
          Effect.fnUntraced(function* (current) {
            const { id } = yield* CurrentActor;
            if (current.creatorUserId !== id) return yield* new NotFound();
            if (current.isPublished) return current;
            const now = yield* DateTime.now;
            yield* commandLog.append({
              command: "agents.publish",
              actorId: id,
              chatId: null,
              details: { agentId },
              createdAt: now,
            });
            return { ...current, isPublished: true, updatedAt: now };
          }),
        ),
      "agents.update": ({ agentId, ...draft }) =>
        Effect.gen(function* () {
          const agent = yield* findCustom(agentId);
          const actor = yield* CurrentActor;
          const allowed = (current: Agent) =>
            actor.chatId === undefined ||
            (actor.id !== agentId && hasOnlyInstructionOrModelChanges(current, draft));
          const denied = new AccessDenied({
            message:
              "An agent changes only another agent's instructions and models, never its own setup.",
          });
          if (!allowed(agent)) return yield* denied;
          // Provider lookups run outside the transaction. Recheck the grant on the locked setup.
          yield* requireSetup(draft, agent);
          return yield* agents.modify(
            agentId,
            Effect.fnUntraced(function* (current) {
              if (!allowed(current)) return yield* denied;
              return { ...current, ...draft, updatedAt: yield* DateTime.now };
            }),
          );
        }),
      "agents.changeRole": ({ agentId, role }) =>
        changeMembership(agentId, (current) =>
          Effect.succeed(current.role === role ? current : { ...current, role }),
        ),
    });
  }),
);
