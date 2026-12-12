import { expect, test } from "../fixtures.ts";
import { rpc } from "../rpc.ts";

test("an admin creates a program and resumes its review across visits", async ({ signIn }) => {
  const page = await signIn("publisher@example.test");
  await rpc(page, "organization.update", {
    name: "Publishing",
    avatar: { kind: "initial", color: "slate" },
  });
  await page.goto("/settings/automations");
  await page.getByRole("link", { name: "Programs" }).click();
  await page.getByRole("textbox", { name: "Name", exact: true }).fill("Editorial review");
  const protocol = page.getByRole("textbox", { name: "Protocol" });
  const chart = page.getByRole("textbox", { name: "Chart definition" });
  await protocol.fill((await protocol.inputValue()).replace("submitted", "received"));
  await chart.fill((await chart.inputValue()).replace("submitted", "received"));
  await page.getByRole("button", { name: "Create program" }).click();
  await expect(page.getByRole("heading", { name: "Editorial review" })).toBeVisible();

  const start = async (input: string) => {
    await page.getByLabel("Input (JSON or text)").fill(input);
    await page.getByRole("button", { name: "Start", exact: true }).click();
    await expect(page.getByText("Running", { exact: true })).toBeVisible();
    await expect(page.getByText("received", { exact: true })).toBeVisible();
    await expect(page.getByText(input, { exact: true })).toBeVisible();
  };
  await start("Spring edition");
  const observer = await page.context().newPage();
  await observer.goto(page.url());
  await expect(observer.getByText("Spring edition", { exact: true })).toBeVisible();
  await page.reload();
  await expect(page.getByRole("combobox", { name: "Event name" })).toHaveText("decision");
  const reply = page.getByLabel("Event data (JSON or text)");
  await reply.fill("false");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect(page.getByText("This event does not match the program's protocol.")).toBeVisible();
  await reply.fill("Ready to publish");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect(page.getByText("Completed", { exact: true })).toBeVisible();
  await expect(page.getByText("Ready to publish", { exact: true })).toBeVisible();

  await expect(observer.getByText("Ready to publish", { exact: true })).toBeVisible();
  await observer.close();

  await page.getByRole("button", { name: "New run" }).click();
  await start("Winter edition");
  await page.getByRole("button", { name: "Stop", exact: true }).click();
  await expect(page.getByText("Stopped", { exact: true })).toBeVisible();
});
