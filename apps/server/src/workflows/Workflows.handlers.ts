import { Authorization, CurrentActor } from "@t45/contracts/auth/Authorization";
import { Workflows } from "@t45/contracts/resources/Workflows";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import { WorkflowService } from "./WorkflowService.ts";

const asActor = <A, E, R>(run: (actorId: string) => Effect.Effect<A, E, R>) =>
  Effect.flatMap(CurrentActor, ({ id }) => run(id));

export const layer = Workflows.middleware(Authorization).toLayer(
  Effect.gen(function* () {
    const workflows = yield* WorkflowService;
    return Workflows.of({
      "workflows.listWorkflows": () => asActor(() => workflows.listWorkflows),
      "workflows.getWorkflow": ({ workflowId }) =>
        asActor((id) => workflows.getWorkflow(id, workflowId)),
      "workflows.listProjects": () => asActor(workflows.listProjects),
      "workflows.listBoards": () => asActor(workflows.listBoards),
      "workflows.listStartableProjects": () => asActor(workflows.listStartableProjects),
      "workflows.getProject": ({ idOrSlug }) => asActor((id) => workflows.getProject(id, idOrSlug)),
      "workflows.getProjectBoard": (input) => asActor((id) => workflows.getProjectBoard(id, input)),
      "workflows.createWorkflow": (input) => asActor((id) => workflows.createWorkflow(id, input)),
      "workflows.renameWorkflow": (input) => asActor((id) => workflows.renameWorkflow(id, input)),
      "workflows.setWorkflowEditors": (input) =>
        asActor((id) => workflows.setWorkflowEditors(id, input)),
      "workflows.archiveWorkflow": ({ workflowId }) =>
        asActor((id) => workflows.archiveWorkflow(id, workflowId)),
      "workflows.saveWorkflowDraft": (input) =>
        asActor((id) => workflows.saveWorkflowDraft(id, input)),
      "workflows.createProject": (input) => asActor((id) => workflows.createProject(id, input)),
      "workflows.adoptWorkflowVersion": (input) =>
        asActor((id) => workflows.adoptWorkflowVersion(id, input)),
      "workflows.updateProject": (input) => asActor((id) => workflows.updateProject(id, input)),
      "workflows.addStepMember": (input) => asActor((id) => workflows.addStepMember(id, input)),
      "workflows.removeStepMember": (input) =>
        asActor((id) => workflows.removeStepMember(id, input)),
      "workflows.listStepAssignments": (input) =>
        asActor((id) => workflows.listStepAssignments(id, input)),
      "workflows.archiveProject": ({ projectId }) =>
        asActor((id) => workflows.archiveProject(id, projectId)),
      "workflows.getProjectWorkflow": ({ projectId }) =>
        asActor((id) => workflows.getProjectWorkflow(id, projectId)),
      "workflows.listTickets": (input) => asActor((id) => workflows.listTickets(id, input)),
      "workflows.getTicket": (input) => asActor((id) => workflows.getTicket(id, input)),
      "workflows.startTicket": (input) => asActor((id) => workflows.startTicket(id, input)),
      "workflows.cancelTicket": (input) => asActor((id) => workflows.cancelTicket(id, input)),
      "workflows.getStep": ({ stepId }) => asActor((id) => workflows.readStep(id, stepId)),
      "workflows.getStepResultHistory": (input) =>
        asActor((id) => workflows.getStepResultHistory(id, input)),
      "workflows.getStepPreview": (input) => asActor((id) => workflows.getStepPreview(id, input)),
      "workflows.watchStepPreview": (input) =>
        Stream.unwrap(asActor((id) => Effect.succeed(workflows.watchStepPreview(id, input)))),
      "workflows.setCalculatedStepRow": (input) =>
        asActor((id) => workflows.setCalculatedStepRow(id, input)),
      "workflows.approveCalculatedStep": (input) =>
        asActor((id) => workflows.approveCalculatedStep(id, input)),
      "workflows.setRecordAssociation": (input) =>
        asActor((id) => workflows.setRecordAssociation(id, input)),
      "workflows.removeAssociatedRecord": (input) =>
        asActor((id) => workflows.removeAssociatedRecord(id, input)),
      "workflows.getStepFields": (input) => asActor((id) => workflows.readStepFields(id, input)),
      "workflows.watchStep": ({ stepId }) =>
        Stream.unwrap(asActor((id) => Effect.succeed(workflows.watchStep(id, stepId)))),
      "workflows.setStepField": (input) => asActor((id) => workflows.setStepField(id, input)),
      "workflows.proposeStepField": (input) =>
        asActor((id) => workflows.proposeStepField(id, input)),
      "workflows.approveProposal": (input) => asActor((id) => workflows.approveProposal(id, input)),
      "workflows.discardProposal": (input) => asActor((id) => workflows.discardProposal(id, input)),
      "workflows.reviewProposals": (input) => asActor((id) => workflows.reviewProposals(id, input)),
      "workflows.setProposalFilters": (input) =>
        asActor((id) => workflows.setProposalFilters(id, input)),
      "workflows.confirmRecordEntry": (input) =>
        asActor((id) => workflows.confirmRecordEntry(id, input)),
      "workflows.markStepDone": ({ stepId }) => asActor((id) => workflows.markStepDone(id, stepId)),
      "workflows.runStepAutomation": (input) =>
        asActor((id) => workflows.runStepAutomation(id, input)),
      "workflows.stopStepAutomation": (input) =>
        asActor((id) => workflows.stopStepAutomation(id, input)),
      "workflows.setStepAssignee": (input) => asActor((id) => workflows.setStepAssignee(id, input)),
      "workflows.blockStep": (input) => asActor((id) => workflows.blockStep(id, input)),
      "workflows.unblockStep": ({ stepId }) => asActor((id) => workflows.unblockStep(id, stepId)),
      "workflows.commentOnStep": (input) => asActor((id) => workflows.commentOnStep(id, input)),
      "workflows.attachStepFile": (input) => asActor((id) => workflows.attachStepFile(id, input)),
      "workflows.exportStepResult": (input) =>
        asActor((id) => workflows.exportStepResult(id, input)),
    });
  }),
);
