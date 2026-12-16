import * as Schema from "effect/Schema";

import * as Core from "../../core.ts";

function openTab(tab: Closed["last"] | "advanced", opens: number) {
  if (tab === "general") return new General({ opens });
  if (tab === "appearance") return new Appearance({ opens });
  return new Network({ opens });
}
class General extends Core.State<General>()("general", { opens: Schema.Number }) {}
class Appearance extends Core.State<Appearance>()("appearance", { opens: Schema.Number }) {}
class Network extends Core.State<Network>()("network", { opens: Schema.Number }) {}
class Experiments extends Core.State<Experiments>()("experiments", { opens: Schema.Number }) {}
class Closed extends Core.State<Closed>()("closed", {
  opens: Schema.Number,
  last: Schema.Literals(["general", "appearance", "network", "experiments"]),
}) {}
class Advanced extends Core.State<Advanced>()(
  "advanced",
  {},
  { states: [Network, Experiments], initial: Network },
) {}
class Open extends Core.State<Open>()(
  "open",
  {},
  { states: [General, Appearance, Advanced], initial: General },
) {}
class HistoryState extends Core.State<HistoryState>()(
  "settings",
  {},
  { states: [Closed, Open], initial: Open },
) {}

class History extends Core.Program<History>()("History", {
  incoming: Core.MessageGroup.make(
    Core.Message.make("close"),
    Core.Message.make("open"),
    Core.Message.make("openShallow"),
    Core.Message.make("openDeep"),
    Core.Message.make("selectTab", {
      payload: { tab: Schema.Literals(["general", "appearance", "advanced"]) },
    }),
    Core.Message.make("selectSection", {
      payload: { section: Schema.Literals(["network", "experiments"]) },
    }),
  ),
}) {}

const chart = History.statechart({
  state: HistoryState,
  transitions: [
    Core.transition({ from: General, tag: "close", to: Closed }),
    Core.transition({ from: Appearance, tag: "close", to: Closed }),
    Core.transition({ from: Network, tag: "close", to: Closed }),
    Core.transition({ from: Experiments, tag: "close", to: Closed }),
    Core.transition({ from: Closed, tag: "open", to: General }),
    Core.transition({ from: Closed, tag: "openShallow", to: [General, Appearance, Network] }),
    Core.transition({
      from: Closed,
      tag: "openDeep",
      to: [General, Appearance, Network, Experiments],
    }),
    Core.transition({ from: General, tag: "selectTab", to: [General, Appearance, Network] }),
    Core.transition({ from: Appearance, tag: "selectTab", to: [General, Appearance, Network] }),
    Core.transition({ from: Network, tag: "selectTab", to: [General, Appearance, Network] }),
    Core.transition({ from: Experiments, tag: "selectTab", to: [General, Appearance, Network] }),
    Core.transition({ from: Network, tag: "selectSection", to: [Network, Experiments] }),
    Core.transition({ from: Experiments, tag: "selectSection", to: [Network, Experiments] }),
  ],
});

export const initial = new General({ opens: 2 });
export const machine = chart.implement({
  reducers: {
    close: ({ state }) => new Closed({ last: state._tag, opens: state.opens }),
    open: ({ state }) => new General({ opens: state.opens + 1 }),
    openShallow: ({ state }) => openTab(state.last, state.opens + 1),
    openDeep: ({ state }) =>
      state.last === "experiments"
        ? new Experiments({ opens: state.opens + 1 })
        : openTab(state.last, state.opens + 1),
    selectTab: ({ state, payload }) => openTab(payload.tab, state.opens),
    selectSection: ({ state, payload }) =>
      payload.section === "network"
        ? new Network({ opens: state.opens })
        : new Experiments({ opens: state.opens }),
  },
});
