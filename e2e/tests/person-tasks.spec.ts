import { expect, test } from "../fixtures.ts";
import { rpc } from "../rpc.ts";

test("a task program waits among its assignee's tasks until they complete it", async ({
  signIn,
}) => {
  const admin = await signIn("tasks-admin@example.test");
  await rpc(admin, "organization.update", {
    name: "Person tasks",
    avatar: { kind: "initial", color: "slate" },
  });
  const member = await signIn("tasks-member@example.test");
  await rpc(admin, "users.approve", { userId: "tasks-member@example.test", role: "member" });

  await admin.goto("/settings/automations/programs");
  await admin.getByRole("button", { name: "New task program", exact: true }).click();
  await expect(admin.getByRole("heading", { name: "New task program", exact: true })).toBeVisible();
  // The example protocol takes and returns text; the task needs a name and an assignee.
  const publish = admin.getByRole("button", { name: "Publish", exact: true });
  await admin.getByLabel("Name", { exact: true }).fill("Review");
  await expect(publish).toBeDisabled();
  await admin.getByRole("combobox", { name: "Assignee" }).click();
  await admin.getByRole("option", { name: "tasks-member", exact: true }).click();
  await admin
    .getByLabel("Instructions for the assignee", { exact: true })
    .fill("Approve or reject the draft.");
  await publish.click();
  await expect(admin.getByRole("heading", { name: "Review", exact: true })).toBeVisible();

  // The member's open tasks show it as soon as it starts.
  await member.goto("/tasks");
  await expect(member.getByText("No tasks wait for you.", { exact: true })).toBeVisible();
  await admin.getByLabel("Input", { exact: true }).fill("Draft A");
  await admin.getByRole("button", { name: "Start", exact: true }).click();
  await expect(admin.getByText("Running", { exact: true })).toBeVisible();
  const task = member.getByRole("region", { name: "Review" });
  await expect(task.getByText("Approve or reject the draft.", { exact: true })).toBeVisible();
  await expect(task.getByText('"Draft A"', { exact: true })).toBeVisible();

  await task.getByLabel("Output", { exact: true }).fill("approved");
  await task.getByRole("button", { name: "Complete", exact: true }).click();
  await expect(member.getByText("No tasks wait for you.", { exact: true })).toBeVisible();

  // The execution ends with what the member wrote.
  await expect(admin.getByText("Done", { exact: true })).toBeVisible();
  await expect(
    admin.getByRole("region", { name: "Output" }).getByText('"approved"', { exact: true }),
  ).toBeVisible();
});
