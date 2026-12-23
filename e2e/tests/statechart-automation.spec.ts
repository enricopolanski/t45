import { expect, test } from "../fixtures.ts";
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

test("data drawn in a statechart moves from what happens to the step that keeps it", async ({
  signIn,
}) => {
  const page = await signIn("data-admin@example.test");
  await rpc(page, "organization.update", {
    name: "Statechart data",
    avatar: { kind: "initial", color: "slate" },
  });
  const { id } = await rpc<{ id: string }>(page, "chartAutomations.create", { title: "Invoices" });
  await page.goto(`/settings/automations/statecharts/${id}`);

  // What happens in the first step comes with an amount and a list of items, each with a name.
  await page.getByRole("button", { name: "+ data", exact: true }).click();
  const arrives = page.getByRole("group", { name: "comes with", exact: true });
  await arrives.getByRole("textbox", { name: "Name of the data" }).fill("Invoice amount");
  await arrives.getByRole("textbox", { name: "Name of the data" }).press("Enter");
  await arrives.getByRole("combobox", { name: "What invoice amount is" }).selectOption("number");
  await arrives.getByRole("button", { name: "+ data", exact: true }).click();
  await arrives.getByRole("textbox", { name: "Name of the data" }).last().fill("Items");
  await arrives.getByRole("textbox", { name: "Name of the data" }).last().press("Enter");
  await arrives.getByRole("combobox", { name: "What items is" }).selectOption("list of groups");
  const item = arrives.getByRole("group", { name: "each made of" });
  await item.getByRole("button", { name: "+ data", exact: true }).click();
  await item.getByRole("textbox", { name: "Name of the data" }).fill("Name");
  await item.getByRole("textbox", { name: "Name of the data" }).press("Enter");

  await page.getByRole("button", { name: "+ data to keep" }).last().click();
  const kept = page.getByRole("group", { name: "keeps", exact: true });
  await kept.getByRole("textbox", { name: "Name of the data" }).fill("invoice amount");
  await kept.getByRole("textbox", { name: "Name of the data" }).press("Enter");
  await kept.getByRole("combobox", { name: "What invoice amount is" }).selectOption("number");

  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByText("All changes saved.")).toBeVisible();
  await page.reload();
  await expect(kept.getByRole("combobox")).toHaveValue("number");
  await expect(arrives.getByRole("combobox", { name: "What items is" })).toHaveValue(
    "list of groups",
  );
  await expect(
    page.getByTestId("rf__wrapper").getByText("something happens (invoice amount, items)"),
  ).toBeVisible();

  await page.getByRole("button", { name: "Show Try it" }).click();
  await page.getByRole("button", { name: "Start", exact: true }).click();
  await page.getByRole("spinbutton", { name: "invoice amount" }).fill("1200");
  await page.getByRole("button", { name: "+ one more" }).click();
  await page.getByRole("textbox", { name: "name", exact: true }).fill("Paper");
  await page.getByRole("button", { name: "something happens", exact: true }).click();
  await expect(
    page.getByRole("region", { name: "What it knows" }).getByText("invoice amount: 1200"),
  ).toBeVisible();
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
    const button = page.getByRole("form", { name: type }).getByRole("button", { name: "Save" });
    await button.click();
    await expect(button).toBeDisabled();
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
  await page.getByRole("button", { name: "+ data to keep" }).last().click();
  const kept = page.getByRole("group", { name: "keeps", exact: true });
  await kept.getByRole("combobox").selectOption("list of Supplier");
  await expect(kept.getByText("Fälligkeit, seat")).toBeVisible();
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByText("All changes saved.")).toBeVisible();

  await page.goto("/settings/data-types");
  await addData("Supplier", "phone");
  await save("Supplier");
  await page.goto(`/settings/automations/statecharts/${id}`);
  await expect(kept.getByText("Fälligkeit, seat, phone")).toBeVisible();
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByText("All changes saved.")).toBeVisible();
  await page.reload();
  await expect(kept.getByText("Fälligkeit, seat, phone")).toBeVisible();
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
