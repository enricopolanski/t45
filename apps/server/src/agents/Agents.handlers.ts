import {
  type Agent,
  canManage,
  canUse,
  isBuiltIn,
  parseModelReference,
  Refused,
} from "@t45/contracts/models/Agent";
import { lastAdminRefusal } from "@t45/contracts/models/User";
import { NotFound } from "@t45/contracts/resources/errors";
import { Agents, AgentSummary } from "@t45/contracts/resources/Agents";
import { Authorization, CurrentActor } from "@t45/contracts/auth/Authorization";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

import { AutomationRepository } from "../automations/AutomationRepository.ts";
import { UserRepository } from "../org/UserRepository.ts";
import { CommandLogRepository } from "../persistence/CommandLogRepository.ts";
import { WorkflowRepository } from "../workflows/WorkflowRepository.ts";
import { AgentRepository } from "./AgentRepository.ts";
import { SkillRepository } from "./SkillRepository.ts";
import { CapabilityRepository } from "../capabilities/CapabilityRepository.ts";
import * as ServerConfig from "../config.ts";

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

/** The models Anthropic offers the server's key. */
const ANTHROPIC_MODELS_URL = "https://api.anthropic.com/v1/models?limit=1000";

/** The efforts Anthropic's models can offer, which OpenCode names its Anthropic variants after. */
const ANTHROPIC_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;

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
    const skills = yield* SkillRepository;
    const capabilities = yield* CapabilityRepository;
    const automations = yield* AutomationRepository;
    const workflows = yield* WorkflowRepository;
    const commandLog = yield* CommandLogRepository;
    const httpClient = yield* HttpClient.HttpClient;
    const crypto = yield* Crypto.Crypto;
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
    const anthropicApiKey = yield* ServerConfig.anthropicApiKey;
    const openCodeGoModels = httpClient.get(MODELS_URL).pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap(decodeModels),
      Effect.map(({ data }) =>
        data.map(({ id, capabilities }) => ({
          slug: `opencode-go/${id}`,
          name: id,
          efforts: capabilities.reasoning.effort ?? [],
        })),
      ),
    );
    const anthropicModels = Option.match(anthropicApiKey, {
      onNone: () => Effect.succeed([]),
      onSome: (key) =>
        httpClient
          .execute(
            HttpClientRequest.get(ANTHROPIC_MODELS_URL).pipe(
              HttpClientRequest.setHeaders({
                "x-api-key": Redacted.value(key),
                "anthropic-version": "2023-06-01",
              }),
            ),
          )
          .pipe(
            Effect.flatMap(HttpClientResponse.filterStatusOk),
            Effect.flatMap(decodeAnthropicModels),
            Effect.map(({ data }) =>
              data.map(({ id, display_name, capabilities }) => ({
                slug: `anthropic/${id}`,
                name: `${display_name} (Anthropic)`,
                efforts: ANTHROPIC_EFFORTS.filter(
                  (effort) => capabilities.effort[effort].supported,
                ),
              })),
            ),
            // Anthropic failing to answer leaves the OpenCode Go models offered.
            Effect.orElseSucceed(() => []),
          ),
    });
    const models = yield* Effect.all([openCodeGoModels, anthropicModels], {
      concurrency: "unbounded",
    }).pipe(
      Effect.map((lists) => lists.flat()),
      Effect.timeout("15 seconds"),
      Effect.cachedWithTTL("5 minutes"),
    );
    const requireOfferedModel = (model: string) =>
      models.pipe(
        Effect.orElseSucceed(() => []),
        Effect.flatMap((offered) => {
          const { slug, effort } = parseModelReference(model);
          const entry = offered.find((candidate) => candidate.slug === slug);
          return entry !== undefined && (effort === null || entry.efforts.includes(effort))
            ? Effect.void
            : new Refused({ reason: "model_unavailable" });
        }),
      );
    const requireSkills = (skillIds: ReadonlyArray<string>) =>
      Effect.forEach(skillIds, (skillId) =>
        skills
          .get(skillId)
          .pipe(
            Effect.flatMap((skill) =>
              skill === null ? new Refused({ reason: "skill_not_found" }) : Effect.void,
            ),
          ),
      );
    const save = (agent: Agent) => agents.save(agent).pipe(Effect.as(agent));
    const requireCapabilities = (capabilityIds: ReadonlyArray<string>) =>
      Effect.forEach(capabilityIds, (capabilityId) =>
        capabilities
          .get(capabilityId)
          .pipe(
            Effect.flatMap((capability) =>
              capability === null ? new Refused({ reason: "capability_not_found" }) : Effect.void,
            ),
          ),
      );

    return Agents.of({
      "agents.list": () =>
        Effect.gen(function* () {
          const member = yield* currentMember;
          return (yield* agents.list)
            .filter((agent) => canUse(agent, member.userId) || canManage(agent, member))
            .map((agent) => Struct.pick(agent, Struct.keys(AgentSummary.fields)));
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
          const agent = yield* findCustom(agentId);
          if (agent.status === "archived") return agent;
          // An agent that a step of some workflow version reaches, through an automation that
          // isn't archived, stays active. Checked in the archive's own transaction.
          const archived = yield* agents.modify(
            agent.id,
            Effect.fnUntraced(function* (current) {
              for (const automation of yield* automations.listForAgent(current.id)) {
                if ((yield* workflows.listAttaching(automation.id)).length > 0)
                  return yield* new Refused({ reason: "attached_to_workflow" });
              }
              const refusal = lastAdminRefusal(yield* users.list, yield* agents.list, current.id);
              if (refusal !== null) return yield* new Refused({ reason: refusal });
              return { ...current, status: "archived" as const, updatedAt: yield* DateTime.now };
            }),
          );
          return archived ?? (yield* new NotFound());
        }),
      "agents.create": (draft) =>
        Effect.gen(function* () {
          yield* requireOfferedModel(draft.model);
          yield* requireSkills(draft.skills);
          yield* requireCapabilities(draft.capabilities);
          const now = yield* DateTime.now;
          return yield* save({
            id: yield* crypto.randomUUIDv4().pipe(Effect.orDie),
            hasSummarizer: false,
            ...draft,
            creatorUserId: (yield* CurrentActor).id,
            isPublished: false,
            status: "active",
            role: "member",
            createdAt: now,
            updatedAt: now,
          });
        }),
      "agents.publish": ({ agentId }) =>
        Effect.gen(function* () {
          const { id } = yield* CurrentActor;
          const agent = yield* agents.get(agentId);
          if (agent === null || agent.creatorUserId !== id) return yield* new NotFound();
          // The log entry commits with the publication it records.
          const published = yield* agents
            .modify(
              agent.id,
              Effect.fnUntraced(function* (current) {
                if (current.isPublished) return current;
                const now = yield* DateTime.now;
                yield* commandLog.append({
                  command: "agents.publish",
                  actorId: id,
                  chatId: null,
                  details: { agentId: current.id },
                  createdAt: now,
                });
                return { ...current, isPublished: true, updatedAt: now };
              }),
            )
            .pipe(Effect.orDie);
          return published ?? (yield* new NotFound());
        }),
      "agents.update": ({ agentId, ...draft }) =>
        Effect.gen(function* () {
          const agent = yield* findCustom(agentId);
          if (draft.model !== agent.model) yield* requireOfferedModel(draft.model);
          yield* requireSkills(draft.skills);
          yield* requireCapabilities(draft.capabilities);
          return yield* save({ ...agent, ...draft, updatedAt: yield* DateTime.now });
        }),
      "agents.changeRole": ({ agentId, role }) =>
        Effect.gen(function* () {
          const changed = yield* agents.modify(
            agentId,
            Effect.fnUntraced(function* (current) {
              if (current.role === role) return current;
              const refusal = lastAdminRefusal(yield* users.list, yield* agents.list, current.id);
              if (refusal !== null) return yield* new Refused({ reason: refusal });
              return { ...current, role, updatedAt: yield* DateTime.now };
            }),
          );
          return changed ?? (yield* new NotFound());
        }),
    });
  }),
);
