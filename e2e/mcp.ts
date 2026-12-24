// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as NodeReadline from "node:readline";
import * as NodeURL from "node:url";

interface ToolAnswer {
  readonly content: readonly [{ readonly text: string }];
  readonly isError?: boolean;
}

/** Runs an MCP server, by its path from here, the way an MCP client does, for as long as `use` takes. */
export async function withMcp(
  path: string,
  env: Record<string, string>,
  use: (call: (tool: string, args?: object) => Promise<ToolAnswer>) => Promise<void>,
) {
  const main = NodeURL.fileURLToPath(new URL(path, import.meta.url));
  const server = NodeChildProcess.spawn("node", [main], {
    env: { ...process.env, ...env },
    stdio: ["pipe", "pipe", "inherit"],
  });
  const lines = NodeReadline.createInterface({ input: server.stdout })[Symbol.asyncIterator]();
  try {
    await use(async (name, args = {}) => {
      const request = {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      };
      server.stdin.write(`${JSON.stringify(request)}\n`);
      const line = await lines.next();
      if (line.done) throw new Error("The MCP server ended.");
      return (JSON.parse(line.value) as { result: ToolAnswer }).result;
    });
  } finally {
    server.kill();
  }
}
