import { Authorization, CurrentActor } from "@t45/contracts/auth/Authorization";
import { Workflows } from "@t45/contracts/resources/Workflows";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import { CurrentUser } from "../auth/Authorization.ts";
import { WorkflowService } from "./WorkflowService.ts";

const asViewer = <A, E, R>(run: (actorId: string) => Effect.Effect<A, E, R>) =>
  Effect.flatMap(CurrentUser, ({ id }) => run(id));
const caller = Effect.map(CurrentActor, ({ id }) => id);
/** For what a step's agents do as its people do; the service refuses them what only a person does. */
const asActor = <A, E, R>(run: (actorId: string) => Effect.Effect<A, E, R>) =>
  Effect.flatMap(caller, run);

export const layer = Workflows.middleware(Authorization).toLayer(
  Effect.gen(function* () {
    const workflows = yield* WorkflowService;
    return Workflows.of({
      "workflows.listWorkflows": () => asActor(() => workflows.listWorkflows),
      "workflows.getWorkflow": ({ workflowId }) =>
        asActor((id) => workflows.getWorkflow(id, workflowId)),
      "workflows.listProjects": () => asViewer(workflows.listProjects),
      "workflows.listBoards": () => asViewer(workflows.listBoards),
      "workflows.listStartableProjects": () => asViewer(workflows.listStartableProjects),
      "workflows.getProject": ({ idOrSlug }) =>
        asViewer((id) => workflows.getProject(id, idOrSlug)),
      "workflows.getProjectBoard": (input) =>
        asViewer((id) => workflows.getProjectBoard(id, input)),
      "workflows.createWorkflow": (input) => asViewer((id) => workflows.createWorkflow(id, input)),
      "workflows.renameWorkflow": (input) => asViewer((id) => workflows.renameWorkflow(id, input)),
      "workflows.setWorkflowEditors": (input) =>
        asViewer((id) => workflows.setWorkflowEditors(id, input)),
      "workflows.archiveWorkflow": ({ workflowId }) =>
        asViewer((id) => workflows.archiveWorkflow(id, workflowId)),
      "workflows.saveWorkflowDraft": (input) =>
        asViewer((id) => workflows.saveWorkflowDraft(id, input)),
      "workflows.createProject": (input) => asViewer((id) => workflows.createProject(id, input)),
      "workflows.adoptWorkflowVersion": (input) =>
        asViewer((id) => workflows.adoptWorkflowVersion(id, input)),
      "workflows.updateProject": (input) => asViewer((id) => workflows.updateProject(id, input)),
      "workflows.addStepMember": (input) => asViewer((id) => workflows.addStepMember(id, input)),
      "workflows.removeStepMember": (input) =>
        asViewer((id) => workflows.removeStepMember(id, input)),
      "workflows.listStepAssignments": (input) =>
        asViewer((id) => workflows.listStepAssignments(id, input)),
      "workflows.archiveProject": ({ projectId }) =>
        asViewer((id) => workflows.archiveProject(id, projectId)),
      "workflows.getProjectWorkflow": ({ projectId }) =>
        Effect.flatMap(caller, (actor) => workflows.getProjectWorkflow(actor, projectId)),
      "workflows.listTickets": (input) =>
        Effect.flatMap(caller, (actor) => workflows.listTickets(actor, input)),
      "workflows.getTicket": (input) =>
        Effect.flatMap(caller, (actor) => workflows.getTicket(actor, input)),
      "workflows.startTicket": (input) =>
        Effect.flatMap(caller, (actor) => workflows.startTicket(actor, input)),
      "workflows.fileSupportRequest": (input) =>
        asViewer((id) => workflows.fileSupportRequest(id, input)),
      "workflows.cancelTicket": (input) => asViewer((id) => workflows.cancelTicket(id, input)),
      "workflows.getStep": ({ stepId }) =>
        Effect.flatMap(caller, (actor) => workflows.readStep(actor, stepId)),
      "workflows.getStepResultHistory": (input) =>
        asViewer((id) => workflows.getStepResultHistory(id, input)),
      "workflows.setCalculatedStepRow": (input) =>
        asActor((id) => workflows.setCalculatedStepRow(id, input)),
      "workflows.setCalculatedItem": (input) =>
        asActor((id) => workflows.setCalculatedItem(id, input)),
      "workflows.excludeCalculatedItem": (input) =>
        asActor((id) => workflows.excludeCalculatedItem(id, input)),
      "workflows.setCandidateRemoved": (input) =>
        asActor((id) => workflows.setCandidateRemoved(id, input)),
      "workflows.setCandidateNote": (input) =>
        asActor((id) => workflows.setCandidateNote(id, input)),
      "workflows.approveCalculatedStep": (input) =>
        asActor((id) => workflows.approveCalculatedStep(id, input)),
      "workflows.setRecordAssociation": (input) =>
        asActor((id) => workflows.setRecordAssociation(id, input)),
      "workflows.removeAssociatedRecord": (input) =>
        asActor((id) => workflows.removeAssociatedRecord(id, input)),
      "workflows.getStepScripts": ({ stepId }) =>
        Effect.flatMap(caller, (actor) => workflows.getStepScripts(actor, stepId)),
      "workflows.editStepScript": (input) =>
        Effect.flatMap(caller, (actor) => workflows.editStepScript(actor, input)),
      "workflows.getStepFields": (input) =>
        Effect.flatMap(caller, (actor) => workflows.readStepFields(actor, input)),
      "workflows.watchStep": ({ stepId, shouldSummarizeRecords }) =>
        Stream.unwrap(
          asViewer((id) =>
            Effect.succeed(workflows.watchStep(id, stepId, shouldSummarizeRecords === true)),
          ),
        ),
      "workflows.getStepRecord": (input) => asViewer((id) => workflows.getStepRecord(id, input)),
      "workflows.setStepField": (input) =>
        Effect.flatMap(caller, (actor) => workflows.setStepField(actor, input)),
      "workflows.proposeStepField": (input) =>
        Effect.flatMap(caller, (actor) => workflows.proposeStepField(actor, input)),
      "workflows.approveProposal": (input) => asActor((id) => workflows.approveProposal(id, input)),
      "workflows.discardProposal": (input) => asActor((id) => workflows.discardProposal(id, input)),
      "workflows.reviewProposals": (input) => asActor((id) => workflows.reviewProposals(id, input)),
      "workflows.setProposalFilters": (input) =>
        Effect.flatMap(caller, (actor) => workflows.setProposalFilters(actor, input)),
      "workflows.confirmRecordEntry": (input) =>
        Effect.flatMap(caller, (actor) => workflows.confirmRecordEntry(actor, input)),
      "workflows.markStepDone": (input) =>
        Effect.flatMap(caller, (actor) => workflows.markStepDone(actor, input)),
      "workflows.sendStepEvent": (input) =>
        Effect.flatMap(caller, (actor) => workflows.sendStepEvent(actor, input)),
      "workflows.runStepAutomation": (input) =>
        asViewer((id) => workflows.runStepAutomation(id, input)),
      "workflows.stopStepAutomation": (input) =>
        asViewer((id) => workflows.stopStepAutomation(id, input)),
      "workflows.setStepAssignee": (input) =>
        asViewer((id) => workflows.setStepAssignee(id, input)),
      "workflows.blockStep": (input) => asActor((id) => workflows.blockStep(id, input)),
      "workflows.unblockStep": (input) => asActor((id) => workflows.unblockStep(id, input)),
      "workflows.commentOnStep": (input) =>
        Effect.flatMap(caller, (actor) => workflows.commentOnStep(actor, input)),
      "workflows.attachStepFile": (input) =>
        Effect.flatMap(caller, (actor) => workflows.attachStepFile(actor, input)),
      "workflows.exportStepResult": (input) =>
        asViewer((id) => workflows.exportStepResult(id, input)),
    });
  }),
);
