// @effect-diagnostics nodeBuiltinImport:off globalFetch:off - Injected tools run as plain Node programs.
import * as NodeReadline from "node:readline";
import {
  makeOperations,
  Refusal,
  refuse,
  type ToolEnvironment,
  type ToolProgram,
} from "./tool-host.ts";

export { refuse };

/** A program in a sandbox reads its capability's variables from its process. */
export const nodeEnvironment: ToolEnvironment = {
  variables: process.env,
  fetch: globalThis.fetch,
  hasWorkingFolder: true,
};

export const { apiHeaders, apiUrl, callOperation, rpcTool } = makeOperations(nodeEnvironment);

interface Request {
  readonly id?: string | number | null;
  readonly method?: string;
  readonly params?: {
    readonly protocolVersion?: string;
    readonly name?: string;
    readonly arguments?: Record<string, unknown>;
  };
}

/** Serves the program's tools as an MCP server on stdin and stdout. */
export const serve = ({ name, instructions, tools, failure }: ToolProgram) => {
  const send = (message: unknown) => process.stdout.write(`${JSON.stringify(message)}\n`);
  NodeReadline.createInterface({ input: process.stdin }).on("line", async (line) => {
    if (!line.trim()) return;
    let message: Request;
    try {
      message = JSON.parse(line) as Request;
    } catch {
      return;
    }
    if (message.id === undefined) return;
    const reply = (result: unknown) => send({ jsonrpc: "2.0", id: message.id, result });
    switch (message.method) {
      case "initialize":
        return reply({
          protocolVersion: message.params?.protocolVersion ?? "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name, version: "1.0.0" },
          ...(instructions === undefined ? {} : { instructions }),
        });
      case "tools/list":
        return reply({ tools: tools.map(({ call: _call, ...tool }) => tool) });
      case "tools/call":
        try {
          const tool = tools.find((tool) => tool.name === message.params?.name);
          if (!tool) refuse("Unknown tool.");
          const text = await tool.call(message.params?.arguments ?? {});
          return reply({ content: [{ type: "text", text }] });
        } catch (error) {
          const text = error instanceof Refusal ? error.message : failure;
          return reply({ content: [{ type: "text", text }], isError: true });
        }
      case "ping":
        return reply({});
      default:
        return send({
          jsonrpc: "2.0",
          id: message.id,
          error: { code: -32601, message: "Method not found" },
        });
    }
  });
};
