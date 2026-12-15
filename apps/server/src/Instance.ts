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
import * as AutomationRuns from "./automations/AutomationRuns.ts";
import * as AutomationsHttp from "./automations/http.ts";
import * as Schedules from "./automations/Schedules.ts";
import { BenchmarkRepository } from "./benchmarks/BenchmarkRepository.ts";
import * as CapabilityRepository from "./capabilities/CapabilityRepository.ts";
import type { ExecutionModel } from "./chats/AgentRuns.ts";
import * as ChatRepository from "./chats/ChatRepository.ts";
import { ChatService } from "./chats/ChatService.ts";
import * as CollectionRecordRepository from "./collections/CollectionRecordRepository.ts";
import * as CollectionRepository from "./collections/CollectionRepository.ts";
import * as CollectionService from "./collections/CollectionService.ts";
import * as HttpServer from "./http.ts";
import * as OrgHttp from "./org/http.ts";
import * as OrganizationRepository from "./org/OrganizationRepository.ts";
import * as UserRepository from "./org/UserRepository.ts";
import { UserService } from "./org/UserService.ts";
import * as CommandLogRepository from "./persistence/CommandLogRepository.ts";
import { RunnerService } from "./runner/RunnerService.ts";
import * as Authority from "./runtime/Authority.ts";
import * as ProgramRepository from "./runtime/ProgramRepository.ts";
import * as Runtime from "./runtime/Runtime.ts";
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
      CapabilityRepository.layer,
      CollectionRecordRepository.layer,
    ),
  ),
  // Saving an agent publishes its program.
  Layer.provideMerge(Layer.merge(ProgramRepository.layer, Authority.layer)),
);

const WorkflowRepositories = Layer.mergeAll(
  WorkflowRepository.layer,
  ProjectRepository.layer,
  TicketRepository.layer,
  NotificationRepository.layer,
  CommandLogRepository.layer,
);

/** Agents' chats and automations' runs, as programs on the runtime. */
const storeWithRuns = (executionModel?: ExecutionModel) =>
  Layer.merge(
    executionModel === undefined ? ChatService.layer : ChatService.forModel(executionModel),
    AutomationRuns.layer,
  ).pipe(
    Layer.provideMerge(Runtime.layer),
    Layer.provideMerge(RunnerService.layer),
    // Saving an automation publishes its program.
    Layer.provideMerge(AutomationRepository.layer),
    Layer.provideMerge(WorkflowRepositories),
    Layer.provideMerge(Store),
    Layer.provideMerge(OrganizationRepository.layer),
  );

const Collections = CollectionService.layer.pipe(Layer.provideMerge(CollectionRepository.layer));

/**
 * The services one T45 instance owns: session state, execution state and background jobs, on the
 * database (`SqlClient`) and files its platform provides. Each instance builds its own. The
 * runtime's dispatcher starts last, once every service registered what it works or hears.
 */
export const dependencies = (executionModel?: ExecutionModel) =>
  Runtime.layerDispatcher.pipe(
    Layer.provideMerge(
      Layer.effect(UserService, UserService.make).pipe(
        Layer.provide(Authentication.layer),
        Layer.provideMerge(WorkflowService.layer),
        Layer.provideMerge(Collections),
        Layer.provideMerge(Schedules.layer),
        Layer.provideMerge(BenchmarkRepository.layer),
        Layer.provideMerge(storeWithRuns(executionModel)),
      ),
    ),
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
