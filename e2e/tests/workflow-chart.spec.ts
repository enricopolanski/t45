import { openTicket } from "../workflow.ts";
import { test, expect } from "../fixtures.ts";
import { expectRpcFailure, rpc } from "../rpc.ts";

interface Visit {
  id: string;
  stepDefinitionId: string;
  status: { type: string };
  values: Record<string, string>;
}

test("a reviewer sends a revision back into a fresh draft on the ticket's original chart", async ({
  signIn,
}) => {
  const page = await signIn("revision@example.test");
  await page.goto("/onboarding");
  await page.getByLabel("Organization name").fill("Revisions");
  await page.getByRole("button", { name: "Create organization" }).click();
  await expect(page.getByRole("heading", { name: "My work", level: 1 })).toBeVisible();
  const { workflowId } = await rpc<{ workflowId: string }>(page, "workflows.createWorkflow", {
    name: "Revision",
    edits: [
      { type: "add_step", stepId: "drafting", parentStepId: null, index: 0, name: "Drafting" },
      { type: "add_step", stepId: "reviewing", parentStepId: null, index: 1, name: "Reviewing" },
      ...["author", "subject"].map((id, index) => ({
        type: "add_field",
        stepId: "drafting",
        index,
        field: { type: "text", id, label: id },
      })),
    ],
  });
  await page.goto(`/settings/workflows/${workflowId}/steps`);
  await page.getByRole("button", { name: "Edit transitions" }).click();
  await page.getByRole("combobox", { name: "From state" }).click();
  await page.getByRole("option", { name: "Reviewing" }).click();
  await page.getByRole("textbox", { name: "Event name" }).fill("Request revision");
  await page.getByRole("combobox", { name: "Destination", exact: true }).click();
  await page.getByRole("option", { name: "Drafting" }).click();
  await page.getByRole("button", { name: "Add transition" }).click();
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByText("All changes saved.")).toBeVisible();

  const { stepId, version } = await openTicket(page, workflowId, "Proposal");
  await rpc(page, "workflows.saveWorkflowDraft", {
    versionId: version.id,
    revision: version.revision,
    edits: [],
    chart: null,
  });
  const {
    ticket: { id: ticketId },
  } = await rpc<{ ticket: { id: string } }>(page, "workflows.getStep", { stepId });
  const read = () => rpc<{ steps: Visit[] }>(page, "workflows.getTicket", { ticketId });
  await Promise.all(
    ["author", "subject"].map((fieldKey) =>
      rpc(page, "workflows.setStepField", { stepId, fieldKey, value: fieldKey }),
    ),
  );
  expect((await read()).steps[0]?.values).toEqual({ author: "author", subject: "subject" });
  await rpc(page, "workflows.markStepDone", { stepId });
  const review = (await read()).steps.at(-1)!;
  await expectRpcFailure(
    page,
    "workflows.sendEvent",
    { stepId: review.id, event: { type: "complete", data: null } },
    "invalid_event",
  );
  await page.goto(`/my-work/${review.id}`);
  await page.getByRole("button", { name: /Status: To do/ }).click();
  await page.getByRole("menuitem", { name: "Request revision" }).click();
  const dialog = page.getByRole("dialog", { name: "Request revision" });
  await dialog.getByRole("textbox").fill("Missing signature");
  await dialog.getByRole("button", { name: "Send" }).click();
  await expect(page).not.toHaveURL(new RegExp("/my-work/" + review.id + "$", "u"));
  await expect(page.getByText("Missing signature", { exact: true })).toBeVisible();
  const draft = (await read()).steps.at(-1)!;
  await expect(page).toHaveURL(new RegExp("/my-work/" + draft.id + "$", "u"));
  expect(draft.stepDefinitionId).toBe("drafting");
  expect(draft.id).not.toBe(stepId);
  expect(draft.values).toEqual({});
  await expectRpcFailure(
    page,
    "workflows.setStepField",
    { stepId, fieldKey: "author", value: "stale" },
    "NotFound",
  );
});
