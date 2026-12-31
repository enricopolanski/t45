import * as Layer from "effect/Layer";

import * as AppRpc from "./AppRpc.ts";
import * as BuiltIns from "./BuiltIns.ts";
import * as AgentRepository from "./agents/AgentRepository.ts";
import * as SkillRepository from "./agents/SkillRepository.ts";
import * as AttachmentRepository from "./attachments/AttachmentRepository.ts";
import * as AttachmentsHttp from "./attachments/http.ts";
import * as Authentication from "./auth/Authentication.ts";
import * as AuthHttp from "./auth/http.ts";
import * as AutomationRepository from "./automations/AutomationRepository.ts";
import * as DataTypeRepository from "./automations/DataTypeRepository.ts";
import * as ChartAutomationRepository from "./automations/ChartAutomationRepository.ts";
import * as ChartRunRepository from "./automations/ChartRunRepository.ts";
import * as ChartRuns from "./automations/ChartRuns.ts";
import * as AutomationsHttp from "./automations/http.ts";
import * as Schedules from "./automations/Schedules.ts";
import { BenchmarkRepository } from "./benchmarks/BenchmarkRepository.ts";
import * as CapabilityRepository from "./capabilities/CapabilityRepository.ts";
import type { ExecutionModel } from "./chats/AutomationRuns.ts";
import * as ChatRepository from "./chats/ChatRepository.ts";
import { ChatService } from "./chats/ChatService.ts";
import * as CollectionRecordRepository from "./collections/CollectionRecordRepository.ts";
import * as CollectionRepository from "./collections/CollectionRepository.ts";
import * as CollectionService from "./collections/CollectionService.ts";
import * as ActorRepository from "./engine/ActorRepository.ts";
import * as DefinitionRepository from "./engine/DefinitionRepository.ts";
import * as Engine from "./engine/Engine.ts";
import * as HttpServer from "./http.ts";
import * as OrgHttp from "./org/http.ts";
import * as OrganizationRepository from "./org/OrganizationRepository.ts";
import * as UserRepository from "./org/UserRepository.ts";
import { UserService } from "./org/UserService.ts";
import * as CommandLogRepository from "./persistence/CommandLogRepository.ts";
import { RunnerService } from "./runner/RunnerService.ts";
import * as NotificationRepository from "./workflows/NotificationRepository.ts";
import * as TicketRepository from "./workflows/TicketRepository.ts";
import * as WorkflowRepository from "./workflows/WorkflowRepository.ts";
import * as ProjectRepository from "./workflows/ProjectRepository.ts";
import * as WorkflowService from "./workflows/WorkflowService.ts";

const Store = BuiltIns.layer.pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      UserRepository.layer,
      ChatRepository.layer,
      AttachmentRepository.layer,
      AgentRepository.layer,
      SkillRepository.layer,
      DataTypeRepository.layer,
      CapabilityRepository.layer,
      CollectionRecordRepository.layer,
    ),
  ),
);

const WorkflowRepositories = Layer.mergeAll(
  WorkflowRepository.layer,
  ProjectRepository.layer,
  TicketRepository.layer,
  NotificationRepository.layer,
  CommandLogRepository.layer,
);

const storeWithChats = (executionModel?: ExecutionModel) =>
  (executionModel === undefined ? ChatService.layer : ChatService.forModel(executionModel)).pipe(
    // The services on top of it register their charts.
    Layer.provideMerge(Engine.layer),
    Layer.provideMerge(Layer.merge(ActorRepository.layer, DefinitionRepository.layer)),
    Layer.provideMerge(RunnerService.layer),
    // Chats read their automation's run queue.
    Layer.provideMerge(AutomationRepository.layer),
    Layer.provideMerge(Layer.merge(ChartAutomationRepository.layer, ChartRunRepository.layer)),
    Layer.provideMerge(WorkflowRepositories),
    Layer.provideMerge(Store),
    Layer.provideMerge(OrganizationRepository.layer),
  );

const Collections = CollectionService.layer.pipe(Layer.provideMerge(CollectionRepository.layer));

/**
 * The services one T45 instance owns: session state, execution state and background jobs, on the
 * database (`SqlClient`) and files its platform provides. Each instance builds its own.
 */
export const dependencies = (executionModel?: ExecutionModel) =>
  Engine.layerResumed.pipe(
    Layer.provideMerge(Layer.effect(UserService, UserService.make)),
    Layer.provide(Authentication.layer),
    Layer.provideMerge(WorkflowService.layer),
    Layer.provideMerge(ChartRuns.layer),
    Layer.provideMerge(Collections),
    Layer.provideMerge(Schedules.layer),
    Layer.provideMerge(BenchmarkRepository.layer),
    Layer.provideMerge(storeWithChats(executionModel)),
  );

export const Dependencies = dependencies();

/** The routes agents use, including those in an isolated benchmark attempt. */
export const ToolRoutes = Layer.mergeAll(
  AttachmentsHttp.layer,
  AppRpc.layer,
  HttpServer.sameOrigin,
);

/** The API every platform serves for an instance, behind the same-origin guard. */
export const ApiRoutes = Layer.mergeAll(
  AuthHttp.layer,
  OrgHttp.layer,
  AutomationsHttp.layer,
  ToolRoutes,
);
