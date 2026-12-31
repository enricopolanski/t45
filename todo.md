# TODO

## Agent tool files: stop reading `dist/runtime` from `ChatExecutions`

`ChatExecutions` reads `dist/runtime` at construction and dies (`Effect.orDie`) when it's missing. `ChatService` builds it, so every test that builds chats needs a built server: without `dist`, `vp test run src/chats/ChatService.test.ts` fails 13/13 and `src/agent-tools/step-tools.test.ts` fails 2/2. The `test` task hides it with `dependsOn: build:bundle`, which focused `vp test run <files>` skips (missing or stale tools), and `vp pack`'s `clean: true` wipes `dist/client` of a built server running from the same checkout.

- [ ] Add an `AgentToolFiles` Effect service (`Record<path, source>`): the live layer reads `new URL("./runtime/", import.meta.url)`, the test layer provides `{}` or a fixed map.
- [ ] Make `ChatExecutions` depend on it; drop the `import.meta.filename.endsWith(".ts") ? "../../dist/runtime" : "runtime"` branch, which is test-only now that `dev` runs `dist/bin.mjs`.
- [ ] Remove `dependsOn: build:bundle` from the server `test` task.
- [ ] Have `step-tools.test.ts` and `workflow-tools.test.ts` pack the tools into a temp dir themselves (as `scripts/build.test.ts` does) instead of copying the repo's `dist/runtime`; keep testing the built artifact, since the VM has no `node_modules`.
- [ ] Inject only the tools' own files: `chunkFileNames: "runtime/[name]-[hash].mjs"` routes every chunk shared with `bin.ts` into `runtime/`, and the `.mjs` glob ships all of them (today a 994 KB `AgentTools-*.mjs` that `bin.mjs` imports too, on every boot). Use an explicit entry list or a chunk-name function keyed on tool-reachable modules.

## Workflow side effects when replaying inputs

- [ ] Define how to prevent duplicate workflow actions when pending inputs are replayed after a new input starts a failed chat, or server startup recovers a running chat. Replacing the generated conversation does not undo committed workflow changes, and new tool-call IDs can bypass the existing receipt ledger. Workflow assistant writes now deduplicate a repeated request ID transactionally; a replay where the agent chooses new IDs, and step receipts keyed by native call IDs, still need a policy.

## Access tokens

- [ ] Improve how a new token is handed over. It shows once, as a small line above the Access tokens table, and is easy to miss: in the first real try the person opened the record looking for it and pasted the Token hash instead, which is also 43 characters and can't sign in.

## Anthropic model list: failed connections

- [ ] Find out why the server's request to `https://api.anthropic.com/v1/models` sometimes fails with `fetch failed` / `AggregateError` from `internalConnectMultiple`, often on the first request after a server start. Seen in dev on WSL, where `curl -6` to api.anthropic.com fails while IPv4 connects in about 20 ms, so Node's address-family fallback is the first suspect. Until then, a failed fetch only leaves the Anthropic models out of the agent editor, for the 5 minutes the model list is cached.

## Real-VM verification

- [ ] Exercise the workflow assistant inside a real microVM on a machine with KVM: confirm that the MCP process runs in `/work`, a reply written through `sandbox.write` wakes its filesystem watcher, and all five operations return confirmed results. Local bundled-tool checks do not verify guest filesystem notifications.
- [ ] Use the seeded Workflow designer in a real conversation to produce and save a blueprint; the seed, shared schemas and packaged tools have been checked separately.

## Data types

- [ ] More precise types for data. Today "a list of articles" is also fulfilled by an empty list, and a price can be negative.
  - Lists and texts that can't be empty.
  - Numbers that are positive, whole and so on.

## Programs instead of agents

An idea to work out, not a decided design. To the engine an agent is already just one implementation of a program: a chart sees only its input, its messages and how it stopped. In the rest of T45, people build automations from agents, and only people and agents have an id and a role of their own.

What the design already says: a program is an actor, and an actor declares from whom it accepts messages ([execution engine](docs/planning/execution-engine.md), Charts and programs, 2 and 7), and whoever acts in T45 does so with their own id and role, never on someone's behalf ([actors](docs/planning/actor-implementation.md)). What it doesn't say: that a program is such an actor. The execution engine leaves permissions out, and its history records a command's sender as a run's id or as `outside`, not who it was.

- [ ] Automations are built from programs. An agent is one kind, with its instructions, model, skills and tools as settings; a script is another. Existing agents carry over as programs of that kind.
- [ ] A saved program is an actor with its own id and role, under the same rules as people. A run's id only says which execution it was, and grants nothing.
- [ ] The history names the program that did something, and the automation run it was part of.
- [ ] Decide who grants a program its role, since its code can be uploaded. Proposal: an admin does, and a new program starts without access.
- [ ] Decide what stays an agent's alone. Proposal: chatting with people, on the Chat page and when mentioned.
- [ ] Once decided, write it into the execution engine's design, which says that permissions aren't part of it.

Other unresolved investigations and product questions are consolidated in [cleanup.md](docs/planning/cleanup.md).
