import { expect, test } from "../fixtures.ts";
import { withMcp } from "../mcp.ts";
import { rpc } from "../rpc.ts";

test("a statechart automation's code passes only once it implements what is drawn", async ({
  signIn,
}) => {
  const page = await signIn("automation-admin@example.test");
  await rpc(page, "organization.update", {
    name: "Statechart automations",
    avatar: { kind: "initial", color: "slate" },
  });
  await page.goto("/settings/automations");
  await page.getByRole("button", { name: "New automation" }).click();
  await page.getByRole("button", { name: "Statechart automation" }).click();
  await page.getByRole("textbox", { name: "Name" }).fill("Pay an invoice");
  await page.getByRole("button", { name: "Create automation" }).click();

  // The small example has one step leading to the other. Now a question decides between two, and
  // one of them has work to do.
  const stepNames = page.getByRole("textbox", { name: "Name of the step" });
  await page.getByRole("button", { name: "Ask something first" }).click();
  await page.getByRole("combobox", { name: "Leads to" }).last().selectOption("+ a new step");
  await stepNames.nth(1).fill("Rejected");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByText("All changes saved.")).toBeVisible();
  await page.getByRole("button", { name: "+ something done automatically" }).last().click();
  await page.getByRole("textbox", { name: "What runs here" }).fill("send the money");
  await page.getByRole("textbox", { name: "What runs here" }).press("Enter");

  await page.getByRole("tab", { name: "Code" }).click();
  await page.getByRole("button", { name: "Create starter files" }).click();
  await page.getByRole("button", { name: "Save and check code" }).click();
  const status = page.getByRole("status");
  const errors = page.getByRole("region", { name: "Errors" }).getByRole("button");
  await expect(status.getByText("2 errors")).toBeVisible();
  await expect(errors.filter({ hasText: "implementation.ts" })).toContainText(
    "Type 'undefined' is not assignable to type",
  );
  await expect(errors.filter({ hasText: "programs/SendTheMoney.ts" })).toHaveCount(1);

  const entry = page.getByRole("textbox", { name: "implementation.ts" });
  // The code in colour lies behind the field, so it must be the same text in the same place.
  const colored = entry.locator("xpath=preceding-sibling::pre").locator("span").first();
  await expect(colored).toBeVisible();
  const starter = await entry.inputValue();
  await entry.fill(starter.replace("= undefined;", "= new Rejected();"));
  await page.getByLabel("Upload files").setInputFiles({
    name: "SendTheMoney.ts",
    mimeType: "text/plain",
    buffer: Buffer.from(`import { SendTheMoney } from "../chart.ts";

export const program = SendTheMoney.implement({
  capabilities: [],
  run: ({ emit }) => emit.IT_HAS_AN_ANSWER(),
});
`),
  });
  await page.getByRole("button", { name: "Save and check code" }).click();
  await expect(status.getByText("Typechecks and compiles")).toBeVisible();

  await page.reload();
  await expect(status.getByText("Typechecks and compiles")).toBeVisible();
  await expect(entry).toHaveValue(/= new Rejected\(\);/u);
  await page.getByRole("button", { name: "programs/SendTheMoney.ts", exact: true }).click();
  await expect(page.getByRole("textbox", { name: "programs/SendTheMoney.ts" })).toHaveValue(
    /emit\.IT_HAS_AN_ANSWER\(\)/u,
  );
  await page.getByRole("tab", { name: "Drawing" }).click();
  await expect(stepNames.nth(1)).toHaveValue("Rejected");

  await page.getByRole("button", { name: "+ something happens" }).nth(1).click();
  await page.getByRole("textbox", { name: "What happens" }).nth(1).fill("appeal");
  await page.getByRole("textbox", { name: "What happens" }).nth(1).press("Enter");
  await page.getByRole("tab", { name: "Code" }).click();
  await page.getByRole("button", { name: "Save and check code" }).click();
  await expect(errors.filter({ hasText: "implementation.ts" })).toContainText(
    "Missing here: 'APPEAL'.",
  );
  await page.getByRole("button", { name: "Starter for implementation.ts" }).click();
  await expect(page.getByRole("textbox", { name: "Starter for implementation.ts" })).toHaveValue(
    /APPEAL: /u,
  );
});

test("a statechart's assistant sits beside the drawing, which follows what others save", async ({
  signIn,
}) => {
  const page = await signIn("assistant-admin@example.test");
  await rpc(page, "organization.update", {
    name: "Statechart assistant",
    avatar: { kind: "initial", color: "slate" },
  });
  const { id } = await rpc<{ id: string }>(page, "chartAutomations.create", { title: "Invoices" });
  await page.goto(`/settings/automations/statecharts/${id}`);
  const navigation = page.getByRole("navigation", { name: "Settings" });
  await expect(navigation).toBeVisible();
  await page.getByRole("button", { name: "Chat", exact: true }).click();
  const chat = page.getByRole("complementary", { name: "Chat" });
  await expect(chat.getByText("Statechart assistant")).toBeVisible();
  await expect(navigation).toBeHidden();

  // The assistant saves the way any other session does.
  const stepNames = page.getByRole("textbox", { name: "Name of the step" });
  await expect(stepNames.first()).toHaveValue("First step");
  const { revision, title, blueprint, files } = await rpc<{
    revision: number;
    title: string;
    blueprint: { states: ReadonlyArray<{ name: string }> };
    files: object;
  }>(page, "chartAutomations.get", { id });
  const [first, ...others] = blueprint.states;
  await rpc(page, "chartAutomations.save", {
    id,
    revision,
    title,
    files,
    blueprint: { ...blueprint, states: [{ ...first, name: "Checking" }, ...others] },
  });
  await expect(stepNames.first()).toHaveValue("Checking");
  await page.getByRole("button", { name: "Undo" }).click();
  await expect(stepNames.first()).toHaveValue("First step");
  await expect(page.getByText("All changes saved.")).toBeVisible();

  // Without an API key no agent starts, but the message is kept on this statechart.
  await stepNames.first().fill("Waiting");
  await chat.getByRole("textbox").fill("Add a step for the approval");
  await chat.getByRole("textbox").press("Enter");
  // The field empties once the server has the message.
  await expect(chat.getByRole("textbox")).toHaveText("");
  await expect(chat.getByText("Add a step for the approval")).toBeVisible();
  await page.reload();
  await expect(stepNames.first()).toHaveValue("Waiting");
  await expect(chat.getByText("Add a step for the approval")).toBeVisible();
});

test("data is described in a dialog and goes only where a line passes it", async ({ signIn }) => {
  const page = await signIn("data-admin@example.test");
  await rpc(page, "organization.update", {
    name: "Statechart data",
    avatar: { kind: "initial", color: "slate" },
  });
  const { id } = await rpc<{ id: string }>(page, "chartAutomations.create", { title: "Offers" });
  await page.goto(`/settings/automations/statecharts/${id}`);

  const brought = page.getByRole("group", { name: "comes with", exact: true });
  const dialog = page.getByRole("dialog", { name: "Add data" });
  const name = dialog.getByRole("textbox", { name: "Name", exact: true });
  const addData = brought.getByRole("button", { name: "+ data", exact: true });
  await addData.click();
  await name.fill("Price");
  await dialog.getByRole("radio", { name: "number" }).check();
  await dialog.getByRole("button", { name: "Add", exact: true }).click();

  // Something new to describe, with a collection for it.
  const describe = async (kind: string, fields: readonly string[]) => {
    await addData.click();
    await dialog.getByRole("tab", { name: "New" }).click();
    await dialog.getByRole("textbox", { name: "What is it?" }).fill(kind);
    for (const field of fields) {
      await dialog.getByRole("button", { name: "+ data", exact: true }).click();
      await dialog.getByRole("textbox", { name: "Name of the data" }).last().fill(field);
      await dialog.getByRole("textbox", { name: "Name of the data" }).last().press("Enter");
    }
  };
  await describe("Supplier", ["Company", "City"]);
  await dialog.getByRole("checkbox", { name: "Also create a collection for it" }).check();
  await expect(dialog.getByRole("textbox", { name: "Name of the collection" })).toHaveValue(
    "Suppliers",
  );
  await dialog.getByRole("button", { name: "Create and add" }).click();
  await expect(
    brought.getByRole("button", { name: "Change supplier: record of Suppliers or a new one" }),
  ).toBeVisible();
  await describe("Article", ["Label"]);
  await name.fill("Articles");
  await dialog.getByRole("radio", { name: "a list" }).check();
  await dialog.getByRole("button", { name: "Create and add" }).click();
  await expect(
    brought.getByRole("button", { name: "Change articles: list of Article" }),
  ).toBeVisible();

  // What there is by now can be looked into, and chosen again.
  const suppliers = (
    await rpc<{ id: string; title: string; fields: { id: string }[] }[]>(
      page,
      "collections.list",
      null,
    )
  ).find(({ title }) => title === "Suppliers")!;
  const [company, city] = suppliers.fields.map(({ id }) => id) as [string, string];
  await rpc(page, "collections.saveRecords", {
    collectionId: suppliers.id,
    records: [{ [company]: "Acme" }, { [company]: "Bolt & Co", [city]: "Graz" }],
  });
  await addData.click();
  await dialog.getByRole("tab", { name: "Existing" }).click();
  await dialog.getByRole("radio", { name: "Article", exact: true }).check();
  const article = dialog.getByRole("region", { name: "Inside Article" });
  await expect(article.getByText("A new one each time")).toBeVisible();
  await expect(article.getByRole("definition")).toHaveText(["text"]);
  await dialog.getByRole("radio", { name: "Suppliers", exact: true }).check();
  const inside = dialog.getByRole("region", { name: "Inside Suppliers" });
  await expect(inside.getByText("One of 2 records, or a new one")).toBeVisible();
  await expect(inside.getByRole("definition")).toHaveText(["Bolt & Co", "Graz"]);
  await inside.getByRole("button", { name: "Fields" }).click();
  await expect(inside.getByRole("definition")).toHaveText(["text, tells records apart", "text"]);
  await inside.getByRole("button", { name: "Example", exact: true }).click();
  await inside.getByRole("button", { name: "Another example" }).click();
  await expect(inside.getByRole("definition")).toHaveText(["Acme", "–"]);
  await expect(inside.getByRole("link", { name: "See all" })).toHaveAttribute(
    "href",
    `/settings/collections/${suppliers.id}`,
  );
  await name.fill("Price");
  await expect(dialog.getByText("This name is already used here.")).toBeVisible();
  await name.fill("Sender");
  await dialog.getByRole("button", { name: "Add", exact: true }).click();

  // A name alone is enough to go on with.
  await describe("Discount", []);
  await dialog.getByRole("button", { name: "Create and add" }).click();
  await brought.getByRole("button", { name: "Remove discount" }).click();

  // Nothing is passed on unless someone says so.
  const passed = page.getByRole("group", { name: "passes on" });
  await expect(passed.getByRole("checkbox", { checked: true })).toHaveCount(0);
  const has = (words: string) => page.getByRole("paragraph").filter({ hasText: words });
  await expect(has("has ")).toHaveCount(0);
  await passed.getByRole("checkbox", { name: "price" }).check();
  await passed.getByRole("checkbox", { name: "supplier" }).check();
  await expect(has("has price, supplier")).toBeVisible();

  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByText("All changes saved.")).toBeVisible();
  await page.reload();
  await expect(has("has price, supplier")).toBeVisible();
  await expect(passed.getByRole("checkbox", { name: "articles" })).not.toBeChecked();

  // A new name and another kind follow to where the data is passed.
  await brought.getByRole("button", { name: "Change price" }).click();
  const change = page.getByRole("dialog", { name: "Change data" });
  await expect(change.getByRole("radio", { name: "number" })).toBeChecked();
  await change.getByRole("textbox", { name: "Name", exact: true }).fill("Total");
  await change.getByRole("button", { name: "Change", exact: true }).click();
  await expect(has("has total, supplier")).toBeVisible();

  await page.getByRole("button", { name: "Show Try it" }).click();
  await page.getByRole("button", { name: "Start", exact: true }).click();
  await page.getByRole("spinbutton", { name: "total" }).fill("1200");
  await page.getByRole("textbox", { name: "supplier" }).fill("Acme");
  await page.getByRole("button", { name: "something happens", exact: true }).click();
  const known = page.getByRole("region", { name: "What it knows" });
  await expect(known.getByText("total: 1200")).toBeVisible();
  await expect(known.getByText("supplier: Acme")).toBeVisible();
  await expect(known.getByText("articles")).toHaveCount(0);
});

test("a statechart is drawn backwards from what has to be there at the end", async ({ signIn }) => {
  const page = await signIn("backwards-admin@example.test");
  await rpc(page, "organization.update", {
    name: "Statechart backwards",
    avatar: { kind: "initial", color: "slate" },
  });
  const { id } = await rpc<{ id: string }>(page, "chartAutomations.create", { title: "Offers" });
  await page.goto(`/settings/automations/statecharts/${id}`);

  const needs = page.getByRole("group", { name: "needs", exact: true });
  const dialog = page.getByRole("dialog", { name: "Add data" });
  const need = async (button: string, name: string, kind: string) => {
    await needs.getByRole("button", { name: button }).click();
    await dialog.getByRole("textbox", { name: "Name", exact: true }).fill(name);
    await dialog.getByRole("radio", { name: kind }).check();
    await dialog.getByRole("button", { name: "Add", exact: true }).click();
  };
  await need("+ what has to be there", "Price", "number");
  await need("+ data", "Offer", "file");
  await expect(needs.getByRole("button", { name: "Change price: number, missing" })).toBeVisible();
  const drawing = page.getByTestId("rf__wrapper");
  await expect(drawing.getByText("still needs price, offer")).toBeVisible();

  // One step back: something reads the offer, so it needs that, and gives back the price.
  await page.getByRole("button", { name: "+ a step before" }).last().click();
  await page.getByRole("textbox", { name: "Name of the step" }).nth(1).fill("Reading");
  await page.getByRole("textbox", { name: "Name of the step" }).nth(1).press("Enter");
  const missing = page.getByRole("group", { name: "Missing for Finished" });
  await expect(missing.getByText("Finished still needs price, offer")).toBeVisible();
  await missing.getByRole("button", { name: "+ needed in Reading too" }).click();
  await expect(missing).toBeHidden();
  await needs.first().getByRole("button", { name: "Remove price" }).click();
  await missing.getByRole("button", { name: "+ comes with this" }).click();
  await expect(missing).toBeHidden();
  await page
    .getByRole("group", { name: "Missing for Reading" })
    .getByRole("button", { name: "+ comes with this" })
    .click();
  await expect(page.getByText(/still needs|missing/)).toHaveCount(0);

  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByText("All changes saved.")).toBeVisible();
  await page.reload();
  await expect(needs.last().getByRole("button", { name: "Change offer: file" })).toBeVisible();
  await expect(page.getByText(/still needs|missing/)).toHaveCount(0);
});

test("the assistant names data first and describes it later", async ({ signIn }, testInfo) => {
  const page = await signIn("describing-admin@example.test");
  await rpc(page, "organization.update", {
    name: "Statechart describing",
    avatar: { kind: "initial", color: "slate" },
  });
  const { id: collectionId } = await rpc<{ id: string }>(page, "collections.create", {
    title: "Supplier articles",
    fields: [
      { id: "article_key", label: "Item code", description: "As in the offer.", type: "text" },
      { id: "field-1", label: "Supplier quote", type: "number", unit: "€" },
      {
        id: "field-2",
        label: "Sales units",
        type: "group",
        repeatable: true,
        fields: [{ id: "field-3", label: "Größe", type: "text" }],
      },
    ],
    primaryKeyFieldId: "article_key",
    memberUserIds: [],
  });
  await page.goto("/collections/access-tokens");
  await page.getByRole("button", { name: "Create access token" }).click();
  const token = await page.locator("code").innerText();
  const { id } = await rpc<{ id: string }>(page, "chartAutomations.create", { title: "Offers" });
  await page.goto(`/settings/automations/statecharts/${id}`);
  const needs = page.getByRole("group", { name: "needs", exact: true });
  const drawing = page.getByTestId("rf__wrapper");

  // The same tools as in the assistant's sandbox, for an admin instead of its chat.
  const env = {
    T45_SERVER_URL: new URL(page.url()).origin,
    T45_TOOL_TOKEN: token,
    T45_TOOL_INSTANCE: testInfo.attachments
      .find(({ name }) => name === "x-instance-id")!
      .body!.toString(),
    T45_CHART_AUTOMATION_ID: id,
  };
  await withMcp("../packages/capabilities/dist/runtime/statechart-tools.mjs", env, async (call) => {
    const read = async <T>(tool: string, args?: object) => {
      const { content, isError } = await call(tool, args);
      expect(isError, content[0].text).toBeFalsy();
      return JSON.parse(content[0].text) as T;
    };
    type Drawn = {
      missing: string[];
      drawing: { states: { id: string; name: string }[] };
    };
    const { drawing: before } = await read<Drawn>("get_drawing");
    const finished = before.states.find(({ name }) => name === "Finished")!;

    await read("define_data_type", { name: "Article", fields: [] });
    const type = { type: "list", of: { type: "group", dataType: "Article", fields: [] } };
    const named = await read<Drawn>("edit_drawing", {
      states: [{ ...finished, needs: [{ name: "articles", type }] }],
    });
    expect(named.missing).toContain("Nobody has said yet what Article is made of.");
    await expect(
      needs.getByRole("button", {
        name: "Change articles: list of Article, missing, not described yet",
      }),
    ).toBeVisible();
    await expect(drawing.getByText("still needs articles (not")).toBeVisible();

    const similar = await read<{ fields: object[]; descriptions: object }>("get_collection", {
      id: collectionId,
    });
    const size = { name: "groesse", label: "Größe", type: "string" };
    expect(similar).toMatchObject({
      fields: [
        { name: "itemCode", type: "string" },
        { name: "supplierQuote", type: "number" },
        { name: "salesUnits", type: { type: "list", of: { type: "group", fields: [size] } } },
      ],
      descriptions: { "Item code": "As in the offer." },
    });
    const describe = (fields: readonly object[], more = {}) =>
      call("define_data_type", { name: "Article", fields, ...more });
    expect((await describe(similar.fields.slice(0, 2))).isError).toBeFalsy();
    const described = needs.getByRole("button", {
      name: "Change articles: list of Article, missing",
      exact: true,
    });
    await described.click();
    const change = page.getByRole("dialog", { name: "Change data" });
    await expect(change.getByRole("term")).toHaveText(["item code", "supplier quote"]);
    await change.getByRole("button", { name: "Cancel" }).click();
    await expect(page.getByText("All changes saved.")).toBeVisible();
    expect((await read<Drawn>("get_drawing")).missing).toHaveLength(1);

    // What records would lose has to be agreed to.
    const { id: articles } = await rpc<{ id: string }>(page, "collections.create", {
      title: "Articles",
      dataType: "Article",
      fields: [],
      primaryKeyFieldId: "data-itemCode",
      memberUserIds: [],
    });
    await rpc(page, "collections.saveRecord", {
      collectionId: articles,
      values: { "data-itemCode": "A-1", "data-supplierQuote": 2 },
    });
    const refused = await describe(similar.fields.slice(0, 1));
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toContain("Supplier quote in 1 of Articles");
    expect((await describe(similar.fields.slice(0, 1), { acceptsLoss: true })).isError).toBeFalsy();
    await described.click();
    await expect(change.getByRole("term")).toHaveText(["item code"]);
  });
});

test("a data type is defined once, and drawings that use it follow its changes", async ({
  signIn,
}) => {
  const page = await signIn("types-admin@example.test");
  await rpc(page, "organization.update", {
    name: "Data types",
    avatar: { kind: "initial", color: "slate" },
  });
  const addType = async (name: string) => {
    await page.getByRole("button", { name: "New data type" }).click();
    await page.getByRole("textbox", { name: "Name" }).fill(name);
    await page.getByRole("button", { name: "Create data type" }).click();
  };
  const addData = async (type: string, name: string) => {
    const card = page.getByRole("form", { name: type });
    await card.getByRole("button", { name: "+ data", exact: true }).click();
    await card.getByRole("textbox", { name: "Name of the data" }).last().fill(name);
    await card.getByRole("textbox", { name: "Name of the data" }).last().press("Enter");
    return card;
  };
  const save = async (type: string) => {
    const card = page.getByRole("form", { name: type });
    const button = card.getByRole("button", { name: "Save" });
    await button.click();
    await expect(button).toBeDisabled();
    // Both are off while it saves, and only this one is on again afterwards.
    await expect(card.getByRole("button", { name: "Delete" })).toBeEnabled();
  };
  await page.goto("/settings/data-types");
  await addType("Address");
  await addData("Address", "city");
  await save("Address");
  await addType("Supplier");
  await addData("Supplier", "Fälligkeit");
  const supplier = await addData("Supplier", "seat");
  await supplier.getByRole("combobox", { name: "What seat is" }).selectOption("Address");
  await save("Supplier");
  await page.reload();
  await expect(supplier.getByRole("combobox", { name: "What seat is" })).toHaveValue("Address");
  await expect(supplier.getByRole("textbox", { name: "Name of the data" }).first()).toHaveValue(
    "Fälligkeit",
  );

  const { id } = await rpc<{ id: string }>(page, "chartAutomations.create", { title: "Invoices" });
  await page.goto(`/settings/automations/statecharts/${id}`);
  const brought = page.getByRole("group", { name: "comes with", exact: true });
  const describe = (inside: string) => brought.getByRole("button", { name: inside });
  await brought.getByRole("button", { name: "+ data", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Add data" });
  await dialog.getByRole("radio", { name: "a list" }).check();
  await dialog.getByRole("tab", { name: "Existing" }).click();
  await dialog.getByRole("radio", { name: "Supplier" }).check();
  await dialog.getByRole("button", { name: "Add", exact: true }).click();
  await expect(describe("Change supplier: list of Supplier")).toBeVisible();
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByText("All changes saved.")).toBeVisible();

  await page.goto("/settings/data-types");
  await addData("Supplier", "phone");
  await save("Supplier");
  await page.goto(`/settings/automations/statecharts/${id}`);
  // The drawing has the change, still to be saved.
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByText("All changes saved.")).toBeVisible();
  const { blueprint } = await rpc<{ blueprint: object }>(page, "chartAutomations.get", { id });
  expect(JSON.stringify(blueprint)).toContain('"phone"');
  await page.reload();
  await describe("Change supplier").click();
  await expect(page.getByRole("term")).toHaveText(["Fälligkeit", "seat", "city", "phone"]);
  await page.getByRole("button", { name: "Cancel" }).click();
  await expect(page.getByText("All changes saved.")).toBeVisible();
});

test("a collection keeps records of a data type and follows its changes", async ({ signIn }) => {
  const page = await signIn("suppliers-admin@example.test");
  await rpc(page, "organization.update", {
    name: "Suppliers",
    avatar: { kind: "initial", color: "slate" },
  });
  await page.goto("/settings/data-types");
  const card = page.getByRole("form", { name: "Supplier" });
  const names = card.getByRole("textbox", { name: "Name of the data" });
  const save = card.getByRole("button", { name: "Save" });
  const create = async (name: string) => {
    await page.getByRole("button", { name: "New data type" }).click();
    await page.getByRole("textbox", { name: "Name" }).fill(name);
  };
  const addData = async (name: string, type?: string) => {
    await card.getByRole("button", { name: "+ data", exact: true }).click();
    await names.last().fill(name);
    await names.last().press("Enter");
    if (type !== undefined)
      await card.getByRole("combobox", { name: `What ${name} is` }).selectOption(type);
  };
  await create("Supplier");
  await page.getByRole("button", { name: "Create data type" }).click();
  await addData("company");
  await addData("contract", "file");
  await addData("since", "date");
  await addData("website", "web address");
  await addData("standing", "choice");
  await expect(save).toBeDisabled();
  const options = card.getByRole("textbox", { name: "What to choose from for standing" });
  await options.fill("new, trusted");
  await options.press("Enter");

  // A name is there once, whatever its upper and lower case.
  await addData("Company");
  await expect(card.getByText("This name is already used here.").first()).toBeVisible();
  await expect(save).toBeDisabled();
  await card.getByRole("button", { name: "Remove Company" }).last().click();
  await save.click();
  await expect(save).toBeDisabled();
  await create("supplier");
  await expect(page.getByText("There is already a data type with this name.")).toBeVisible();
  await page.getByRole("button", { name: "Cancel" }).click();

  await card.getByRole("link", { name: "New collection" }).click();
  await expect(page.getByRole("combobox", { name: "Data type" })).toHaveText("Supplier");
  await page.getByRole("textbox", { name: "Title" }).fill("Suppliers");
  await page.getByRole("button", { name: "Create collection" }).click();
  await expect(page.getByRole("button", { name: "New record" })).toBeVisible();
  const collectionId = page.url().split("/").at(-1)!;
  await rpc(page, "collections.saveRecord", {
    collectionId,
    values: {
      "data-company": "Acme",
      "data-since": "2026-01-31",
      "data-website": "https://acme.example",
      "data-standing": "trusted",
    },
  });
  await page.reload();
  await expect(page.getByRole("columnheader", { name: "Standing" })).toBeVisible();
  await expect(page.getByText("Acme", { exact: true })).toBeVisible();

  // Another name for what records hold keeps it, and what is new comes along.
  await page.goto("/settings/data-types");
  await names.first().fill("Firma");
  await names.first().press("Enter");
  await addData("phone");
  await save.click();
  await expect(save).toBeDisabled();
  await card.getByRole("link", { name: "Suppliers" }).click();
  await expect(page.getByRole("columnheader", { name: "Firma" })).toBeVisible();
  await expect(page.getByRole("columnheader", { name: "Phone" })).toBeVisible();
  await expect(page.getByText("Acme", { exact: true })).toBeVisible();

  // A change carries the records over, and asks before they lose something.
  await page.goto("/settings/data-types");
  await card.getByRole("combobox", { name: "What website is" }).selectOption("text");
  await card.getByRole("combobox", { name: "What since is" }).selectOption("list of dates");
  await card.getByRole("combobox", { name: "What standing is" }).selectOption("number");
  await save.click();
  const dialog = page.getByRole("alertdialog", { name: "Records would lose data" });
  await expect(dialog.getByText("Suppliers: Standing")).toBeVisible();
  await expect(dialog.getByText("trusted")).toBeVisible();
  await expect(dialog.getByRole("listitem")).toHaveCount(1);
  await dialog.getByRole("button", { name: "Cancel" }).click();
  const readRecord = async () =>
    (
      await rpc<{ values: Record<string, unknown> }>(page, "collections.getRecord", {
        collectionId,
        key: "Acme",
      })
    ).values;
  expect(await readRecord()).toMatchObject({ "data-standing": "trusted" });
  await save.click();
  await dialog.getByRole("button", { name: "Save and remove these values" }).click();
  await expect(save).toBeDisabled();
  expect(await readRecord()).toEqual({
    "data-company": "Acme",
    "data-since": ["row-first"],
    "data-since.row-first.data-value": "2026-01-31",
    "data-website": "https://acme.example",
  });
  await card.getByRole("button", { name: "Remove Firma" }).click();
  await save.click();
  await expect(card.getByText("It is Firma.")).toBeVisible();

  await page.goto("/settings/collections/new");
  await page.getByRole("textbox", { name: "Title" }).fill("suppliers");
  await page.getByRole("button", { name: "Create collection" }).click();
  await expect(page.getByText("There is already a collection with this name.")).toBeVisible();
});

test("data links records of a collection, and both sides know", async ({ signIn }) => {
  const page = await signIn("links-admin@example.test");
  await rpc(page, "organization.update", {
    name: "Links",
    avatar: { kind: "initial", color: "slate" },
  });
  const textField = (id: string, label: string) => ({ id, label, type: "text" });
  const { id: suppliers } = await rpc<{ id: string }>(page, "collections.create", {
    title: "Suppliers",
    fields: [textField("supplier_name", "Name")],
    primaryKeyFieldId: "supplier_name",
    memberUserIds: [],
  });
  await rpc(page, "collections.saveRecord", {
    collectionId: suppliers,
    values: { supplier_name: "Acme" },
  });

  await page.goto("/settings/data-types");
  await page.getByRole("button", { name: "New data type" }).click();
  await page.getByRole("textbox", { name: "Name" }).fill("Invoice");
  await page.getByRole("button", { name: "Create data type" }).click();
  const card = page.getByRole("form", { name: "Invoice" });
  const save = card.getByRole("button", { name: "Save" });
  for (const name of ["number", "supplier", "others"]) {
    await card.getByRole("button", { name: "+ data", exact: true }).click();
    await card.getByRole("textbox", { name: "Name of the data" }).last().fill(name);
    await card.getByRole("textbox", { name: "Name of the data" }).last().press("Enter");
  }
  await save.click();
  await expect(save).toBeDisabled();
  const { id: invoices } = await rpc<{ id: string }>(page, "collections.create", {
    title: "Invoices",
    fields: [],
    primaryKeyFieldId: "data-number",
    memberUserIds: [],
    dataType: "Invoice",
  });
  for (const [number, supplier] of [
    ["1", "Acme"],
    ["2", "Unknown Ltd"],
  ])
    await rpc(page, "collections.saveRecord", {
      collectionId: invoices,
      values: { "data-number": number, "data-supplier": supplier },
    });

  // A text becomes a link where there is such a record.
  await page.reload();
  const kindOf = (name: string) => card.getByRole("combobox", { name: `What ${name} is` });
  await kindOf("supplier").selectOption("record of Suppliers");
  await kindOf("others").selectOption("list of records of Suppliers");
  await save.click();
  const dialog = page.getByRole("alertdialog", { name: "Records would lose data" });
  await expect(dialog.getByText("Unknown Ltd")).toBeVisible();
  await expect(dialog.getByText("1 record")).toBeVisible();
  await dialog.getByRole("button", { name: "Save and remove these values" }).click();
  await expect(save).toBeDisabled();
  await page.reload();
  await expect(kindOf("supplier")).toHaveValue("record of Suppliers");

  // People pick the record, also in a list.
  await page.goto(`/settings/collections/${invoices}/records/2`);
  await page.getByRole("button", { name: "Add" }).click();
  await page.getByRole("button", { name: "Others, entry 1" }).click();
  await page.getByRole("dialog").getByText("Acme", { exact: true }).click();
  await page.getByRole("button", { name: "Save record" }).click();
  await expect(page.getByRole("button", { name: "New record" })).toBeVisible();

  await page.goto(`/settings/collections/${suppliers}/records/Acme`);
  const linked = page.getByRole("region", { name: "Linked from" });
  await expect(linked.getByText("Invoices › Supplier (1)")).toBeVisible();
  await expect(linked.getByText("Invoices › Others (1)")).toBeVisible();
  await expect(linked.getByRole("link", { name: "1" })).toBeVisible();
  await expect(linked.getByRole("link", { name: "2" })).toBeVisible();
  await page.getByRole("button", { name: "Delete record" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Delete" }).click();
  await expect(page.getByText("1 in Invoices through Supplier.")).toBeVisible();
});

test("a program is looked into from the drawing, opened, and left again the way people came", async ({
  signIn,
}) => {
  const page = await signIn("program-admin@example.test");
  await rpc(page, "organization.update", {
    name: "Statechart programs",
    avatar: { kind: "initial", color: "slate" },
  });
  const documents = { name: "documents", type: { type: "list", of: "file" } };
  const articles = { name: "articles", type: { type: "list", of: "string" } };
  /** Something arrives, the extraction reads it, and the process ends with the articles. */
  const draw = (name: string, implementation?: object) => ({
    name,
    rootName: `${name}State`,
    states: [
      { id: "waiting", name: "Waiting", parent: null, fields: [] },
      { id: "reading", name: "Reading", parent: null, fields: [documents] },
      { id: "done", name: "Done", parent: null, fields: [articles], needs: [articles] },
    ],
    initial: "waiting",
    messages: [
      { name: "RECEIVED", payload: [documents] },
      { name: "ARTICLES_EXTRACTED", payload: [articles] },
    ],
    programs: [
      {
        name: "DocumentExtraction",
        input: [documents],
        accepts: [],
        emits: ["ARTICLES_EXTRACTED"],
        ...(implementation && { implementation }),
      },
    ],
    transitions: [
      {
        id: "received",
        from: "waiting",
        on: { type: "message", message: "RECEIVED" },
        branches: [
          { to: "reading", passes: ["documents"], values: {}, starts: "DocumentExtraction" },
        ],
      },
      {
        id: "extracted",
        from: "reading",
        on: { type: "message", message: "ARTICLES_EXTRACTED" },
        branches: [{ to: "done", passes: ["articles"], values: {} }],
      },
      {
        id: "stopped",
        from: "reading",
        on: { type: "stop", program: "DocumentExtraction", stop: "Stopped" },
        branches: [{ to: "reading", passes: [], values: {} }],
      },
    ],
  });
  const { models } = await rpc<{ models: ReadonlyArray<{ slug: string }> }>(
    page,
    "agents.listModels",
    null,
  );
  const { id: agentId } = await rpc<{ id: string }>(page, "agents.create", {
    name: "Reader",
    instructions: "Read every page.",
    model: models[0]!.slug,
    files: {},
    skills: [],
    capabilities: [],
    permissions: { network: "provider" },
    isConversational: false,
  });
  const create = async (title: string, blueprint: object) =>
    (await rpc<{ id: string }>(page, "chartAutomations.create", { title, blueprint })).id;
  const analysis = await create("Document analysis", draw("Analysis"));
  await page.goto(`/settings/automations/statecharts/${analysis}`);

  // Nobody has decided yet how the extraction works, so it is drawn: it begins with what it gets
  // and ends with what it has to answer.
  const look = page.getByRole("button", { name: "Look into Document extraction" });
  await look.click();
  const program = page.getByRole("complementary", { name: "Document extraction" });
  await expect(program.getByText("Not decided yet")).toBeVisible();
  await expect(program.getByRole("definition")).toHaveText([
    "documents",
    "articles extracted (articles)",
  ]);
  await program.getByRole("button", { name: "Draw it" }).click();
  await expect(program.getByText("start (documents)")).toBeVisible();
  await expect(program.getByText("still needs articles")).toBeVisible();

  // Opening it saves the drawing, and it knows where it was opened from.
  await program.getByRole("button", { name: "Open" }).click();
  const title = page.getByRole("textbox", { name: "Name", exact: true });
  await expect(title).toHaveValue("Document extraction");
  const extraction = new URL(page.url()).pathname.split("/").at(-1)!;
  await expect(page.getByRole("button", { name: "Used in 1 place" })).toBeVisible();

  // Its own step is done by an agent, which has a page too.
  await page.getByRole("button", { name: "+ something done automatically" }).first().click();
  await page.getByRole("textbox", { name: "What runs here" }).fill("read documents");
  await page.getByRole("textbox", { name: "What runs here" }).press("Enter");
  await page.getByRole("button", { name: "Look into Read documents" }).click();
  const reading = page.getByRole("complementary", { name: "Read documents" });
  await reading.getByRole("combobox", { name: "Give it to an agent" }).selectOption("Reader");
  await expect(reading.getByText("Read every page.")).toBeVisible();
  await reading.getByRole("button", { name: "Open" }).click();
  await expect(page).toHaveURL(new RegExp(`/settings/agents/${agentId}`, "u"));
  await expect(page.getByRole("button", { name: "Used in 1 place" })).toBeVisible();

  // Back goes to where people came from, step by step, although others use the extraction too.
  await create("Supplier onboarding", {
    ...draw("Onboarding", { type: "statechart", id: extraction }),
    messages: [
      { name: "RECEIVED", payload: [documents] },
      { name: "ARTICLES_EXTRACTED", payload: [articles] },
      { name: "NOTHING_FOUND", payload: [] },
    ],
    programs: [
      {
        name: "DocumentExtraction",
        input: [documents],
        accepts: [],
        emits: ["ARTICLES_EXTRACTED", "NOTHING_FOUND"],
        implementation: { type: "statechart", id: extraction },
      },
    ],
  });
  const breadcrumb = page.getByRole("navigation", { name: "Page breadcrumb" });
  await breadcrumb.getByRole("link", { name: "Document extraction · First step" }).click();
  await expect(title).toHaveValue("Document extraction");
  await page.reload();
  await page.getByRole("button", { name: "Used in 2 places" }).click();
  await expect(
    page.getByRole("menuitem", { name: /Document analysis.*you came from here/u }),
  ).toBeVisible();
  await expect(page.getByRole("menuitem", { name: /Supplier onboarding/u })).toBeVisible();
  await page.keyboard.press("Escape");
  await breadcrumb.getByRole("link", { name: "Document analysis · Reading" }).click();
  await expect(title).toHaveValue("Document analysis");

  // Programs can be looked into one inside the other, without leaving the chart.
  await look.click();
  await program.getByRole("button", { name: "Look into Read documents" }).click();
  await expect(reading.getByText("Read every page.")).toBeVisible();
  await reading.getByRole("button", { name: "Back to Document extraction" }).click();
  await expect(program.getByText("start (documents)")).toBeVisible();
  await program.getByRole("button", { name: "Close" }).click();
  await expect(program).toHaveCount(0);

  // The other chart waits for an answer that the extraction never gives.
  await page.getByRole("link", { name: "Automations" }).first().click();
  await page.getByRole("button", { name: "Supplier onboarding" }).click();
  await look.click();
  await expect(program.getByText('It never ends with "nothing found".')).toBeVisible();
});
