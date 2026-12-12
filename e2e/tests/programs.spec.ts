import { openTicket } from "../workflow.ts";
import type { Page } from "@playwright/test";
import { expect, test } from "../fixtures.ts";
import { expectRpcFailure, rpc } from "../rpc.ts";

const decision = {
  type: "object",
  properties: { accepted: { type: "boolean" } },
  required: ["accepted"],
};
const protocol = {
  incoming: { review: decision },
  outgoing: { revision: decision },
  output: decision,
};
const revise = { type: "review", data: { accepted: false } };
const approve = { type: "review", data: { accepted: true } };

async function createEditor(page: Page) {
  await page.goto("/onboarding");
  await page.getByLabel("Organization name").fill("Publishing");
  await page.getByRole("button", { name: "Create organization" }).click();
  await expect(page.getByRole("heading", { name: "My work", level: 1 })).toBeVisible();

  return rpc<{ id: string }>(page, "programs.create", {
    name: "Editor",
    protocol,
    chart: {
      initial: "editing",
      states: {
        editing: {
          on: {
            review: [
              {
                guard: { read: { from: "event", path: ["accepted"] }, equals: true },
                target: "done",
              },
              { actions: [{ type: "emit", event: "revision", data: { from: "event" } }] },
            ],
          },
        },
        done: { type: "final" },
      },
      output: { from: "event" },
    },
  });
}

test("an independent program exchanges messages with its child across requests", async ({
  signIn,
}) => {
  const page = await signIn("publisher@example.test");
  const editor = await createEditor(page);
  const publisher = await rpc<{ id: string }>(page, "programs.create", {
    name: "Publisher",
    protocol,
    chart: {
      initial: "reviewing",
      states: {
        reviewing: {
          invoke: [{ slot: "editor", programId: editor.id }],
          on: {
            review: [
              {
                actions: [
                  { type: "send", slot: "editor", event: "review", data: { from: "event" } },
                ],
              },
            ],
            "$editor.event.revision": [
              { actions: [{ type: "emit", event: "revision", data: { from: "event" } }] },
            ],
            "$editor.done": [{ target: "published" }],
          },
        },
        published: { type: "final" },
      },
      output: { from: "event" },
    },
  });
  const start = () => rpc<{ id: string }>(page, "programs.start", { programId: publisher.id });
  const { id: executionId } = await start();
  const other = await start();
  await expectRpcFailure(
    page,
    "programs.send",
    {
      executionId,
      event: { type: "review", data: { accepted: "no" } },
    },
    "invalid_event",
  );
  const events = [{ type: "revision", data: revise.data }];
  expect(await rpc(page, "programs.send", { executionId, event: revise })).toMatchObject({
    status: "running",
    events,
  });
  expect(await rpc(page, "programs.stop", { executionId: other.id })).toMatchObject({
    status: "stopped",
    events: [],
  });
  await expectRpcFailure(
    page,
    "programs.send",
    { executionId: other.id, event: approve },
    "not_running",
  );
  await rpc(page, "programs.send", { executionId, event: approve });
  expect(await rpc(page, "programs.getExecution", { executionId })).toEqual({
    id: executionId,
    programId: publisher.id,
    status: "completed",
    output: approve.data,
    events,
  });
});

test("a ticket keeps a spawned editor across views and finishes on its approved output", async ({
  signIn,
}) => {
  const page = await signIn("editor@example.test");
  const editor = await createEditor(page);
  const views = ["Drafting", "Editing"];
  const programs = [
    { slot: "editor", programId: editor.id, isSpawned: true },
    { slot: "proofreader", programId: editor.id },
  ];
  const review = {
    on: { message: "review", schema: decision },
    send: { slot: "editor", event: "review", data: { from: "message" } },
  };
  const { workflowId } = await rpc<{ workflowId: string }>(page, "workflows.createWorkflow", {
    name: "Publication",
    edits: views.map((name, index) => ({
      type: "add_step",
      stepId: name,
      parentStepId: null,
      index,
      name,
    })),
    chart: {
      initial: "Drafting",
      states: [
        {
          viewId: "Drafting",
          programs,
          transitions: [
            review,
            {
              on: { slot: "editor", emitted: "revision" },
              guard: { property: "accepted", equals: false },
              target: "Editing",
            },
          ],
        },
        {
          viewId: "Editing",
          transitions: [
            review,
            {
              on: { slot: "editor", outcome: "completed" },
              guard: { property: "accepted", equals: true },
              target: null,
            },
          ],
        },
      ],
    },
  });
  const { stepId } = await openTicket(page, workflowId, "First article", [
    { stepId: "Editing", previousStepId: "Drafting" },
  ]);
  const read = (id: string) =>
    rpc<{
      ticket: { status: { type: string } };
      programRuns: Array<{ slot: string; execution: { id: string; status: string } }>;
    }>(page, "workflows.getStep", { stepId: id });
  const first = await read(stepId);
  const editorId = first.programRuns.find(({ slot }) => slot === "editor")?.execution.id;
  expect(editorId).toBeDefined();
  const proofreader = first.programRuns.find(({ slot }) => slot === "proofreader")!.execution.id;
  await rpc(page, "workflows.blockStep", { stepId, reason: "Waiting for a source" });
  const blocked = await read(stepId);
  expect(blocked.programRuns.find(({ slot }) => slot === "proofreader")?.execution.status).toBe(
    "stopped",
  );
  await rpc(page, "workflows.unblockStep", { stepId });
  const resumed = await read(stepId);
  expect(resumed.programRuns.find(({ slot }) => slot === "proofreader")?.execution.id).not.toBe(
    proofreader,
  );
  expect(resumed.programRuns.find(({ slot }) => slot === "editor")?.execution.id).toBe(editorId);
  await page.goto(`/my-work/${stepId}`);
  const navigation = page.getByRole("navigation", { name: "Item steps" });
  await expect(navigation.getByRole("link", { name: /Drafting.*In progress/ })).toBeVisible();
  await rpc(page, "workflows.sendEvent", { stepId, event: revise });
  await expect(navigation.getByRole("link", { name: /Editing.*In progress/ })).toBeVisible();
  await navigation.getByRole("link", { name: /Editing.*In progress/ }).click();
  await expect(page).not.toHaveURL(`/my-work/${stepId}`);
  const editing = new URL(page.url()).pathname.split("/").at(-1)!;
  expect((await read(stepId)).programRuns).toContainEqual(
    expect.objectContaining({
      slot: "proofreader",
      execution: expect.objectContaining({ status: "stopped" }),
    }),
  );
  expect((await read(editing)).programRuns).toMatchObject([
    {
      slot: "editor",
      isSpawned: true,
      execution: {
        id: editorId,
        status: "running",
        events: [{ type: "revision", data: revise.data }],
      },
    },
  ]);
  await rpc(page, "workflows.sendEvent", { stepId: editing, event: approve });
  await expect(navigation.getByRole("link", { name: /Editing.*Done/ })).toBeVisible();
  const { ticket, programRuns } = await read(editing);
  expect(ticket.status.type).toBe("done");
  expect((await read(stepId)).programRuns).toContainEqual(
    expect.objectContaining({
      slot: "editor",
      execution: expect.objectContaining({ id: editorId, status: "running" }),
    }),
  );
  expect(programRuns).toMatchObject([
    { slot: "editor", execution: { id: editorId, status: "completed", output: approve.data } },
  ]);
});

test("cancelling an item closes both kinds of child without affecting another item", async ({
  signIn,
}) => {
  const page = await signIn("cancellation@example.test");
  const editor = await createEditor(page);
  const { workflowId } = await rpc<{ workflowId: string }>(page, "workflows.createWorkflow", {
    name: "Publication",
    edits: [
      { type: "add_step", stepId: "drafting", parentStepId: null, index: 0, name: "Drafting" },
    ],
    chart: {
      initial: "drafting",
      states: [
        {
          viewId: "drafting",
          programs: [
            { slot: "editor", programId: editor.id, isSpawned: true },
            { slot: "proofreader", programId: editor.id },
          ],
          transitions: [{ on: "complete", target: null }],
        },
      ],
    },
  });
  const { stepId } = await openTicket(page, workflowId, "Withdrawn article");
  const { ticket } = await rpc<{ ticket: { projectId: string } }>(page, "workflows.getStep", {
    stepId,
  });
  const other = await rpc<{ stepId: string }>(page, "workflows.startTicket", {
    projectId: ticket.projectId,
    title: "Another article",
  });
  const expectChildren = async (status: string) => {
    for (const slot of ["editor", "proofreader"])
      await expect(page.getByText(`${slot} · ${status}`, { exact: true })).toBeVisible();
  };
  await page.goto(`/my-work/${stepId}`);
  await expectChildren("Running");
  await page.getByRole("button", { name: /Status: To do/ }).click();
  await page.getByRole("menuitem", { name: "Cancel item" }).click();
  await page
    .getByRole("dialog", { name: "Cancel this item" })
    .getByRole("button", { name: "Cancel item" })
    .click();
  await expectChildren("Stopped");
  await page.reload();
  await expectChildren("Stopped");
  await page.goto(`/my-work/${other.stepId}`);
  await expectChildren("Running");
});
