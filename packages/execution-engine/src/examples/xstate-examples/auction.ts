import * as Schema from "effect/Schema";

import * as Core from "../../core.ts";

const Bid = Schema.Struct({ bidder: Schema.String, amount: Schema.Number });
class Open extends Core.State<Open>()("open", { lot: Schema.String, bids: Schema.Array(Bid) }) {}
class Closed extends Core.State<Closed>()("closed", {
  lot: Schema.String,
  bidCount: Schema.Number,
  winner: Schema.NullOr(Bid),
}) {}

class AuctionState extends Core.State<AuctionState>()(
  "AuctionState",
  {},
  { states: [Open, Closed], initial: Open },
) {}

class Auction extends Core.Program<Auction>()("Auction", {
  incoming: Core.MessageGroup.make(
    Core.Message.make("bid", { payload: Bid }),
    Core.Message.make("biddingWindow"),
  ),
  onDone: [Closed],
}) {}

const chart = Auction.statechart({
  state: AuctionState,
  transitions: [
    Core.transition({ from: Open, tag: "bid", to: Open }),
    Core.transition({ from: Open, tag: "biddingWindow", to: Closed, after: 2000 }),
  ],
});

export const initial = new Open({ lot: "A", bids: [] });
export const machine = chart.implement({
  reducers: {
    bid: ({ state, payload }) =>
      payload.amount > (state.bids.at(-1)?.amount ?? 0)
        ? new Open({ lot: state.lot, bids: [...state.bids, payload] })
        : state,
    biddingWindow: ({ state }) =>
      new Closed({
        lot: state.lot,
        bidCount: state.bids.length,
        winner: state.bids.at(-1) ?? null,
      }),
  },
});
