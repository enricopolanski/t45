import { expect, test } from "../fixtures.ts";
import { rpc } from "../rpc.ts";

test("a run that can't work ends as failed, says why, and frees its queue", async ({ signIn }) => {
  const page = await signIn("automation-admin@example.test");
  await rpc(page, "organization.update", {
    name: "Automation runs",
    avatar: { kind: "initial", color: "slate" },
  });
  const { models } = await rpc<{ models: ReadonlyArray<{ slug: string }> }>(
    page,
    "agents.listModels",
    null,
  );
  // A fresh instance has no provider key, so none of its runs gets to work.
  const agent = await rpc<{ id: string }>(page, "agents.create", {
    name: "Report agent",
    model: models[0]!.slug,
    instructions: "",
    skills: [],
    capabilities: [],
    files: {},
    permissions: { network: "provider" },
    isConversational: false,
  });
  await rpc(page, "automations.create", {
    title: "Weekly report",
    prompt: "Write the weekly report.",
    agentId: agent.id,
    runQueue: { name: "reports", maxRuns: 1 },
  });

  const runs = page.getByRole("region", { name: "Runs" });
  // The second run would wait for ever if the first one kept the queue's only place.
  await page.goto("/settings/automations");
  await page.getByRole("button", { name: "Weekly report", exact: true }).click();
  for (const count of [1, 2]) {
    await page.getByRole("button", { name: "Actions for Weekly report" }).click();
    await page.getByRole("menuitem", { name: "Run now" }).click();
    await expect(runs.getByRole("img", { name: "Failed" })).toHaveCount(count);
  }

  await runs.getByRole("link", { name: "#1", exact: true }).click();
  await expect(
    page
      .getByRole("tabpanel", { name: "Reports" })
      .getByText("Failed: No key in the API keys collection works for Report agent's models"),
  ).toBeVisible();
});
