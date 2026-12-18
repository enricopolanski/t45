import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as Core from "../../core.ts";

export const Order = Schema.Struct({
  id: Schema.String,
  item: Schema.String,
  quantity: Schema.Number,
});
export class Starting extends Core.State<Starting>()("starting", { order: Order }) {}
class Provisioning extends Core.State<Provisioning>()("provisioning", { order: Order }) {}
class RequestingCatalogFix extends Core.State<RequestingCatalogFix>()("requestingCatalogFix", {
  id: Schema.String,
}) {}
class RequestingQuantityFix extends Core.State<RequestingQuantityFix>()("requestingQuantityFix", {
  id: Schema.String,
}) {}
export class Provisioned extends Core.State<Provisioned>()("provisioned", { id: Schema.String }) {}
export class Failed extends Core.State<Failed>()("failed", {
  id: Schema.String,
  problem: Schema.String,
}) {}

class ProvisionState extends Core.State<ProvisionState>()(
  "ProvisionState",
  {},
  {
    states: [
      Starting,
      Provisioning,
      RequestingCatalogFix,
      RequestingQuantityFix,
      Provisioned,
      Failed,
    ],
    initial: Starting,
  },
) {}

class ProvisionOrder extends Core.Program<ProvisionOrder>()("ProvisionOrder", {
  input: Provisioning,
  outgoing: Core.MessageGroup.make(
    Core.Message.make("provisioned"),
    Core.Message.make("missingItem"),
    Core.Message.make("invalidQuantity"),
  ),
}) {}

class Provision extends Core.Actor<Provision>()("Provision", {
  incoming: Core.MessageGroup.make(
    Core.Message.make("catalogTicket"),
    Core.Message.make("correctQuantity"),
  ),
}) {}

const chart = Provision.statechart({
  state: ProvisionState,
  start: "begin",
  transitions: [
    Core.transition({ from: Starting, tag: "begin", to: Provisioning, triggers: ProvisionOrder }),
    Core.transition({ from: Provisioning, tag: "provisioned", to: Provisioned }),
    Core.transition({ from: Provisioning, tag: "missingItem", to: RequestingCatalogFix }),
    Core.transition({ from: Provisioning, tag: "invalidQuantity", to: RequestingQuantityFix }),
    Core.transition({ from: Provisioning, when: ProvisionOrder.Stopped, to: Failed }),
    Core.transition({ from: RequestingCatalogFix, tag: "catalogTicket", to: Failed, after: 0 }),
    Core.transition({ from: RequestingQuantityFix, tag: "correctQuantity", to: Failed, after: 0 }),
  ],
});

export const initial = new Starting({ order: { id: "A", item: "", quantity: 1 } });
export const machine = chart.implement({
  reducers: {
    begin: ({ state }) => new Provisioning({ order: state.order }),
    provisioned: ({ state }) => new Provisioned({ id: state.order.id }),
    missingItem: ({ state }) => new RequestingCatalogFix({ id: state.order.id }),
    invalidQuantity: ({ state }) => new RequestingQuantityFix({ id: state.order.id }),
    ProvisionOrder: {
      Stopped: ({ state, payload }) =>
        new Failed({
          id: state.order.id,
          problem: payload._tag === "Failed" ? payload.error : payload._tag,
        }),
    },
    catalogTicket: ({ state }) => new Failed({ id: state.id, problem: "MissingItem" }),
    correctQuantity: ({ state }) => new Failed({ id: state.id, problem: "InvalidQuantity" }),
  },
  programs: {
    ProvisionOrder: ({ input: { order }, emit }) =>
      Effect.gen(function* () {
        yield* Effect.sleep(200);
        if (!order.item) return yield* emit.missingItem();
        if (order.quantity <= 0) return yield* emit.invalidQuantity();
        yield* emit.provisioned();
      }),
  },
});
