// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeReadline from "node:readline";
import * as NodeURL from "node:url";

import { expect, test } from "../fixtures.ts";
import { rpc } from "../rpc.ts";

interface ToolAnswer {
  readonly content: readonly [{ readonly text: string }];
  readonly isError?: boolean;
}

/** Runs the MCP server the way an MCP client does, for as long as `use` takes. */
async function withMcp(
  env: Record<string, string>,
  use: (call: (tool: string, args?: object) => Promise<ToolAnswer>) => Promise<void>,
) {
  const main = NodeURL.fileURLToPath(new URL("../../packages/mcp/src/main.ts", import.meta.url));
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

test("an access token lets an MCP client do what its person can, until it is deleted", async ({
  signIn,
}, testInfo) => {
  const page = await signIn("mcp-admin@example.test");
  await rpc(page, "organization.update", {
    name: "MCP",
    avatar: { kind: "initial", color: "slate" },
  });
  await page.goto("/collections/access-tokens");
  await page.getByRole("button", { name: "Create access token" }).click();
  const token = await page.locator("code").innerText();

  const env = {
    T45_URL: new URL(page.url()).origin,
    T45_TOKEN: token,
    T45_INSTANCE_ID: testInfo.attachments
      .find(({ name }) => name === "x-instance-id")!
      .body!.toString(),
  };
  await withMcp(env, async (call) => {
    const read = async <T>(tool: string, args?: object) => {
      const { content, isError } = await call(tool, args);
      expect(isError, content[0].text).toBeUndefined();
      return JSON.parse(content[0].text) as T;
    };
    expect(await read("users_getProfile")).toMatchObject({ email: "mcp-admin@example.test" });
    // Live in the web app: a client gets the list as it stands.
    expect(await read("chats_watchList")).toEqual({ chats: [] });

    await read("organization_update", {
      name: "Renamed over MCP",
      avatar: { kind: "initial", color: "slate" },
    });
    expect(await rpc(page, "organization.get", null)).toMatchObject({ name: "Renamed over MCP" });
    const refused = await call("organization_update", { name: 1 });
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toContain("name");

    const [source, copy] = [testInfo.outputPath("notes.txt"), testInfo.outputPath("copy.txt")];
    await NodeFSP.writeFile(source, "Notes for the agent");
    const { id } = await read<{ id: string }>("files_upload", { path: source });
    await call("files_download", { attachmentId: id, path: copy });
    expect(await NodeFSP.readFile(copy, "utf8")).toBe("Notes for the agent");

    const { records } = await read<{ records: ReadonlyArray<{ key: string }> }>(
      "collections_searchRecords",
      { collectionId: "access-tokens", offset: 0, limit: 10 },
    );
    await rpc(page, "collections.deleteRecord", {
      collectionId: "access-tokens",
      key: records[0]!.key,
    });
    expect(await call("users_getProfile")).toMatchObject({
      isError: true,
      content: [{ text: "Only active members can use this server." }],
    });
  });
});
