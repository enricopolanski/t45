import { expect, test } from "../fixtures.ts";
import { rpc } from "../rpc.ts";

test("compares agents on the same cases and deletes the benchmark", async ({ signIn }) => {
  const page = await signIn("benchmark-admin@example.test");
  await rpc(page, "organization.update", {
    name: "Benchmark setup",
    avatar: { kind: "initial", color: "slate" },
  });
  const { models } = await rpc<{ models: ReadonlyArray<{ slug: string; name: string }> }>(
    page,
    "agents.listModels",
    null,
  );
  const model = models[0]!;
  const agent = await rpc<{ id: string }>(page, "agents.create", {
    name: "Extraction agent",
    model: model.slug,
    instructions: "",
    skills: [],
    capabilities: [],
    files: {},
    permissions: { network: "provider" },
    isConversational: false,
  });
  const automation = await rpc<{ id: string }>(page, "automations.create", {
    title: "Extract unit price",
    prompt: "Read the quote and report the unit price.",
    agentId: agent.id,
  });
  await rpc(page, "agents.create", {
    name: "Initial agent",
    model: model.slug,
    instructions: "Extract data from quotes.",
    skills: [],
    capabilities: [],
    files: {},
    permissions: { network: "provider" },
    isConversational: false,
  });
  await rpc(page, "automations.runNow", { id: automation.id });

  // A fresh instance has no provider key. Wait for the run's change feed to report it ended.
  await page.goto("/settings/automations/runs");
  await expect(
    page.getByRole("region", { name: "Runs" }).getByText("Extract unit price", { exact: true }),
  ).toBeVisible();
  await expect(page.getByRole("img", { name: "Failed" })).toBeVisible();
  await page.goto("/settings/automations/benchmarks");
  await expect(page.getByRole("button", { name: "Historical automation runs" })).toHaveCount(0);
  await page.getByRole("link", { name: "New benchmark" }).click();
  await expect(page.getByRole("heading", { name: "New benchmark", exact: true })).toBeVisible();
  await expect(page.getByLabel("Name", { exact: true })).toHaveCount(0);
  await expect(page.getByLabel("Description", { exact: true })).toHaveCount(0);
  const create = page.getByRole("button", { name: "Create benchmark" });
  await expect(create).toBeDisabled();
  await page.getByRole("combobox", { name: "Target agent" }).click();
  await page.getByRole("option", { name: "Initial agent", exact: true }).click();
  await expect(create).toBeEnabled();
  await create.click();
  await expect(page.getByRole("heading", { name: "Initial agent", exact: true })).toBeVisible();
  await page.getByRole("link", { name: "Edit benchmark", exact: true }).click();
  await expect(page.getByLabel("Name", { exact: true })).toHaveCount(0);
  await expect(page.getByLabel("Description", { exact: true })).toHaveCount(0);
  await page.getByRole("combobox", { name: "Target agent" }).click();
  await page.getByRole("option", { name: "Extraction agent", exact: true }).click();
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Extraction agent", exact: true })).toBeVisible();
  await expect(
    page
      .getByRole("navigation", { name: "Benchmarks" })
      .getByRole("heading", { name: "Benchmarks" }),
  ).toBeVisible();

  await expect(page.getByRole("link", { name: "Open automation" })).toHaveCount(0);

  await page.getByRole("link", { name: "Add case", exact: true }).click();
  await page.getByLabel("Name", { exact: true }).fill("Typed quote");
  await page.getByLabel("Case input").fill("Unit price: 42.50 EUR.");
  await page.getByLabel("Attachments").setInputFiles({
    name: "quote.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("Unit price: 42.50 EUR."),
  });
  await page.getByLabel("Result description").fill("The net price from the quote.");
  await page.getByLabel("Field key").fill("unitPrice");
  await page.getByRole("combobox", { name: "Value type" }).click();
  await page.getByRole("option", { name: "Number", exact: true }).click();
  await page.getByLabel("Expected value").fill("42.50");
  await page.getByRole("button", { name: "Save case" }).click();
  await page.getByText("Typed quote", { exact: true }).click();
  await expect(page.getByText("42.5", { exact: true })).toBeVisible();

  await page.getByRole("link", { name: "Add case", exact: true }).click();
  await page.getByLabel("Name", { exact: true }).fill("Recorded quote");
  await page.getByRole("combobox", { name: "Case source" }).click();
  await page.getByRole("option", { name: "Recorded run" }).click();
  await page.getByRole("combobox", { name: "Choose a run", exact: true }).click();
  await page.getByRole("option", { name: /Extract unit price/ }).click();
  await page.getByText("Recorded input", { exact: true }).click();
  await expect(page.getByText("Read the quote and report the unit price.")).toBeVisible();
  await page.getByLabel("Result description").fill("Check the currency in the recorded case.");
  await page.getByLabel("Field key").fill("currency");
  await page.getByLabel("Expected value").fill("EUR");
  await page.getByRole("button", { name: "Save case" }).click();
  await expect(page.getByText("Recorded quote", { exact: true })).toBeVisible();

  await page.reload();
  await expect(page.getByText("Typed quote", { exact: true })).toBeVisible();
  await expect(page.getByText("Recorded quote", { exact: true })).toBeVisible();
  await page.getByRole("link", { name: "Run benchmark" }).click();
  await expect(page.getByRole("combobox", { name: "Agents" })).toContainText("Extraction agent");
  await page.getByRole("combobox", { name: "Agents" }).click();
  await page.getByRole("option", { name: "Initial agent", exact: true }).click();
  await page.keyboard.press("Escape");
  await page.getByRole("combobox", { name: "Models and efforts" }).click();
  await page.getByRole("option", { name: model.name, exact: true }).click();
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Run benchmark", exact: true }).click();
  await expect(page.getByRole("img", { name: "Completed" })).toBeVisible();
  await expect(page.getByText("4 of 4 attempts recorded")).toBeVisible();

  await page.getByRole("button", { name: "Benchmarks", exact: true }).click();
  const deleteBenchmark = page.getByRole("button", { name: "Delete benchmark", exact: true });
  const confirmation = page.getByRole("alertdialog", {
    name: 'Delete benchmark "Extraction agent"?',
  });
  await deleteBenchmark.click();
  await confirmation.getByRole("button", { name: "Cancel" }).click();
  await expect(page.getByText("Typed quote", { exact: true })).toBeVisible();
  await deleteBenchmark.click();
  await confirmation.getByRole("button", { name: "Delete", exact: true }).click();
  await expect(page.getByText("No benchmarks yet.")).toBeVisible();
  await expect(page.getByRole("region", { name: "Benchmark comparisons" })).toHaveCount(0);
  await page.reload();
  await expect(page.getByText("No benchmarks yet.")).toBeVisible();
});
