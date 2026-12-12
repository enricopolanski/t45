import { benchmarking } from "@t45/capabilities/benchmarking";
import { projectOperations } from "@t45/capabilities/projects";
import { stepOperations, stepReview } from "@t45/capabilities/steps";
import { stepScripts } from "@t45/capabilities/step-scripts";
import { workflowDrafting } from "@t45/capabilities/workflows";
import { documentExtraction, extractionSaving } from "@t45/capabilities/document-extraction";
import { hasCapability } from "@t45/contracts/models/Participant";
import { STEP_COMPLETION_CAPABILITY_ID } from "@t45/contracts/resources/AgentTools";
import { AccessDenied, Authorization, CurrentActor } from "@t45/contracts/auth/Authorization";
import { Workflows } from "@t45/contracts/resources/Workflows";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import { WorkflowService } from "./WorkflowService.ts";

/** Each RPC states which capabilities grant it. Membership checks belong to the operation. */
const asActor = <A, E, R>(
  run: (actorId: string) => Effect.Effect<A, E, R>,
  ...grants: ReadonlyArray<string>
) =>
  Effect.gen(function* () {
    const actor = yield* CurrentActor;
    if (!hasCapability(actor, ...grants))
      return yield* new AccessDenied({ message: "This operation hasn't been delegated." });
    return yield* run(actor.id);
  });

const handle =
  <Input, A, E, R>(
    run: (actorId: string, input: Input) => Effect.Effect<A, E, R>,
    ...grants: ReadonlyArray<string>
  ) =>
  (input: Input) =>
    asActor((id) => run(id, input), ...grants);

const step = stepOperations.id;
const project = projectOperations.id;
const extract = [documentExtraction.id, extractionSaving.id];

export const layer = Workflows.middleware(Authorization).toLayer(
  Effect.gen(function* () {
    const workflows = yield* WorkflowService;
    return Workflows.of({
      "workflows.listWorkflows": () =>
        asActor(() => workflows.listWorkflows, benchmarking.id, workflowDrafting.id),
      "workflows.getWorkflow": ({ workflowId }) =>
        asActor(
          (id) => workflows.getWorkflow(id, workflowId),
          benchmarking.id,
          workflowDrafting.id,
        ),
      "workflows.listProjects": () => asActor(workflows.listProjects),
      "workflows.listBoards": () => asActor(workflows.listBoards),
      "workflows.listStartableProjects": () => asActor(workflows.listStartableProjects),
      "workflows.getProject": ({ idOrSlug }) => asActor((id) => workflows.getProject(id, idOrSlug)),
      "workflows.getProjectBoard": handle(workflows.getProjectBoard),
      "workflows.createWorkflow": handle(workflows.createWorkflow),
      "workflows.renameWorkflow": handle(workflows.renameWorkflow),
      "workflows.setWorkflowEditors": handle(workflows.setWorkflowEditors),
      "workflows.archiveWorkflow": ({ workflowId }) =>
        asActor((id) => workflows.archiveWorkflow(id, workflowId)),
      "workflows.saveWorkflowDraft": handle(workflows.saveWorkflowDraft),
      "workflows.createProject": handle(workflows.createProject),
      "workflows.adoptWorkflowVersion": handle(workflows.adoptWorkflowVersion),
      "workflows.updateProject": handle(workflows.updateProject),
      "workflows.addStepMember": handle(workflows.addStepMember),
      "workflows.removeStepMember": handle(workflows.removeStepMember),
      "workflows.listStepAssignments": handle(workflows.listStepAssignments),
      "workflows.archiveProject": ({ projectId }) =>
        asActor((id) => workflows.archiveProject(id, projectId)),
      "workflows.getProjectWorkflow": ({ projectId }) =>
        asActor((id) => workflows.getProjectWorkflow(id, projectId), project),
      "workflows.listTickets": handle(workflows.listTickets, project),
      "workflows.getTicket": handle(workflows.getTicket, project),
      "workflows.startTicket": handle(workflows.startTicket, project),
      "workflows.fileSupportRequest": handle(workflows.fileSupportRequest),
      "workflows.cancelTicket": handle(workflows.cancelTicket),
      "workflows.getStep": ({ stepId }) =>
        asActor((id) => workflows.readStep(id, stepId), step, stepReview.id, project, ...extract),
      "workflows.getStepResultHistory": handle(workflows.getStepResultHistory),
      "workflows.setCalculatedStepRow": handle(workflows.setCalculatedStepRow, step),
      "workflows.setCalculatedItem": handle(workflows.setCalculatedItem, step),
      "workflows.excludeCalculatedItem": handle(workflows.excludeCalculatedItem, step),
      "workflows.setCandidateRemoved": handle(workflows.setCandidateRemoved, step),
      "workflows.setCandidateNote": handle(workflows.setCandidateNote, step),
      "workflows.approveCalculatedStep": handle(workflows.approveCalculatedStep, stepReview.id),
      "workflows.setRecordAssociation": handle(workflows.setRecordAssociation, step),
      "workflows.removeAssociatedRecord": handle(workflows.removeAssociatedRecord, step),
      "workflows.getStepScripts": ({ stepId }) =>
        asActor((id) => workflows.getStepScripts(id, stepId), stepScripts.id),
      "workflows.editStepScript": handle(workflows.editStepScript, stepScripts.id),
      "workflows.getStepFields": handle(workflows.readStepFields, step, project, ...extract),
      "workflows.watchStep": ({ stepId, shouldSummarizeRecords }) =>
        Stream.unwrap(
          asActor((id) =>
            Effect.succeed(workflows.watchStep(id, stepId, shouldSummarizeRecords === true)),
          ),
        ),
      "workflows.getStepRecord": handle(workflows.getStepRecord),
      "workflows.setStepField": handle(workflows.setStepField, step, project, ...extract),
      "workflows.proposeStepField": handle(workflows.proposeStepField, step, project),
      "workflows.approveProposal": handle(workflows.approveProposal, stepReview.id),
      "workflows.discardProposal": handle(workflows.discardProposal, stepReview.id),
      "workflows.reviewProposals": handle(workflows.reviewProposals, stepReview.id),
      "workflows.setProposalFilters": handle(workflows.setProposalFilters, step),
      "workflows.confirmRecordEntry": handle(workflows.confirmRecordEntry, step),
      "workflows.sendEvent": handle(
        workflows.sendEvent,
        step,
        project,
        STEP_COMPLETION_CAPABILITY_ID,
      ),
      "workflows.markStepDone": ({ stepId }) =>
        asActor((id) => workflows.markStepDone(id, stepId), STEP_COMPLETION_CAPABILITY_ID),
      "workflows.runStepAutomation": handle(workflows.runStepAutomation),
      "workflows.stopStepAutomation": handle(workflows.stopStepAutomation),
      "workflows.setStepAssignee": handle(workflows.setStepAssignee),
      "workflows.blockStep": handle(workflows.blockStep, step),
      "workflows.unblockStep": ({ stepId }) =>
        asActor((id) => workflows.unblockStep(id, stepId), step),
      "workflows.commentOnStep": handle(workflows.commentOnStep, step, ...extract),
      "workflows.attachStepFile": handle(workflows.attachStepFile, step),
      "workflows.exportStepResult": handle(workflows.exportStepResult),
    });
  }),
);
