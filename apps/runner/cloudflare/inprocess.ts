// @effect-diagnostics nodeBuiltinImport:off
import type { Plugin } from "@opencode/plugin/effect";
import { Tool } from "@opencode/schema/tool";
import { OpenCodeWorkerd } from "@opencode/sdk/workerd/effect";
import { programs } from "@t45/capabilities/programs/index";
import { Refusal, type ToolEnvironment, type ToolProgram } from "@t45/capabilities/tool-host";
import type { ExecutionRequest } from "@t45/contracts/resources/Runner";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import type * as Scope from "effect/Scope";

import { type AgentSetup, networkNote, TOOL_TOKEN_PLACEHOLDER } from "../src/AgentSetup.ts";
import { type OpencodeClient, type Sandbox, SandboxError } from "../src/ExecutionOrchestrator.ts";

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
 * A long tool result stays in the conversation: in a container OpenCode saves it to a file the agent
 * reads, and here there is no file to read.
 */
const CONFIG: OpenCodeWorkerd.Configuration = {
  tool_output: { max_bytes: 256 * 1024, max_lines: 20_000 },
};

/**
 * The models OpenCode knows come from its built-in catalog, which the build cuts to T45's providers,
 * not from models.dev at each boot: a container reaches only its provider, so it doesn't either.
 */
const MODELS = { fetch: false };

/** The program a capability's MCP server starts, such as `report-tools` for `/opt/t45/report-tools.mjs`. */
const programOf = (server: AgentSetup["mcpServers"][string]) => {
  if (server.type !== "local") return undefined;
  const path = server.command.at(-1) ?? "";
  return /^\/opt\/t45\/([\w-]+)\.mjs$/u.exec(path)?.[1];
};

/** Whether the run needs nothing but a model and T45's tools, so it can run without a container. */
export const canRunInProcess = (request: ExecutionRequest, agent: AgentSetup) =>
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
 * The agent's capabilities as in-process tool programs, each with its MCP server's variables (the
 * real tool token in place of the sandbox's placeholder) and the fetch that reaches the server.
 */
const toolPrograms = (agent: AgentSetup, toolToken: string, fetch: typeof globalThis.fetch) =>
  Object.entries(agent.mcpServers).flatMap(([server, definition]) => {
    const make = programs[programOf(definition) ?? ""];
    if (make === undefined || definition.type !== "local") return [];
    const variables = Object.fromEntries(
      Object.entries(definition.environment ?? {}).map(([name, value]) => [
        name,
        value.replaceAll(TOOL_TOKEN_PLACEHOLDER, toolToken),
      ]),
    );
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

/**
 * The execution's OpenCode inside this Durable Object, on its own SQLite, which starts empty: a run
 * cut short ends interrupted and never resumes, as in a container. `fetch` reaches the server.
 */
export const startInProcess = (
  storage: DurableObjectStorage,
  request: ExecutionRequest,
  agent: AgentSetup,
  fetch: typeof globalThis.fetch,
) =>
  Effect.gen(function* () {
    yield* Effect.promise(() => storage.deleteAll());
    // Added first, so it runs last: once OpenCode has closed, its transcript leaves with it.
    yield* Effect.addFinalizer(() => Effect.promise(() => storage.deleteAll()));
    // OpenCode reads the provider's key from its variable, as in a container.
    process.env[agent.provider.keyEnv] = Redacted.value(request.providerKey);
    const plugin = t45Plugin(agent, toolPrograms(agent, Redacted.value(request.toolToken), fetch));
    // The SDK's declarations import their siblings without extensions, which NodeNext can't follow.
    const opencode: OpencodeClient = yield* (
      OpenCodeWorkerd.create({
        storage,
        config: CONFIG,
        models: MODELS,
        plugins: [plugin],
      }) as Effect.Effect<OpencodeClient, Error, Scope.Scope>
    ).pipe(Effect.mapError((cause) => new SandboxError({ operation: "boot", cause })));
    return {
      opencode,
      write: () =>
        Effect.fail(
          new SandboxError({ operation: "write", cause: "An in-process run has no files." }),
        ),
      save: Effect.succeed(new Uint8Array()),
    } satisfies Sandbox;
  });
