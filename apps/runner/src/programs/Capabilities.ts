import type { SessionMessage } from "@opencode/schema/session-message";
import { Collections } from "@t45/charts/capabilities/Collections";
import { OpenCode } from "@t45/charts/capabilities/OpenCode";
import { Scripts } from "@t45/charts/capabilities/Scripts";
import { isKeyRefusal } from "@t45/contracts/models/Provider";
import type {
  CapabilityAnswer,
  CapabilityCall,
  CapabilitySettings,
  ExecutionFailed,
  ExecutionUpdate,
  StuckPage,
} from "@t45/contracts/resources/Runner";
import type { Need, Tools, ToolsOf } from "@t45/execution-engine/core";
import { makeTools } from "@t45/execution-engine/guest";
import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import type { Machine } from "./Place.ts";

export type CapabilityRun = {
  readonly settings: CapabilitySettings | null;
  readonly machine: Machine | undefined;
  readonly update: (update: ExecutionUpdate | StuckPage) => Effect.Effect<void>;
  /** Has the T45 server do the work of a tool. */
  readonly ask: (
    call: Pick<CapabilityCall, "capability" | "tool" | "input">,
  ) => Effect.Effect<CapabilityAnswer>;
  /** The machine died, and why: the run is Lost. */
  readonly lose: (reason: string) => Effect.Effect<never>;
};

/** The runner's half of a capability: it does the work, and holds what the program must not see. */
export type Implementation = {
  readonly capability: {
    readonly key: string;
    readonly needs: readonly Need[];
    readonly tools: Tools;
  };
  /** Lives as long as the run. */
  readonly make: (
    run: CapabilityRun,
  ) => Effect.Effect<
    { readonly [tool: string]: (input: never) => Effect.Effect<unknown, unknown> },
    never,
    Scope.Scope
  >;
};

export const implementationOf = <T extends Tools>(
  capability: Implementation["capability"] & { readonly tools: T },
  make: (run: CapabilityRun) => Effect.Effect<ToolsOf<T>, never, Scope.Scope>,
): Implementation => ({ capability, make });

const orLose =
  (lose: CapabilityRun["lose"]) =>
  ({ reason, isSandboxGone }: ExecutionFailed) =>
    isSandboxGone === true ? lose(reason) : Effect.fail(reason);

// Each script and each turn takes a sandbox of its own, so a run has one at a time.
const scripts = implementationOf(Scripts, ({ settings, machine, lose }) =>
  Effect.map(Semaphore.make(1), (sandbox) => ({
    run: () =>
      settings?._tag === "Scripts" && machine !== undefined
        ? machine
            .runScript(settings.request)
            .pipe(Effect.catchTags({ ExecutionFailed: orLose(lose) }), sandbox.withPermit)
        : Effect.fail("The run has no script."),
  })),
);

const openCode = implementationOf(OpenCode, ({ settings, machine, update, lose }) =>
  Effect.map(Semaphore.make(1), (sandbox) => ({
    runTurn: () =>
      Effect.gen(function* () {
        if (settings?._tag !== "OpenCode" || machine?.execute === undefined)
          return yield* Effect.fail("The run has no agent.");
        const { request, canChangeKey } = settings;
        const inputs = new Set<string>(request.messages.map(({ id }) => id));
        // A resumed session reads its earlier turns again, with the keys refused in them.
        let hasTurnStarted = false;
        let last: SessionMessage.Assistant | undefined;
        let answer: "ended" | "failed" | "keyRefused" = "failed";
        // To the end of the stream, not to `finished`: only then is the sandbox gone, and the next
        // turn's has the same name.
        yield* machine.execute(request).pipe(
          Stream.runForEach((event) => {
            if (event._tag === "messages" && event.sessionId === request.rootId) {
              for (const message of event.messages) {
                if (inputs.has(message.id)) hasTurnStarted = true;
                else if (hasTurnStarted && message.type === "assistant") last = message;
              }
            }
            if (event._tag !== "finished") return update(event);
            if (event.outcome === null) answer = "ended";
            else if (canChangeKey && last?.error !== undefined && isKeyRefusal(last.error)) {
              answer = "keyRefused";
              // The next turn starts from the disk this one started from.
              return Effect.void;
            }
            return update(event);
          }),
          Effect.catchTags({ ExecutionFailed: orLose(lose) }),
        );
        return answer;
      }).pipe(sandbox.withPermit),
  })),
);

/** The records are the server's, and so is who may see and change them. */
const collections: Implementation = {
  capability: Collections,
  make: ({ ask }) =>
    Effect.succeed(
      makeTools(Collections.tools, (tool, input) =>
        ask({ capability: Collections.key, tool, input }),
      ),
    ),
};

export const implementations: readonly Implementation[] = [scripts, openCode, collections];
