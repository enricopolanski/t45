import { expect, test } from "../fixtures.ts";
import { rpc } from "../rpc.ts";

test("grants one automation membership and revokes its webhook when its sponsor loses admin", async ({
  signIn,
}) => {
  const sponsor = "sponsor@example.test";
  const page = await signIn(sponsor);
  await rpc(page, "organization.update", {
    name: "Purchasing",
    avatar: { kind: "initial", color: "slate" },
  });
  const [agent] = await rpc<Array<{ id: string }>>(page, "agents.list", null);
  const automation = await rpc<{ id: string }>(page, "automations.create", {
    title: "Sort invoices",
    prompt: "Sort today's invoices.",
    agentId: agent!.id,
  });
  await page.goto(`/settings/automations/runs?automationId=${automation.id}`);
  await page.getByRole("button", { name: "Actions for Sort invoices" }).click();
  await page.getByRole("menuitem", { name: "Edit" }).click();
  await page.getByText("Require separate memberships for this automation").click();
  await page.getByText("Only by hand and on steps").click();
  await page.getByRole("option", { name: "On each request to a webhook URL" }).click();
  await expect(
    page.getByText("Saving authorizes these runs with your permissions and the agent's."),
  ).toBeVisible();
  await page.getByRole("button", { name: "Save automation" }).click();
  await expect(page.getByText("Runs on each request to its webhook URL")).toBeVisible();
  await expect(page.getByText("Authorized by sponsor")).toBeVisible();

  const { id } = await rpc<{ id: string }>(page, "collections.create", {
    title: "Invoices",
    fields: [{ id: "number", type: "text", label: "Number" }],
    primaryKeyFieldId: "number",
    memberUserIds: [agent!.id],
    isPublished: false,
  });
  await page.goto(`/settings/collections/${id}/edit`);
  await page.getByRole("combobox", { name: "New member" }).click();
  await page.getByRole("option", { name: "Sort invoices (automation)" }).click();
  await page.getByRole("button", { name: "Save collection" }).click();
  await expect(page).toHaveURL(`/settings/collections/${id}`);
  expect(await rpc(page, "collections.get", { collectionId: id })).toMatchObject({
    memberUserIds: [agent!.id, `automation:${automation.id}`],
  });

  const [saved] = await rpc<Array<{ scheduleAuthority: string; webhookToken: string }>>(
    page,
    "automations.list",
    null,
  );
  expect(saved?.scheduleAuthority).toBe(sponsor);
  const hook = `/api/hooks/${automation.id}/${saved!.webhookToken}?reference=batch-1`;
  expect((await page.request.post(hook)).status()).toBe(202);
  expect((await page.request.post(hook)).status()).toBe(200);

  const other = "manager@example.test";
  const manager = await signIn(other);
  await expect(manager.getByRole("heading", { name: "Awaiting approval" })).toBeVisible();
  await rpc(page, "users.approve", { userId: other, role: "admin" });
  await rpc(manager, "users.changeRole", { userId: sponsor, role: "member" });
  expect((await manager.request.post(hook)).status()).toBe(404);
  await manager.goto(`/settings/automations/runs?automationId=${automation.id}`);
  await expect(
    manager.getByText("Automatic runs are paused. Save the automation to authorize them."),
  ).toBeVisible();
  await expect(manager.getByText("Started by sponsor")).toBeVisible();
});
