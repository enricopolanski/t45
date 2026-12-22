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
