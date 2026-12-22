import { refuse } from "@t45/capabilities/mcp-stdio";

const { T45_URL, T45_TOKEN, T45_INSTANCE_ID } = process.env;

const connection = () => {
  if (!T45_URL || !T45_TOKEN)
    return refuse(
      "Set T45_URL to the T45 server's address and T45_TOKEN to an access token created on its Access tokens page, then restart this MCP server.",
    );
  return { url: T45_URL, token: T45_TOKEN };
};

export const serverUrl = (path: string) => new URL(path, connection().url).toString();

export const serverHeaders = () => ({
  authorization: `Bearer ${connection().token}`,
  // A development server keeps an isolated copy of the app per instance; production ignores it.
  ...(T45_INSTANCE_ID ? { "x-instance-id": T45_INSTANCE_ID } : {}),
});
