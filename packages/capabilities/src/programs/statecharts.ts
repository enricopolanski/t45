import type { AutomationSummary } from "@t45/contracts/resources/Automations";
import type { ChartAutomation } from "@t45/contracts/models/ChartAutomation";
import type { DataType } from "@t45/contracts/models/DataType";
import { readDataTypes, updateDataTypes } from "@t45/dynamic-renderer/model/dataTypes";
import { findGaps, findProblems } from "@t45/dynamic-renderer/model/findProblems";
import { BlueprintPatch, patchBlueprint } from "@t45/dynamic-renderer/model/patchBlueprint";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { makeOperations, refuse, type ToolEnvironment, type ToolProgram } from "../tool-host.ts";

const makeInputSchema = (schema: Schema.Top) => {
  const document = Schema.toJsonSchemaDocument(schema);
  return { ...document.schema, $defs: document.definitions };
};
const noInput = { type: "object", properties: {} };

const EditInput = Schema.Struct({
  title: Schema.optionalKey(Schema.String).annotate({
    description: "The automation's name in T45's lists.",
  }),
  ...BlueprintPatch.fields,
});
const decodeEdit = Schema.decodeUnknownResult(EditInput, { onExcessProperty: "error" });

export const statechartTools = (environment: ToolEnvironment): ToolProgram => {
  const { callOperation, readOperation, rpcTool } = makeOperations(environment);
  const openId = environment.variables.T45_CHART_AUTOMATION_ID!;

  const read = async (id: unknown) => {
    const result = await callOperation("chartAutomations.get", { id });
    if (Result.isFailure(result)) refuse(result.failure);
    // The operation answers its success already decoded.
    return result.success as ChartAutomation;
  };
  const show = ({ id, title, blueprint, files }: ChartAutomation) =>
    JSON.stringify({
      id,
      title,
      drawing: blueprint,
      problems: findProblems(blueprint).map(({ message }) => message),
      missing: findGaps(blueprint).map(({ message }) => message),
      codeFiles: Object.keys(files),
    });

  return {
    name: "statechart-tools",
    tools: [
      {
        name: "get_drawing",
        description:
          "Read the statechart this conversation is held on, as it is now: its drawing, what is wrong with it, what its steps need and nothing passes yet, and the paths of the code files that programmers wrote for it.",
        inputSchema: noInput,
        annotations: { readOnlyHint: true },
        call: async () => show(await read(openId)),
      },
      {
        name: "edit_drawing",
        description:
          "Change the statechart this conversation is held on, and save it: the member sees it at once. Send only what changes. Everything in one call is saved together, or nothing when the drawing would have a mistake, which the answer then names. Answers with the drawing as saved.",
        inputSchema: makeInputSchema(EditInput),
        call: async (args) => {
          const input = decodeEdit(args);
          if (Result.isFailure(input))
            return refuse(`Nothing was saved. The arguments don't fit: ${input.failure.message}`);
          const { title, ...patch } = input.success;
          const [current, dataTypes] = await Promise.all([read(openId), listDataTypes()]);
          const patched = patchBlueprint(
            updateDataTypes(current.blueprint, dataTypes),
            updateDataTypes(patch, dataTypes),
          );
          if (Result.isFailure(patched))
            return refuse(`Nothing was saved:\n${patched.failure.join("\n")}`);
          const { id, revision, files } = current;
          const saved = await callOperation("chartAutomations.save", {
            id,
            revision,
            title: title ?? current.title,
            blueprint: patched.success,
            files,
          });
          if (Result.isFailure(saved))
            return refuse(`Nothing was saved: ${saved.failure} Read it with get_drawing first.`);
          return show(saved.success as ChartAutomation);
        },
      },
      {
        name: "list_data_types",
        description:
          "List the data types that admins defined, by name, with their fields. Drawings use them by name.",
        inputSchema: noInput,
        annotations: { readOnlyHint: true },
        call: async () => JSON.stringify(await listDataTypes()),
      },
      rpcTool(
        "list_collections",
        "dataTypes.listCollections",
        "List the collections by id and title. Data can link their records.",
      ),
      rpcTool(
        "list_statecharts",
        "chartAutomations.list",
        "List the statechart automations by id and title.",
      ),
      {
        name: "get_statechart",
        description: "Read another statechart automation's drawing. You can't change it.",
        inputSchema: {
          type: "object",
          properties: { id: { type: "string", description: "From list_statecharts." } },
          required: ["id"],
        },
        annotations: { readOnlyHint: true },
        call: async ({ id }) => show(await read(id)),
      },
      rpcTool(
        "list_agents",
        "agents.list",
        "List the agents, which do work from written instructions.",
      ),
      rpcTool(
        "get_agent",
        "agents.get",
        "Read an agent's setup: its instructions, model, skills and capabilities.",
      ),
      {
        name: "list_automations",
        description:
          "List the automations that aren't statecharts: prompts for an agent, by id, title and agent.",
        inputSchema: noInput,
        annotations: { readOnlyHint: true },
        call: async () =>
          JSON.stringify(
            (await listAutomations()).map(({ id, title, agentId }) => ({ id, title, agentId })),
          ),
      },
      {
        name: "get_automation",
        description:
          "Read one automation in full: its prompts and phases, when it runs and its agent.",
        inputSchema: {
          type: "object",
          properties: { id: { type: "string", description: "From list_automations." } },
          required: ["id"],
        },
        annotations: { readOnlyHint: true },
        call: async ({ id }) =>
          JSON.stringify(
            (await listAutomations()).find((automation) => automation.id === id) ??
              refuse("There is no such automation."),
          ),
      },
      {
        name: "list_workflows",
        description: "List the workflows by id and name.",
        inputSchema: noInput,
        annotations: { readOnlyHint: true },
        call: async () => JSON.stringify(await listWorkflows()),
      },
      rpcTool(
        "get_workflow",
        "workflows.getWorkflow",
        "Read a workflow: its steps with their instructions, fields and automations.",
      ),
    ],
    failure: "The statechart tool failed.",
  };

  async function listDataTypes() {
    return readDataTypes((await readOperation("dataTypes.list", undefined)) as readonly DataType[]);
  }

  async function listAutomations() {
    return (await readOperation("automations.list", {})) as ReadonlyArray<
      typeof AutomationSummary.Encoded
    >;
  }
  async function listWorkflows() {
    const entries = (await readOperation("workflows.listWorkflows", {})) as ReadonlyArray<{
      readonly workflow: { readonly id: string; readonly name: string };
    }>;
    return entries.map(({ workflow: { id, name } }) => ({ id, name }));
  }
};
