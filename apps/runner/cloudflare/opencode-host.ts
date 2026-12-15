import type { Plugin } from "@opencode/plugin/effect";
import { Model } from "@opencode/schema/model";
import { Tool } from "@opencode/schema/tool";
import { create as createOpenCode } from "@opencode/sdk/workerd/effect";
import { programs } from "@t45/capabilities/programs/index";
import { Refusal, type ToolEnvironment, type ToolProgram } from "@t45/capabilities/tool-host";
import type { ExecutionRequest } from "@t45/contracts/resources/Runner";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Redacted from "effect/Redacted";
import * as Scope from "effect/Scope";

import { applyCapabilities, type AgentSetup, networkNote } from "../src/AgentSetup.ts";

/**
 * OpenCode's own tools that need a filesystem, a shell or the web, none of which exist here, and its
 * session, worktree and model tools; `execute` is Code Mode, which would offer OpenCode's browser.
 * A container's configuration switches the same ones off by plugin, which this build ignores.
 */
const isWorkspaceTool = (name: string) =>
  [
    "read",
    "write",
    "edit",
    "patch",
    "glob",
    "grep",
    "shell",
    "execute",
    "webfetch",
    "websearch",
  ].includes(name) || name.startsWith("opencode_");

/**
 * One run's OpenCode configuration. A long tool result stays in the conversation: in a container
 * OpenCode saves it to a file the agent reads, and here there is no file to read. The run's provider
 * key is its provider's setting, not a variable: hosts in one isolate share its `process.env`.
 */
const configOf = (request: ExecutionRequest) => ({
  tool_output: { max_bytes: 256 * 1024, max_lines: 20_000 },
  providers: {
    [Model.Ref.parse(request.agent.model).providerID]: {
      settings: { apiKey: Redacted.value(request.providerKey) },
    },
  },
});

/** The program a capability's MCP server starts, such as `report-tools` for `/opt/t45/report-tools.mjs`. */
const programOf = (server: AgentSetup["mcpServers"][string]) => {
  if (server.type !== "local") return undefined;
  const path = server.command.at(-1) ?? "";
  return /^\/opt\/t45\/([\w-]+)\.mjs$/u.exec(path)?.[1];
};

/** Whether the run needs nothing but a model and T45's tools, so it can run without a container. */
const canRunInProcess = (request: ExecutionRequest, agent: AgentSetup) =>
  agent.permissions.network === "provider" &&
  request.disk === null &&
  Object.keys(request.files).length === 0 &&
  Object.keys(agent.files).length === 0 &&
  Object.keys(agent.capabilityFiles).every((name) => /^[\w-]+\.mjs$/u.test(name)) &&
  agent.skills.length === 0 &&
  agent.hosts.length === 0 &&
  agent.secrets.size === 0 &&
  Object.keys(agent.environment).length === 0 &&
  Object.values(agent.mcpServers).every((server) => {
    const program = programOf(server);
    return program !== undefined && program in programs;
  });

/**
 * The agent's capabilities as in-process tool programs, each with its MCP server's variables and the
 * fetch that reaches the server. Like a container's, they hold the tool token's placeholder, which
 * that fetch swaps for the token.
 */
const toolPrograms = (agent: AgentSetup, fetch: typeof globalThis.fetch) =>
  Object.entries(agent.mcpServers).flatMap(([server, definition]) => {
    const make = programs[programOf(definition) ?? ""];
    if (make === undefined || definition.type !== "local") return [];
    const variables = definition.environment ?? {};
    const environment: ToolEnvironment = { variables, fetch, hasWorkingFolder: false };
    return [{ server, program: make(environment) }];
  });

/**
 * What a VM's files and MCP servers give the agent, given here instead: its instructions and its
 * capabilities' notes join the system prompt, its capabilities' tools are registered under the same
 * names, and OpenCode's tools that need a workspace go away.
 */
const t45Plugin = (
  agent: AgentSetup,
  toolPrograms: ReadonlyArray<{ readonly server: string; readonly program: ToolProgram }>,
): Plugin.Plugin => ({
  id: "t45-in-process",
  effect: (context) =>
    Effect.gen(function* () {
      const instructions = [agent.instructions, networkNote(agent), ...agent.notes].filter((text) =>
        text.trim(),
      );
      yield* context.session.hook("context", (input) =>
        Effect.sync(() => {
          // Their prompts go with them: Code Mode's catalog and the worktree advice.
          const kept = input.system.filter(
            (part) =>
              part.type !== "text" ||
              !(part.text.startsWith("# Code Mode") || part.text.includes("worktree")),
          );
          input.system.splice(0, input.system.length, ...kept);
          for (const text of instructions) input.system.push({ type: "text", text });
          for (const name of Object.keys(input.tools))
            if (isWorkspaceTool(name)) delete input.tools[name];
        }),
      );
      yield* context.tool.transform((editor) => {
        for (const { server, program } of toolPrograms) {
          editor.namespace({ name: server, description: program.name });
          for (const tool of program.tools)
            editor.add({
              name: tool.name,
              description: tool.description,
              input: tool.inputSchema as Tool.ValueSchema,
              options: { namespace: server, codemode: false },
              execute: (input) =>
                Effect.tryPromise({
                  try: () => Promise.resolve(tool.call(input as Record<string, unknown>)),
                  catch: (error) =>
                    new Tool.Error({
                      message: error instanceof Refusal ? error.message : program.failure,
                    }),
                }).pipe(Effect.map((text) => ({ content: text }))),
            });
        }
      });
    }),
});

/** What an OpenCode host serves: OpenCode's HTTP API, as a container serves it on its port. */
export interface Host {
  readonly fetch: (request: Request) => Promise<Response>;
  readonly close: () => Promise<void>;
}

/**
 * Boots OpenCode for one execution with its database in `storage`, which starts empty: a run cut
 * short ends interrupted and never resumes, as in a container. Its tools reach the server through
 * `fetch`. Answers why the run needs a container instead, when it does.
 */
export const startHost = async (
  storage: DurableObjectStorage,
  request: ExecutionRequest,
  fetch: typeof globalThis.fetch,
): Promise<Host | { readonly refusal: string }> => {
  const agent = applyCapabilities(request);
  if (!canRunInProcess(request, agent))
    return {
      refusal:
        "This agent is set to run without a container, but this run needs one: its files, skills, attachments, open network or capabilities other than T45's tools.",
    };
  await storage.deleteAll();
  // OpenCode runs until its scope closes, which a failed boot does at once.
  const scope = Scope.makeUnsafe();
  const opencode = await Effect.runPromise(
    createOpenCode({
      storage,
      config: configOf(request),
      plugins: [t45Plugin(agent, toolPrograms(agent, fetch))],
    }).pipe(
      Scope.provide(scope),
      Effect.onError(() => Scope.close(scope, Exit.void)),
    ),
  );
  return { fetch: opencode.fetch, close: () => Effect.runPromise(Scope.close(scope, Exit.void)) };
};
