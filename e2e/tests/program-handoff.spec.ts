import { openTicket } from "../workflow.ts";
import { expect, test } from "../fixtures.ts";
import { rpc } from "../rpc.ts";

test("the next view's program receives the reference returned by the first view's program", async ({
  signIn,
}) => {
  const page = await signIn("orders@example.test");
  await page.goto("/onboarding");
  await page.getByLabel("Organization name").fill("Orders");
  await page.getByRole("button", { name: "Create organization" }).click();
  await expect(page.getByRole("heading", { name: "My work", level: 1 })).toBeVisible();

  const text = { type: "string" };
  const order = { type: "object", properties: { reference: text }, required: ["reference"] };
  const intake = await rpc<{ id: string }>(page, "programs.create", {
    name: "Extract order reference",
    protocol: { incoming: { submit: order }, outgoing: {}, output: text },
    chart: {
      initial: "waiting",
      states: {
        waiting: { on: { submit: [{ target: "received" }] } },
        received: { type: "final" },
      },
      output: { from: "event", path: ["reference"] },
    },
  });
  const receipt = await rpc<{ id: string }>(page, "programs.create", {
    name: "Confirm order reference",
    protocol: { input: text, incoming: {}, outgoing: {}, output: text },
    chart: {
      initial: "confirmed",
      states: { confirmed: { type: "final" } },
      output: { from: "input" },
    },
  });

  const views = ["Ordering", "Dispatch"];
  const { workflowId } = await rpc<{ workflowId: string }>(page, "workflows.createWorkflow", {
    name: "Fulfilment",
    edits: views.map((name, index) => ({
      type: "add_step",
      stepId: name,
      parentStepId: null,
      index,
      name,
    })),
    chart: {
      initial: "Ordering",
      states: [
        {
          viewId: "Ordering",
          programs: [{ slot: "intake", programId: intake.id }],
          transitions: [
            {
              on: { message: "Submit order", schema: order },
              send: { slot: "intake", event: "submit", data: { from: "message" } },
            },
            { on: { slot: "intake", outcome: "completed" }, target: "Dispatch" },
          ],
        },
        {
          viewId: "Dispatch",
          programs: [{ slot: "receipt", programId: receipt.id, input: { from: "message" } }],
          transitions: [{ on: "complete", target: null }],
        },
      ],
    },
  });
  const { stepId } = await openTicket(page, workflowId, "Replacement parts", [
    { stepId: "Dispatch", previousStepId: "Ordering" },
  ]);

  await page.goto(`/my-work/${stepId}`);
  await expect(page.getByText("intake · Running", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: /Status: To do/ }).click();
  await page.getByRole("menuitem", { name: "Submit order" }).click();
  const dialog = page.getByRole("dialog", { name: "Submit order" });
  await dialog.getByRole("textbox").fill(JSON.stringify({ reference: "PO-3842" }));
  await dialog.getByRole("button", { name: "Send" }).click();

  const navigation = page.getByRole("navigation", { name: "Item steps" });
  await navigation.getByRole("link", { name: /Dispatch.*In progress/ }).click();
  const result = page.locator("details").filter({ hasText: "receipt · Completed" });
  await result.locator("summary").click();
  await expect(result.getByText("PO-3842", { exact: true })).toBeVisible();
});
