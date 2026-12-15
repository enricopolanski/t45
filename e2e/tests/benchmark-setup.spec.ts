import * as NodeCrypto from "node:crypto";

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
  await rpc(page, "programs.start", {
    programId: automation.id,
    input: { text: null },
    commandId: NodeCrypto.randomUUID(),
  });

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
      .getByRole("heading", { name: "Other benchmarks" }),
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

  await page.getByRole("link", { name: "Edit case" }).click();
  await expect(page.getByRole("heading", { name: "Edit case" })).toBeVisible();
  await expect(page.getByLabel("Case input")).toHaveValue("Unit price: 42.50 EUR.");
  await expect(page.getByText("quote.txt", { exact: true })).toBeVisible();
  await expect(page.getByLabel("Expected value")).toHaveValue("42.5");
  await page.getByLabel("Name", { exact: true }).fill("Revised quote");
  await page.getByLabel("Case input").fill("Unit price: 38 EUR.");
  await page.getByLabel("Expected value").fill("38");
  await page.getByRole("button", { name: "Save case" }).click();
  await expect(page.getByText("Typed quote", { exact: true })).toHaveCount(0);
  await page.getByText("Revised quote", { exact: true }).click();
  await expect(page.getByText("38", { exact: true })).toBeVisible();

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
  await expect(page.getByText("Revised quote", { exact: true })).toBeVisible();
  await expect(page.getByText("Recorded quote", { exact: true })).toBeVisible();
  await page.getByRole("link", { name: "Run benchmark" }).click();
  await page.getByRole("combobox", { name: "Benchmark cases" }).click();
  await page.getByRole("option", { name: "Revised quote", exact: true }).click();
  await expect(page.getByRole("combobox", { name: "Agents" })).toContainText("Extraction agent");
  await page.getByRole("combobox", { name: "Agents" }).click();
  await page.getByRole("option", { name: "Initial agent", exact: true }).click();
  await page.keyboard.press("Escape");
  await page.getByRole("combobox", { name: "Models and efforts" }).click();
  await page.getByRole("option", { name: model.name, exact: true }).click();
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Run benchmark", exact: true }).click();
  await expect(page.getByText("Failed", { exact: true })).toBeVisible();
  await expect(page.getByText("2 of 2 attempts recorded")).toBeVisible();
  const comparison = page.getByRole("table", { name: "Benchmark comparison" });
  const failedCell = comparison.getByRole("button", {
    name: /Revised quote · Extraction agent.*Didn't finish/,
  });
  await expect(failedCell.getByText("Didn't finish", { exact: true })).toBeVisible();
  const fits = await failedCell.evaluate((button) => {
    const buttonBounds = button.getBoundingClientRect();
    const contentBounds = button.firstElementChild!.getBoundingClientRect();
    return buttonBounds.top <= contentBounds.top && buttonBounds.bottom >= contentBounds.bottom;
  });
  expect(fits).toBe(true);
  await failedCell.click();
  await expect(page.getByRole("heading", { name: "Candidate failed" })).toBeVisible();
  await expect(page.getByText("No API key is available for this model.")).toBeVisible();
  await expect(page.getByText(`Requested model: ${model.slug}`, { exact: false })).toBeVisible();
  await expect(page.getByText("No checks were recorded for this attempt.")).toBeVisible();
  await page.getByRole("button", { name: "Show chat", exact: true }).click();
  await expect(page.getByText("No transcript was recorded.")).toBeVisible();
  await page.keyboard.press("Escape");

  const originalRunId = new URL(page.url()).searchParams.get("runId");
  await page.getByRole("button", { name: "Retry", exact: true }).click();
  await expect(page).toHaveURL(
    (url) => url.searchParams.has("runId") && url.searchParams.get("runId") !== originalRunId,
  );
  await expect(page.getByText("2 of 2 attempts recorded")).toBeVisible();
  await expect(
    comparison.getByRole("columnheader", { name: new RegExp(`Extraction agent.*${model.slug}`) }),
  ).toBeVisible();
  await expect(
    comparison.getByRole("columnheader", { name: new RegExp(`Initial agent.*${model.slug}`) }),
  ).toBeVisible();
  await expect(comparison.getByRole("rowheader", { name: "Revised quote" })).toBeVisible();
  await failedCell.click();
  await expect(
    page.getByRole("heading", { name: `Revised quote · Extraction agent · ${model.slug}` }),
  ).toBeVisible();

  await page.getByRole("button", { name: "Benchmarks", exact: true }).click();
  await expect(
    page
      .getByRole("region", { name: "Benchmark comparisons" })
      .getByText("Failed", { exact: true }),
  ).toHaveCount(2);
  const deleteBenchmark = page.getByRole("button", { name: "Delete benchmark", exact: true });
  const confirmation = page.getByRole("alertdialog", {
    name: 'Delete benchmark "Extraction agent"?',
  });
  await deleteBenchmark.click();
  await confirmation.getByRole("button", { name: "Cancel" }).click();
  await expect(page.getByText("Revised quote", { exact: true })).toBeVisible();
  await deleteBenchmark.click();
  await confirmation.getByRole("button", { name: "Delete", exact: true }).click();
  await expect(page.getByText("No benchmarks yet.")).toBeVisible();
  await expect(page.getByRole("region", { name: "Benchmark comparisons" })).toHaveCount(0);
  await page.reload();
  await expect(page.getByText("No benchmarks yet.")).toBeVisible();
});

test("prefills editable expectations from the recorded run's workflow step", async ({ signIn }) => {
  const page = await signIn("benchmark-admin@example.test");
  await rpc(page, "organization.update", {
    name: "Benchmark setup",
    avatar: { kind: "initial", color: "slate" },
  });
  const { userId } = (await (await page.request.get("/api/auth/session")).json()) as {
    userId: string;
  };
  const { models } = await rpc<{ models: ReadonlyArray<{ slug: string }> }>(
    page,
    "agents.listModels",
    null,
  );
  const agent = await rpc<{ id: string }>(page, "agents.create", {
    name: "Extraction agent",
    model: models[0]!.slug,
    instructions: "",
    skills: [],
    capabilities: ["step-operations"],
    files: {},
    permissions: { network: "provider" },
    isConversational: false,
  });
  const automation = await rpc<{ id: string }>(page, "automations.create", {
    title: "Extract quote",
    prompt: "Read the quote and record the items.",
    agentId: agent.id,
  });
  const { id: collectionId } = await rpc<{ id: string }>(page, "collections.create", {
    title: "Supplier articles",
    fields: [
      { id: "article_key", label: "Key", type: "text" },
      { id: "article_name", label: "Article", type: "text" },
      { id: "article_image", label: "Photo", type: "file" },
    ],
    primaryKeyFieldId: "article_key",
    memberUserIds: [userId],
    isPublished: true,
  });
  const image = await page.request.post(
    "/api/attachments?type=image&name=nuts.png&mimeType=image%2Fpng",
    {
      headers: { "content-type": "image/png" },
      data: Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRuoAAAAASUVORK5CYII=",
        "base64",
      ),
    },
  );
  await expect(image).toBeOK();
  const { attachmentId } = (await image.json()) as { attachmentId: string };
  await rpc(page, "collections.saveRecord", {
    collectionId,
    values: { article_key: "sample_bolts", article_name: "Zinc bolts" },
  });
  await rpc(page, "collections.saveRecord", {
    collectionId,
    values: { article_key: "sample_nuts", article_name: "Zinc nuts", article_image: attachmentId },
  });
  const stepDefinitionId = "intake";
  const { workflowId } = await rpc<{ workflowId: string }>(page, "workflows.createWorkflow", {
    name: "Quote workflow",
    edits: [
      { type: "add_step", stepId: stepDefinitionId, parentStepId: null, index: 0, name: "Intake" },
      {
        type: "add_field",
        stepId: stepDefinitionId,
        index: 0,
        field: { id: "unit_price", type: "number", label: "Unit price" },
      },
      {
        type: "add_field",
        stepId: stepDefinitionId,
        index: 1,
        field: {
          id: "quote_items",
          type: "group",
          label: "Quote items",
          repeatable: true,
          fields: [
            { id: "product_name", type: "text", label: "Product" },
            {
              id: "specifications",
              type: "group",
              label: "Specifications",
              repeatable: true,
              fields: [{ id: "finish", type: "text", label: "Finish" }],
            },
          ],
        },
      },
      {
        type: "add_field",
        stepId: stepDefinitionId,
        index: 2,
        field: { id: "articles", label: "Articles", type: "records", collectionId },
      },
      { type: "attach_automation", stepId: stepDefinitionId, automationId: automation.id },
    ],
  });
  const { projectId } = await rpc<{ projectId: string }>(page, "workflows.createProject", {
    workflowId,
    name: "Quotes",
  });
  const { version } = await rpc<{ version: { id: string; revision: number } }>(
    page,
    "workflows.getWorkflow",
    { workflowId },
  );
  for (const member of [userId, agent.id])
    await rpc(page, "workflows.addStepMember", {
      projectId,
      stepId: stepDefinitionId,
      userId: member,
    });
  await rpc(page, "workflows.adoptWorkflowVersion", {
    projectId,
    versionId: version.id,
    revision: version.revision,
  });
  const { stepId } = await rpc<{ stepId: string }>(page, "workflows.startTicket", {
    projectId,
    title: "Supplier quote",
    commandId: NodeCrypto.randomUUID(),
  });
  await rpc(page, "workflows.setStepField", {
    stepId,
    commandId: NodeCrypto.randomUUID(),
    fieldKey: "unit_price",
    value: 42.5,
  });
  await rpc(page, "workflows.setStepField", {
    stepId,
    commandId: NodeCrypto.randomUUID(),
    fieldKey: "articles",
    value: ["sample_bolts", "sample_nuts"],
  });
  await rpc(page, "workflows.setStepField", {
    stepId,
    commandId: NodeCrypto.randomUUID(),
    fieldKey: "quote_items",
    value: ["first_item"],
  });
  await rpc(page, "workflows.setStepField", {
    stepId,
    commandId: NodeCrypto.randomUUID(),
    fieldKey: "quote_items.first_item.product_name",
    value: "Steel bolts",
  });
  await rpc(page, "workflows.setStepField", {
    stepId,
    commandId: NodeCrypto.randomUUID(),
    fieldKey: "quote_items.first_item.specifications",
    value: ["first_specification"],
  });
  await rpc(page, "workflows.setStepField", {
    stepId,
    commandId: NodeCrypto.randomUUID(),
    fieldKey: "quote_items.first_item.specifications.first_specification.finish",
    value: "Zinc",
  });
  await rpc(page, "workflows.runStepAutomation", {
    stepId,
    commandId: NodeCrypto.randomUUID(),
    automationId: automation.id,
  });
  await page.goto("/settings/automations/runs");
  await expect(page.getByRole("img", { name: "Failed" })).toBeVisible();

  const taskId = await rpc<string>(page, "benchmarks.create", { agentId: agent.id });
  await page.goto(`/settings/automations/benchmarks?taskId=${taskId}`);
  await page.getByRole("link", { name: "Add case", exact: true }).click();
  await page.getByRole("combobox", { name: "Case source" }).click();
  await page.getByRole("option", { name: "Recorded run" }).click();
  await page.getByRole("combobox", { name: "Choose a run", exact: true }).click();
  await page.getByRole("option", { name: /Supplier quote/ }).click();

  const recordedInput = page.getByText("Read the quote and record the items.");
  const showRecordedInput = page.getByText("Recorded input", { exact: true });
  await expect(showRecordedInput).toBeVisible();
  await expect(recordedInput).toBeHidden();
  await showRecordedInput.click();
  await expect(recordedInput).toBeVisible();
  await expect(page.getByRole("spinbutton", { name: "Unit price" })).toHaveValue("42.5");
  await expect(page.getByRole("textbox", { name: "Product" })).toHaveValue("Steel bolts");
  const finish = page.getByRole("textbox", { name: "Finish, entry 1" });
  await expect(finish).toHaveValue("Zinc");
  const articles = page.getByRole("table", { name: "Articles", exact: true });
  await expect(articles.getByText("Zinc bolts", { exact: true })).toBeVisible();
  await articles.getByRole("button", { name: "Edit record sample_bolts" }).click();
  const record = page.getByRole("dialog", { name: "Expected record", exact: true });
  const article = record.getByRole("textbox", { name: "Article", exact: true });
  await expect(article).toHaveValue("Zinc bolts");
  await article.fill("Galvanized bolts");
  await record.getByRole("button", { name: "Save expected record", exact: true }).click();
  await expect(articles.getByText("Galvanized bolts", { exact: true })).toBeVisible();
  await expect(articles.getByText("Zinc nuts", { exact: true })).toBeVisible();
  await articles.getByRole("button", { name: "Unlink record sample_bolts" }).click();
  await expect(articles.getByText("Galvanized bolts", { exact: true })).toHaveCount(0);
  await page.getByRole("button", { name: "Link record", exact: true }).click();
  await page
    .getByRole("table", { name: "Records to link" })
    .getByRole("row", { name: "Record sample_bolts", exact: true })
    .click();
  await expect(articles.getByText("Galvanized bolts", { exact: true })).toBeVisible();
  const liveStep = await rpc<{ step: { values: Record<string, unknown> } }>(
    page,
    "workflows.getStep",
    { stepId },
  );
  expect(liveStep.step.values.articles).toEqual(["sample_bolts", "sample_nuts"]);
  await page.getByRole("spinbutton", { name: "Unit price" }).fill("40");
  await page.getByLabel("Name", { exact: true }).fill("Recorded quote");
  await page.getByLabel("Result description").fill("Check the net unit price and quote items.");
  await finish.fill("Polished");
  await page.getByRole("button", { name: "Save case" }).click();
  await page.getByText("Recorded quote", { exact: true }).click();
  await expect(page.getByText("40", { exact: true })).toBeVisible();
  await expect(page.getByText(/Steel bolts/)).toBeVisible();
  await expect(page.getByText(/Polished/)).toBeVisible();
  await expect(page.getByText('["sample_nuts","sample_bolts"]', { exact: true })).toBeVisible();
  await expect(page.getByText("Photo · sample_nuts", { exact: true })).toBeVisible();
  await expect(page.getByText('"At least one image"', { exact: true })).toBeVisible();
  await expect(page.getByText("Photo · sample_bolts", { exact: true })).toHaveCount(0);
  await expect(page.getByText(/Galvanized bolts/)).toBeVisible();

  await rpc(page, "workflows.setStepField", {
    stepId,
    commandId: NodeCrypto.randomUUID(),
    fieldKey: "unit_price",
    value: 55,
  });
  await page.getByRole("link", { name: "Edit case" }).click();
  await expect(page.getByRole("spinbutton", { name: "Unit price" })).toHaveValue("40");
  await expect(page.getByRole("textbox", { name: "Finish, entry 1" })).toHaveValue("Polished");
  await expect(
    page.getByRole("table", { name: "Articles", exact: true }).getByText("Zinc nuts"),
  ).toBeVisible();
  await articles.getByRole("button", { name: "Edit record sample_bolts" }).click();
  await expect(article).toHaveValue("Galvanized bolts");
  await article.fill("Hot-dip galvanized bolts");
  await record.getByRole("button", { name: "Save expected record", exact: true }).click();
  await page.getByRole("spinbutton", { name: "Unit price" }).fill("41");
  await page.getByLabel("Result description").fill("Check the discounted unit price.");
  await page.getByRole("button", { name: "Save case" }).click();
  await page.getByText("Recorded quote", { exact: true }).click();
  await expect(page.getByText("Recorded quote", { exact: true })).toHaveCount(1);
  await expect(page.getByText("Check the discounted unit price.", { exact: true })).toBeVisible();
  await expect(page.getByText("41", { exact: true })).toBeVisible();
  await expect(page.getByText(/Polished/)).toBeVisible();
  await expect(page.getByText(/Hot-dip galvanized bolts/)).toBeVisible();
  await expect(page.getByText("Photo · sample_nuts", { exact: true })).toBeVisible();
  const changedStep = await rpc<{ step: { values: Record<string, unknown> } }>(
    page,
    "workflows.getStep",
    { stepId },
  );
  expect(changedStep.step.values.unit_price).toBe(55);
  const liveRecord = await rpc<{ values: Record<string, unknown> }>(page, "collections.getRecord", {
    collectionId,
    key: "sample_bolts",
  });
  expect(liveRecord.values.article_name).toBe("Zinc bolts");

  const { historicalRuns } = await rpc<{
    historicalRuns: ReadonlyArray<{ chatId: string; agentId: string }>;
  }>(page, "benchmarks.inventory", null);
  const chatId = historicalRuns.find(({ agentId }) => agentId === agent.id)!.chatId;
  await rpc(page, "workflows.markStepDone", { stepId, commandId: NodeCrypto.randomUUID() });
  await rpc(page, "collections.saveRecord", {
    collectionId,
    values: { article_key: "sample_bolts", article_name: "Changed after intake" },
  });
  await rpc(page, "collections.saveRecord", {
    collectionId,
    values: { article_key: "sample_nuts", article_name: "Zinc nuts", article_image: null },
  });
  const completion = await rpc<{
    stepValues: Record<string, unknown>;
    collections: ReadonlyArray<{
      records: ReadonlyArray<{ key: string; values: Record<string, unknown> }>;
    }>;
  }>(page, "benchmarks.caseSource", { taskId, chatId });
  expect(
    completion.collections
      .flatMap(({ records }) => records)
      .find(({ key }) => key === "sample_bolts")?.values.article_name,
  ).toBe("Zinc bolts");
  const completionCaseId = await rpc<string>(page, "benchmarks.addCase", {
    taskId,
    title: "Quote at step completion",
    resultDescription: "Compare against the completed intake.",
    source: { _tag: "history", chatId },
    outputs: [{ source: "step", fieldId: "articles", expected: completion.stepValues.articles }],
  });
  const inventory = await rpc<{
    tasks: ReadonlyArray<{
      id: string;
      cases: ReadonlyArray<{
        id: string;
        checks: ReadonlyArray<{ label: string; expected: unknown }>;
      }>;
    }>;
  }>(page, "benchmarks.inventory", null);
  const completionCase = inventory.tasks
    .find(({ id }) => id === taskId)
    ?.cases.find(({ id }) => id === completionCaseId);
  expect(
    completionCase?.checks.find(({ label }) => label === "Supplier articles · sample_bolts")
      ?.expected,
  ).toEqual({ article_name: "Zinc bolts" });
  expect(
    completionCase?.checks.find(({ label }) => label === "Photo · sample_nuts")?.expected,
  ).toBe("At least one image");
});
