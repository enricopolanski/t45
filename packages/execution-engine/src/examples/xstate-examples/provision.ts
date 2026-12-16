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
  onDone: [Provisioned, RequestingCatalogFix, RequestingQuantityFix],
}) {}

const provision = Core.invoke(ProvisionOrder, {
  onDone: {
    provisioned: Provisioned,
    requestingCatalogFix: RequestingCatalogFix,
    requestingQuantityFix: RequestingQuantityFix,
  },
});

class Provision extends Core.Program<Provision>()("Provision", {
  incoming: Core.MessageGroup.make(
    Core.Message.make("catalogTicket"),
    Core.Message.make("correctQuantity"),
  ),
  onDone: [Provisioned, Failed],
}) {}

const chart = Provision.statechart({
  state: ProvisionState,
  start: "begin",
  transitions: [
    Core.transition({ from: Starting, tag: "begin", to: Provisioning, triggers: provision }),
    Core.transition({ from: RequestingCatalogFix, tag: "catalogTicket", to: Failed, after: 0 }),
    Core.transition({ from: RequestingQuantityFix, tag: "correctQuantity", to: Failed, after: 0 }),
  ],
});

export const initial = new Starting({ order: { id: "A", item: "", quantity: 1 } });
export const machine = chart.implement({
  reducers: {
    begin: ({ state }) => new Provisioning({ order: state.order }),
    ProvisionOrder: {
      onDone: {
        provisioned: ({ payload }) => payload,
        requestingCatalogFix: ({ payload }) => payload,
        requestingQuantityFix: ({ payload }) => payload,
      },
    },
    catalogTicket: ({ state }) => new Failed({ id: state.id, problem: "MissingItem" }),
    correctQuantity: ({ state }) => new Failed({ id: state.id, problem: "InvalidQuantity" }),
  },
  programs: {
    ProvisionOrder: ({ input: { order } }) =>
      Effect.gen(function* () {
        yield* Effect.sleep(200);
        const { id } = order;
        if (!order.item) return new RequestingCatalogFix({ id });
        if (order.quantity <= 0) return new RequestingQuantityFix({ id });
        return new Provisioned({ id });
      }),
  },
});
