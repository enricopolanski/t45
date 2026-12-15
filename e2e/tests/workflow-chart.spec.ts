import * as NodeCrypto from "node:crypto";
import type { Locator, Page } from "@playwright/test";

import { expect, test } from "../fixtures.ts";
import { rpc } from "../rpc.ts";

const choose = async (page: Page, editor: Locator, name: string, option: string) => {
  await editor.getByRole("combobox", { name, exact: true }).click();
  await page.getByRole("option", { name: option, exact: true }).click();
};

/** Picks a move from the open step's status. */
const move = async (page: Page, name: string) => {
  await page.getByRole("button", { name: /^Status:/ }).click();
  await page.getByRole("menuitem", { name, exact: true }).click();
};

test("a document goes back to its author until every review it needs accepts it", async ({
  signIn,
}) => {
  test.slow();
  const page = await signIn("workflow-admin@example.test");
  await rpc(page, "organization.update", {
    name: "Document reviews",
    avatar: { kind: "initial", color: "slate" },
  });
  const { userId } = (await (await page.request.get("/api/auth/session")).json()) as {
    userId: string;
  };
  const step = (stepId: string, index: number, name: string, parentStepId: string | null = null) =>
    ({ type: "add_step", stepId, parentStepId, index, name }) as const;
  const { workflowId } = await rpc<{ workflowId: string }>(page, "workflows.createWorkflow", {
    name: "Document revision",
    edits: [
      step("drafting", 0, "Drafting"),
      step("reviewing", 1, "Reviewing"),
      step("approving", 2, "Approving"),
      step("technical", 0, "Technical review", "reviewing"),
      step("editorial", 1, "Editorial review", "reviewing"),
      step("lawyer", 2, "Legal review", "reviewing"),
      {
        type: "add_field",
        stepId: "drafting",
        index: 0,
        field: { id: "summary", type: "text", label: "Summary" },
      },
      {
        type: "add_field",
        stepId: "drafting",
        index: 1,
        field: { id: "needs_legal", type: "boolean", label: "Needs legal review" },
      },
    ],
  });

  // The workflow's own events and the condition of one review, set in its step editor.
  await page.goto(`/settings/workflows/${workflowId}/steps`);
  const editor = page.getByRole("region", { name: "Step Editor" });
  const openStep = async (name: RegExp) => {
    const title = page.getByRole("button", { name });
    await title.click();
    return editor.getByRole("listitem").filter({ has: title });
  };
  const drafting = await openStep(/Drafting.*2 fields/);
  await drafting.getByLabel("New event").fill("Submit");
  await drafting.getByRole("button", { name: "Add event" }).click();
  await choose(page, drafting, "Where Submit goes from Drafting", "Reviewing");
  await drafting.getByRole("switch", { name: "Completes the step" }).click();

  const approving = await openStep(/Approving.*0 fields/);
  await approving.getByLabel("New event").fill("Reject");
  await approving.getByRole("button", { name: "Add event" }).click();
  await choose(page, approving, "Where Reject goes from Approving", "Drafting");
  await approving.getByRole("switch", { name: "Asks why" }).click();

  const reviewing = await openStep(/Reviewing.*3 sub-steps/);
  await choose(page, reviewing, "Add an event of another step", "Reject");
  await choose(page, reviewing, "Where Reject goes from Reviewing", "Drafting");
  await reviewing.getByRole("button", { name: "Edit", exact: true }).last().click();
  await choose(
    page,
    editor,
    "When to enter Legal review",
    "only when Drafting › Needs legal review is",
  );
  await expect(editor.getByRole("combobox", { name: "Value to enter Legal review" })).toHaveText(
    "Yes",
  );
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByText("All changes saved.")).toBeVisible();

  const { version } = await rpc<{ version: { id: string; revision: number } }>(
    page,
    "workflows.getWorkflow",
    { workflowId },
  );
  const { projectId } = await rpc<{ projectId: string }>(page, "workflows.createProject", {
    workflowId,
    name: "Documents",
  });
  for (const stepId of ["drafting", "reviewing", "approving"])
    await rpc(page, "workflows.addStepMember", { projectId, stepId, userId });
  await rpc(page, "workflows.adoptWorkflowVersion", {
    projectId,
    versionId: version.id,
    revision: version.revision,
  });
  const { stepId } = await rpc<{ stepId: string }>(page, "workflows.startTicket", {
    projectId,
    title: "Supply contract",
    commandId: NodeCrypto.randomUUID(),
  });
  const work = page.getByRole("region", { name: "My work" }).getByRole("link");
  const open = async (step: string) => {
    await page.goto("/my-work");
    await page
      .getByRole("link", { name: `Supply contract ${step} · Documents`, exact: true })
      .click();
  };
  const summary = page.getByRole("textbox", { name: "Summary" });
  const needsLegal = page.getByRole("switch", { name: "Needs legal review" });

  const reject = async (reason: string) => {
    await move(page, "Reject");
    const why = page.getByRole("dialog", { name: "Reject" });
    await why.getByLabel("Reason").fill(reason);
    await why.getByRole("button", { name: "Reject" }).click();
    await expect(work).toHaveCount(1);
  };
  const acceptReviews = async () => {
    for (const name of ["Technical review", "Editorial review"]) {
      await open(`Reviewing › ${name}`);
      await move(page, "Mark done");
      await expect(page.getByRole("button", { name: /^Status:/ })).toHaveCount(0);
    }
    await open("Reviewing");
    await move(page, "Mark done");
    await expect(work).toHaveCount(1);
  };

  // It needs a lawyer, so three review it at once, and the lawyer sends it back.
  await open("Drafting");
  await summary.fill("First version");
  await summary.blur();
  await needsLegal.click();
  await expect(needsLegal).toBeChecked();
  await move(page, "Submit");
  await expect(work).toHaveCount(4);
  await open("Reviewing › Legal review");
  await reject("The liability clause is missing.");

  // The author has it again as a new visit, with the reason and what they had written.
  await open("Drafting");
  await expect(page.getByText("The liability clause is missing.")).toBeVisible();
  await expect(page).not.toHaveURL(new RegExp(stepId));
  await expect(summary).toHaveValue("First version");
  await summary.fill("Second version");
  await summary.blur();
  await needsLegal.click();
  await expect(needsLegal).not.toBeChecked();
  await move(page, "Submit");

  // Without a lawyer this time, two reviews are enough.
  await expect(work).toHaveCount(3);
  await acceptReviews();

  // The approver sends it back too, and the next time round accepts it.
  await open("Approving");
  await reject("The date is wrong.");
  await open("Drafting");
  await expect(page.getByText("The date is wrong.")).toBeVisible();
  await move(page, "Submit");
  await expect(work).toHaveCount(3);
  await acceptReviews();
  await open("Approving");
  await move(page, "Mark done");
  await expect(work).toHaveCount(0);

  // The first visit stays as it was left.
  await page.goto(`/my-work/${stepId}`);
  await expect(
    page.getByRole("navigation", { name: "Item steps" }).getByRole("listitem"),
  ).toHaveText([
    /Drafting/,
    /Reviewing/,
    /Drafting/,
    /Reviewing/,
    /Approving/,
    /Drafting/,
    /Reviewing/,
    /Approving/,
  ]);
  await page.getByRole("tab", { name: "Data" }).click();
  await expect(summary).toHaveValue("First version");
});
