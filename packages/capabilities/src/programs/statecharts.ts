import type { AutomationSummary } from "@t45/contracts/resources/Automations";
import { ClassName, Field } from "@t45/contracts/models/Blueprint";
import { BrowserStep } from "@t45/contracts/models/BrowserStep";
import type { ChartAutomation } from "@t45/contracts/models/ChartAutomation";
import type { DataType } from "@t45/contracts/models/DataType";
import type { CollectionField } from "@t45/dynamic-renderer/model/collectionFields";
import { readCollectionFields } from "@t45/dynamic-renderer/model/collectionFields";
import {
  readDataTypes,
  updateDataTypes,
  writeDataType,
} from "@t45/dynamic-renderer/model/dataTypes";
import { findOpenPoints, findProblems } from "@t45/dynamic-renderer/model/findProblems";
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

const DataTypeInput = Schema.Struct({
  name: ClassName.annotate({ description: "In PascalCase and for one of them, such as Article." }),
  description: Schema.optionalKey(Schema.String).annotate({
    description: "What it is, in a sentence. Without it, the one it has stays.",
  }),
  fields: Schema.Array(Field).annotate({
    description:
      "All of its fields: one that is left out or called something else is gone. Empty as long as nobody has said what it is made of.",
  }),
  acceptsLoss: Schema.optionalKey(Schema.Boolean).annotate({
    description:
      "Only true once the member agreed to lose the values that a refusal without it named.",
  }),
});
const decodeDataType = Schema.decodeUnknownResult(DataTypeInput, { onExcessProperty: "error" });

const TryInput = Schema.Struct({
  step: BrowserStep.annotate({ description: "As a program's implementation has it." }),
  data: Schema.optionalKey(Schema.Record(Schema.String, Schema.Json)).annotate({
    description: "What the program would get, by the names of its input.",
  }),
});
const decodeTry = Schema.decodeUnknownResult(TryInput, { onExcessProperty: "error" });

export const statechartTools = (environment: ToolEnvironment): ToolProgram => {
  const { callOperation, readOperation, rpcTool } = makeOperations(environment);
  const openId = environment.variables.T45_CHART_AUTOMATION_ID!;

  const read = async (id: unknown) => {
    const result = await callOperation("chartAutomations.get", { id });
    if (Result.isFailure(result)) refuse(result.failure);
    // The operation answers its success already decoded.
    return result.success as ChartAutomation;
  };
  const show = async ({ id, title, blueprint, files }: ChartAutomation) => {
    const drawing = updateDataTypes(blueprint, await listDataTypes());
    return JSON.stringify({
      id,
      title,
      drawing,
      problems: findProblems(drawing).map(({ message }) => message),
      missing: findOpenPoints(drawing),
      codeFiles: Object.keys(files),
    });
  };

  return {
    name: "statechart-tools",
    tools: [
      {
        name: "get_drawing",
        description:
          "Read the statechart this conversation is held on, as it is now: its drawing, what is wrong with it, what is missing: what its steps need and nothing passes yet, and data that nobody has described, and the paths of the code files that programmers wrote for it.",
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
        name: "try_browser_step",
        description:
          "Do a browser step in your own browser as a run would, from the page that is open there. Answers with the page it recognised and what it read. A pause or a website's check can take a while.",
        inputSchema: makeInputSchema(TryInput),
        call: async (args) => {
          const input = decodeTry(args);
          if (Result.isFailure(input))
            return refuse(`Nothing was tried. The arguments don't fit: ${input.failure.message}`);
          const { step, data = {} } = input.success;
          return JSON.stringify(await readOperation("chartRuns.tryBrowserStep", { step, data }));
        },
      },
      rpcTool(
        "list_logins",
        "chartRuns.listLogins",
        "List the names of the saved logins of websites, which browser steps can use.",
      ),
      {
        name: "list_data_types",
        description:
          "List the data types by name, with their fields. All drawings share them, and use them by name.",
        inputSchema: noInput,
        annotations: { readOnlyHint: true },
        call: async () => JSON.stringify(await listDataTypes()),
      },
      {
        name: "define_data_type",
        description:
          "Define a data type, or change the one with this name. Every drawing, collection and record that uses it follows, and so does the drawing this conversation is held on, at once. When records would lose values, nothing changes and the answer says which.",
        inputSchema: makeInputSchema(DataTypeInput),
        call: async (args) => {
          const input = decodeDataType(args);
          if (Result.isFailure(input))
            return refuse(`Nothing was saved. The arguments don't fit: ${input.failure.message}`);
          const { name, fields, description, acceptsLoss } = input.success;
          const before = (await listDataTypes()).find((one) => one.name === name);
          const dataType = writeDataType({
            name,
            description: description ?? before?.description ?? "",
            fields,
          });
          const saved = await (before === undefined
            ? callOperation("dataTypes.create", dataType)
            : callOperation("dataTypes.update", {
                ...dataType,
                ...(acceptsLoss && { acceptsLoss }),
              }));
          if (Result.isFailure(saved)) return refuse(`Nothing was saved: ${saved.failure}`);

          const [current, dataTypes] = await Promise.all([read(openId), listDataTypes()]);
          const blueprint = updateDataTypes(current.blueprint, dataTypes);
          if (blueprint !== current.blueprint) {
            const { id, revision, title, files } = current;
            const followed = await callOperation("chartAutomations.save", {
              id,
              revision,
              title,
              blueprint,
              files,
            });
            // The data type is saved, and the drawing takes it with the next change to either.
            if (Result.isFailure(followed))
              return `${name} is saved, but the drawing doesn't show it yet: ${followed.failure}`;
          }
          return JSON.stringify(dataTypes.find((one) => one.name === name));
        },
      },
      rpcTool(
        "list_collections",
        "dataTypes.listCollections",
        "List the collections by id and title. Data can link their records.",
      ),
      {
        name: "get_collection",
        description:
          "Read what a collection's records are made of, as fields that a data type can take over, and what its fields are for.",
        inputSchema: {
          type: "object",
          properties: { id: { type: "string", description: "From list_collections." } },
          required: ["id"],
        },
        annotations: { readOnlyHint: true },
        call: async ({ id }) => {
          const { title, fields } = (await readOperation("dataTypes.getCollection", { id })) as {
            readonly title: string;
            readonly fields: readonly CollectionField[];
          };
          const descriptions = fields.flatMap(({ label, description }) =>
            description ? [[label, description]] : [],
          );
          return JSON.stringify({
            title,
            fields: readCollectionFields(fields),
            descriptions: Object.fromEntries(descriptions),
          });
        },
      },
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
