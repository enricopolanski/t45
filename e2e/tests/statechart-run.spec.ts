import { expect, test } from "../fixtures.ts";
import { rpc } from "../rpc.ts";

const customer = { name: "customer", type: "string" };
const amount = { name: "amount", type: "number" };
const missing = { name: "missing", type: { type: "list", of: "string" } };

/** The order is checked, and whoever has the step is asked for what it lacks until it's complete. */
const blueprint = {
  name: "OrderCheck",
  rootName: "OrderCheckState",
  states: [
    { id: "waiting", name: "Waiting", parent: null, fields: [] },
    { id: "checking", name: "Checking", parent: null, fields: [customer, amount] },
    { id: "asking", name: "Asking", parent: null, fields: [customer, amount, missing] },
    { id: "complete", name: "OrderComplete", parent: null, fields: [customer, amount] },
  ],
  initial: "waiting",
  messages: [
    { name: "ORDER_RECEIVED", payload: [customer, amount] },
    { name: "ALL_THERE", payload: [] },
    { name: "SOMETHING_MISSING", payload: [missing] },
    { name: "AMOUNT_GIVEN", payload: [amount] },
  ],
  programs: [
    {
      name: "CheckOrder",
      input: [amount],
      accepts: [],
      emits: ["ALL_THERE", "SOMETHING_MISSING"],
      implementation: { type: "code" },
    },
    {
      name: "AskBuyer",
      input: [missing],
      accepts: [],
      emits: ["AMOUNT_GIVEN"],
      implementation: { type: "user" },
    },
  ],
  transitions: [
    {
      id: "received",
      from: "waiting",
      on: { type: "message", message: "ORDER_RECEIVED" },
      branches: [
        { to: "checking", passes: ["customer", "amount"], values: {}, starts: "CheckOrder" },
      ],
    },
    {
      id: "all-there",
      from: "checking",
      on: { type: "message", message: "ALL_THERE" },
      branches: [{ to: "complete", passes: ["customer", "amount"], values: {} }],
    },
    {
      id: "something-missing",
      from: "checking",
      on: { type: "message", message: "SOMETHING_MISSING" },
      branches: [
        {
          to: "asking",
          passes: ["customer", "amount", "missing"],
          values: {},
          starts: "AskBuyer",
        },
      ],
    },
    {
      id: "amount-given",
      from: "asking",
      on: { type: "message", message: "AMOUNT_GIVEN" },
      branches: [
        { to: "checking", passes: ["customer", "amount"], values: {}, starts: "CheckOrder" },
      ],
    },
    ...[
      ["checking", "CheckOrder"],
      ["asking", "AskBuyer"],
    ].map(([from, program]) => ({
      id: `${program}-stopped`,
      from,
      on: { type: "stop", program, stop: "Stopped" },
      branches: [{ to: from, passes: [], values: {} }],
    })),
  ],
};

const files = {
  "implementation.ts": `import { chart, doneElsewhere, Asking, Checking, OrderComplete } from "./chart.ts";
import { program as CheckOrder } from "./programs/CheckOrder.ts";

export const machine = chart.implement({
  reducers: {
    ORDER_RECEIVED: ({ payload }) => new Checking(payload),
    ALL_THERE: ({ state }) => new OrderComplete({ customer: state.customer, amount: state.amount }),
    SOMETHING_MISSING: ({ state, payload }) =>
      new Asking({ customer: state.customer, amount: state.amount, missing: payload.missing }),
    AMOUNT_GIVEN: ({ state, payload }) =>
      new Checking({ customer: state.customer, amount: payload.amount }),
    CheckOrder: { Stopped: ({ state }) => state },
    AskBuyer: { Stopped: ({ state }) => state },
  },
  programs: { ...doneElsewhere, CheckOrder },
});
`,
  "programs/CheckOrder.ts": `import { CheckOrder } from "../chart.ts";

export const program = CheckOrder.implement({
  capabilities: [],
  run: ({ input: { amount }, emit }) =>
    amount > 0 ? emit.ALL_THERE() : emit.SOMETHING_MISSING({ missing: ["how many they want"] }),
});
`,
};

test("a statechart works on a step, asks whoever has it, and is followed on its drawing", async ({
  signIn,
}) => {
  const page = await signIn("run-admin@example.test");
  await rpc(page, "organization.update", {
    name: "Statechart runs",
    avatar: { kind: "initial", color: "slate" },
  });
  const { userId } = (await (await page.request.get("/api/auth/session")).json()) as {
    userId: string;
  };
  const { id, revision } = await rpc<{ id: string; revision: number }>(
    page,
    "chartAutomations.create",
    { title: "Order check", blueprint },
  );
  await rpc(page, "chartAutomations.save", {
    id,
    revision,
    title: "Order check",
    blueprint,
    files,
  });

  // From its own page: the code is checked first, then it asks for what sets it off.
  await page.goto(`/settings/automations/statecharts/${id}`);
  await page.getByRole("button", { name: "Run now" }).click();
  const start = page.getByRole("dialog");
  await start.getByRole("textbox", { name: "Customer" }).fill("Miller");
  await start.getByLabel("Amount").fill("3");
  await start.getByRole("button", { name: "Run now" }).click();
  await expect(page.getByText("Done: Order complete")).toBeVisible();
  await expect(page.getByText("All there → Order complete")).toBeVisible();

  const { workflowId } = await rpc<{ workflowId: string }>(page, "workflows.createWorkflow", {
    name: "Orders",
    edits: [
      { type: "add_step", stepId: "intake", parentStepId: null, index: 0, name: "Check the order" },
      {
        type: "set_provided_inputs",
        stepId: "intake",
        inputs: [
          { isRequired: true, field: { id: "customer", type: "text", label: "Customer" } },
          { isRequired: true, field: { id: "amount", type: "number", label: "Amount" } },
        ],
      },
      { type: "attach_automation", stepId: "intake", automationId: id },
    ],
  });
  const { version } = await rpc<{ version: { id: string; revision: number } }>(
    page,
    "workflows.getWorkflow",
    { workflowId },
  );
  const { projectId } = await rpc<{ projectId: string }>(page, "workflows.createProject", {
    workflowId,
    name: "Orders",
  });
  await rpc(page, "workflows.addStepMember", { projectId, stepId: "intake", userId });
  await rpc(page, "workflows.adoptWorkflowVersion", {
    projectId,
    versionId: version.id,
    revision: version.revision,
  });
  await rpc(page, "workflows.updateProject", {
    projectId,
    automationTriggers: [{ stepId: "intake", automationId: id, trigger: "step_entry" }],
  });
  const { stepId } = await rpc<{ stepId: string }>(page, "workflows.startTicket", {
    projectId,
    title: "An order from Smith",
    values: { customer: "Smith", amount: 0 },
  });

  await page.goto(`/my-work/${stepId}`);
  const run = page.getByRole("region", { name: "Order check" });
  const now = run.getByRole("region", { name: "What is happening" });
  await expect(now.getByText("Waiting for a person")).toBeVisible();
  await expect(now.getByText("how many they want")).toBeVisible();
  await now.getByLabel("Amount").fill("12");
  // What is typed stays while they look something up.
  await page.getByRole("tab", { name: "Data" }).click();
  await expect(now).toBeHidden();
  await page.getByRole("tab", { name: "Progress" }).click();
  await run.getByRole("button", { name: "Show Checking" }).click();
  await run.getByRole("button", { name: "What is happening" }).click();
  await now.getByRole("button", { name: "Amount given" }).click();
  await expect(run.getByText("Done: Order complete")).toBeVisible();
  await expect(run.getByRole("definition")).toHaveText(["Smith", "12"]);

  await page.getByRole("button", { name: /^Notifications/u }).click();
  const inbox = page.getByRole("dialog", { name: "Notifications" });
  await expect(inbox.getByText("Automation waits for you")).toBeVisible();
  await expect(inbox.getByText("Automation ended")).toBeVisible();
});
