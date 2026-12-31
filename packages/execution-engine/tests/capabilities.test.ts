import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import * as Core from "../src/core.ts";
import { agent, checkByCode } from "../src/examples/link-check.ts";

it("what an implementation needs is the sum of its capabilities' needs, without running it", () => {
  class Shell extends Core.Capability<Shell>()("@t45/Shell", { needs: ["shell"], tools: {} }) {}
  class Desktop extends Core.Capability<Desktop>()("@t45/Desktop", {
    needs: ["shell", "browser"],
    tools: {},
  }) {}
  class Look extends Core.Program<Look>()("Look", {}) {}
  const implement = <const Listed extends readonly (typeof Shell | typeof Desktop)[]>(
    capabilities: Listed,
  ) => Look.implement({ capabilities, run: () => Effect.die("It never runs.") });

  assert.deepEqual(Core.needsOf(implement([]).capabilities), []);
  assert.deepEqual(Core.needsOf(implement([Shell]).capabilities), ["shell"]);
  assert.deepEqual(Core.needsOf(implement([Shell, Desktop]).capabilities), ["shell", "browser"]);
  assert.deepEqual(Core.needsOf(agent.capabilities), ["browser"]);
  assert.deepEqual(Core.needsOf(checkByCode.capabilities), ["browser"]);
});

it("an instruction must fit the program it's for", () => {
  class Idle extends Core.State<Idle>()("Idle", {}) {}
  class Busy extends Core.State<Busy>()("Busy", {}) {}
  class Root extends Core.State<Root>()("Root", {}, { states: [Idle, Busy], initial: Idle }) {}
  const messages = (...names: readonly string[]) =>
    Core.MessageGroup.make(...names.map((name) => Core.Message.make(name)));
  class Remote extends Core.Program<Remote>()("Remote", {
    incoming: messages("LOOK"),
    outgoing: messages("SEEN"),
  }) {}
  class Stranger extends Core.Program<Stranger>()("Stranger", { incoming: messages("LOOK") }) {}
  class Ask extends Core.Program<Ask>()("Ask", { outgoing: messages("SEEN") }) {}
  class AskMore extends Core.Program<AskMore>()("AskMore", {
    outgoing: messages("SEEN", "HEARD"),
  }) {}
  const implement = (program: typeof Ask | typeof AskMore, instruction: Core.Instruction) =>
    Core.Actor()("Owner", { incoming: messages("OPEN", "GO") })
      .statechart({
        state: Root,
        transitions: [
          Core.transition({ from: Idle, tag: "OPEN", to: Idle, triggers: Remote }),
          Core.transition({ from: Idle, tag: "GO", to: Busy, triggers: program }),
          Core.transition({ from: Idle, when: Remote.Stopped, to: Idle }),
          Core.transition({ from: Busy, when: program.Stopped, to: Idle }),
        ],
      } as never)
      .implement({
        reducers: { Remote: {}, [program.definition.id]: {} },
        programs: { Remote: () => Effect.void, [program.definition.id]: instruction },
      } as never);

  implement(Ask, Core.instruct(Remote, "LOOK"));
  assert.throws(
    () => implement(Ask, Core.instruct(Stranger, "LOOK")),
    '"Ask" instructs "Stranger", which the chart never runs.',
  );
  assert.throws(
    () => implement(Ask, Core.instruct(Remote, "LISTEN")),
    '"Ask" gives "Remote" the message "LISTEN", which it doesn\'t take.',
  );
  assert.throws(
    () => implement(AskMore, Core.instruct(Remote, "LOOK")),
    '"AskMore" declares "HEARD", which "Remote" never sends.',
  );
});
