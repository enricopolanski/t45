import { expect, test } from "../fixtures.ts";
import { rpc } from "../rpc.ts";

test("publishes a chart program, steers one execution to its end and stops another", async ({
  signIn,
}) => {
  const page = await signIn("programs-admin@example.test");
  await rpc(page, "organization.update", {
    name: "Chart programs",
    avatar: { kind: "initial", color: "slate" },
  });
  await page.goto("/settings/automations/programs");
  await expect(page.getByRole("heading", { name: "New chart program", exact: true })).toBeVisible();
  // The example chart is valid as written; it needs a name.
  const publish = page.getByRole("button", { name: "Publish", exact: true });
  await expect(publish).toBeDisabled();
  await page.getByLabel("Name", { exact: true }).fill("Review");
  await publish.click();
  await expect(page.getByRole("heading", { name: "Review", exact: true })).toBeVisible();

  // Its input is text, so what is written is sent as text, digits included.
  await page.getByLabel("Input", { exact: true }).fill("2024");
  await page.getByRole("button", { name: "Start", exact: true }).click();
  await expect(page.getByText("Running", { exact: true })).toBeVisible();
  const history = page.getByRole("region", { name: "History" });
  await expect(history.getByText("submitted", { exact: true })).toBeVisible();
  await expect(history.getByText('"2024"', { exact: true })).toBeVisible();

  await page.getByLabel("Payload", { exact: true }).fill("approved");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect(page.getByText("Done", { exact: true })).toBeVisible();
  await expect(
    page.getByRole("region", { name: "Output" }).getByText('"approved"', { exact: true }),
  ).toBeVisible();

  await page.getByRole("button", { name: "Review", exact: true }).click();
  await page.getByLabel("Input", { exact: true }).fill("Draft B");
  await page.getByRole("button", { name: "Start", exact: true }).click();
  await expect(page.getByText("Running", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Stop", exact: true }).click();
  await expect(page.getByText("Stopped", { exact: true })).toBeVisible();

  // Both executions are on the program's page, newest first.
  await page.getByRole("button", { name: "Review", exact: true }).click();
  const executions = page.getByRole("region", { name: "Executions" }).getByRole("listitem");
  await expect(executions).toHaveCount(2);
  await expect(executions.first()).toContainText("Stopped");
  await expect(executions.last()).toContainText("Done");
});
