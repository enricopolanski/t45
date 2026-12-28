// @effect-diagnostics globalFetch:off - Tools call the server with the fetch their host gives them.
import { Authorization } from "@t45/contracts/auth/Authorization";
import { Agents } from "@t45/contracts/resources/Agents";
import { Automations } from "@t45/contracts/resources/Automations";
import { Benchmarks } from "@t45/contracts/resources/Benchmarks";
import { ChartAutomations } from "@t45/contracts/resources/ChartAutomations";
import { ChartRuns } from "@t45/contracts/resources/ChartRuns";
import { DataTypes } from "@t45/contracts/resources/DataTypes";
import { ReportProgress, ReturnRunResult, WriteRunReport } from "@t45/contracts/resources/Chats";
import { CollectionOperations } from "@t45/contracts/resources/Collections";
import { Workflows } from "@t45/contracts/resources/Workflows";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type * as RpcGroup from "effect/rpc/RpcGroup";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import { RpcClient, RpcSerialization } from "effect/rpc";

/** A refusal the agent reads as the tool's answer, unlike a failure, which it only sees as failed. */
export class Refusal extends Error {}

export function refuse(message: string): never {
  throw new Refusal(message);
}

/**
 * What a tool program gets from where it runs: the variables its capability declares, such as
 * `T45_SERVER_URL`, `T45_TOOL_TOKEN` and `T45_STEP_ID`, the fetch that reaches the server, and
 * whether a working folder holds the files that file tools read.
 */
export interface ToolEnvironment {
  readonly variables: Readonly<Record<string, string | undefined>>;
  readonly fetch: typeof globalThis.fetch;
  /** Whether the tools have a working folder to read files from; only a sandbox has one. */
  readonly hasWorkingFolder: boolean;
}

export interface Tool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: unknown;
  /** Hints for the MCP client, such as whether the tool only reads. */
  readonly annotations?: { readonly readOnlyHint: boolean };
  readonly call: (args: Record<string, unknown>) => string | Promise<string>;
}

/** A capability's tools, served over stdio in a sandbox or registered in an in-process OpenCode. */
export interface ToolProgram {
  readonly name: string;
  /** What an MCP client tells its agent about the tools as a whole. */
  readonly instructions?: string;
  readonly tools: ReadonlyArray<Tool>;
  /** What the agent reads when a tool fails without a refusal. */
  readonly failure: string;
}

const operations = Workflows.omit("workflows.watchStep")
  .add(ReportProgress, WriteRunReport, ReturnRunResult)
  .merge(CollectionOperations)
  .merge(
    Benchmarks.omit("benchmarks.watchRuns", "benchmarks.delete", "benchmarks.pinGrader"),
    Agents.omit("agents.archive", "agents.create", "agents.publish", "agents.changeRole"),
    Automations.omit(
      "automations.watch",
      "automations.archive",
      "automations.create",
      "automations.runNow",
    ),
    ChartAutomations.omit(
      "chartAutomations.watch",
      "chartAutomations.archive",
      "chartAutomations.create",
      "chartAutomations.check",
      "chartAutomations.listUses",
    ),
    ChartRuns.omit(
      "chartRuns.start",
      "chartRuns.list",
      "chartRuns.getDrawing",
      "chartRuns.watch",
      "chartRuns.send",
      "chartRuns.stop",
    ),
    DataTypes.omit("dataTypes.remove"),
  )
  .middleware(Authorization);
const client = RpcClient.make(operations, { disableTracing: true, flatten: true });

export type OperationTag = RpcGroup.Rpcs<typeof operations>["_tag"];

/** The server's operations as tools, for one environment. */
export const makeOperations = (environment: ToolEnvironment) => {
  const { variables } = environment;
  const apiHeaders = {
    authorization: `Bearer ${variables.T45_TOOL_TOKEN}`,
    ...(variables.T45_TOOL_INSTANCE ? { "x-instance-id": variables.T45_TOOL_INSTANCE } : {}),
  };
  const apiUrl = (path: string) => new URL(path, variables.T45_SERVER_URL).toString();
  const protocol = () =>
    RpcClient.layerProtocolHttp({
      url: apiUrl("/api/rpc"),
      transformClient: HttpClient.mapRequest(HttpClientRequest.setHeaders(apiHeaders)),
    }).pipe(
      Layer.provide(RpcSerialization.layerNdjson),
      Layer.provide(FetchHttpClient.layer),
      Layer.provide(Layer.succeed(FetchHttpClient.Fetch, environment.fetch)),
    );

  /** Calls one operation; its failure comes back as the message to show the agent. */
  const callOperation = async (tag: OperationTag, payload: unknown) => {
    const result = await Effect.runPromise(
      client.pipe(
        // One call runs one operation; its exact result type doesn't matter here.
        Effect.flatMap((api): Effect.Effect<unknown, unknown> => api(tag, payload as never)),
        Effect.scoped,
        Effect.provide(protocol()),
        Effect.result,
      ),
    );
    return Result.mapError(result, (failure) =>
      failure instanceof Error ? failure.message : "The operation failed.",
    );
  };

  /** Calls one operation for its answer as JSON, the way the operation sends it. */
  const readOperation = async (tag: OperationTag, payload: unknown) => {
    const result = await callOperation(tag, payload);
    if (Result.isFailure(result)) refuse(result.failure);
    return Schema.encodeUnknownSync(operations.requests.get(tag)!.successSchema)(result.success);
  };

  /**
   * The API payload supplies the tool schema; bound IDs come from its execution. An operation that
   * replaces a whole value takes `current`: the tool then requires only `keys`, and the arguments
   * left out keep what `current` reads; `fixed` arguments, such as a revision, always do.
   */
  const rpcTool = (
    name: string,
    tag: OperationTag,
    description: string,
    bound: Record<string, string> = {},
    merge?: {
      readonly keys: ReadonlyArray<string>;
      readonly fixed?: ReadonlyArray<string>;
      readonly current: (input: Record<string, unknown>) => Promise<Record<string, unknown>>;
    },
  ): Tool => {
    const rpc = operations.requests.get(tag)!;
    const fixed = merge?.fixed ?? [];
    const isGiven = (key: string) => !(key in bound) && !fixed.includes(key);
    const decode = Schema.decodeUnknownSync(rpc.payloadSchema);
    const decodeArguments = (input: Record<string, unknown>) => {
      try {
        return decode(input);
      } catch (error) {
        return refuse(
          `The arguments don't fit the tool: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    };
    const document = Schema.toJsonSchemaDocument(rpc.payloadSchema);
    const schema = document.schema;
    const inputSchema =
      schema.type === "object"
        ? {
            ...schema,
            properties: Object.fromEntries(
              Object.entries(schema.properties ?? {}).filter(([key]) => isGiven(key)),
            ),
            required: Array.isArray(schema.required)
              ? schema.required.filter(
                  (key) => isGiven(key) && (merge === undefined || merge.keys.includes(key)),
                )
              : [],
            $defs: document.definitions,
          }
        : // Tools take an object of arguments; an operation without a payload takes none.
          { type: "object", properties: {} };
    return {
      name,
      description,
      inputSchema,
      call: async (input: Record<string, unknown>) => {
        const current = merge === undefined ? {} : await merge.current({ ...input, ...bound });
        // Fixed keys keep what the current value holds, or stay absent when it holds none.
        const given = Object.fromEntries(
          Object.entries(input).filter(([key]) => !fixed.includes(key)),
        );
        const kept = Object.fromEntries(
          fixed.flatMap((key) => (key in current ? [[key, current[key]]] : [])),
        );
        const result = await callOperation(
          tag,
          decodeArguments({ ...current, ...given, ...kept, ...bound }),
        );
        if (Result.isFailure(result)) refuse(result.failure);
        return JSON.stringify(result.success) ?? "Done.";
      },
    };
  };

  return { apiHeaders, apiUrl, callOperation, readOperation, rpcTool };
};
