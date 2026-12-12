import type { Page } from "@playwright/test";
import { rpc } from "./rpc.ts";

/** Adopt the authored version and let the signed-in member exercise all its views. */
export async function openTicket(
  page: Page,
  workflowId: string,
  title: string,
  stepHistoryAccess: ReadonlyArray<{ stepId: string; previousStepId: string }> = [],
) {
  const { userId } = (await (await page.request.get("/api/auth/session")).json()) as {
    userId: string;
  };
  const { version } = await rpc<{
    version: { id: string; revision: number; steps: Array<{ id: string }> };
  }>(page, "workflows.getWorkflow", { workflowId });
  const { projectId } = await rpc<{ projectId: string }>(page, "workflows.createProject", {
    workflowId,
  });
  for (const { id: stepId } of version.steps)
    await rpc(page, "workflows.addStepMember", { projectId, stepId, userId });
  if (stepHistoryAccess.length)
    await rpc(page, "workflows.updateProject", { projectId, stepHistoryAccess });
  await rpc(page, "workflows.adoptWorkflowVersion", {
    projectId,
    versionId: version.id,
    revision: version.revision,
  });
  const { stepId } = await rpc<{ stepId: string }>(page, "workflows.startTicket", {
    projectId,
    title,
  });
  return { version, stepId };
}
