import * as Schema from "effect/Schema";

import * as Core from "../../core.ts";

// A tenant reports a repair. Dana finds out how urgent it is, the technician estimates the cost,
// and the cost says who has to agree. The tenant can cancel until the repair starts.

export class TakingTheCall extends Core.State<TakingTheCall>()("TakingTheCall", {}) {}
export class HandedToEmergencyService extends Core.State<HandedToEmergencyService>()(
  "HandedToEmergencyService",
  {},
) {}
export class PlumberComesNextWorkingDay extends Core.State<PlumberComesNextWorkingDay>()(
  "PlumberComesNextWorkingDay",
  {},
) {}
export class PlumberComesWithinTwoHours extends Core.State<PlumberComesWithinTwoHours>()(
  "PlumberComesWithinTwoHours",
  {},
) {}
export class TechnicianComesWithinFiveWorkingDays extends Core.State<TechnicianComesWithinFiveWorkingDays>()(
  "TechnicianComesWithinFiveWorkingDays",
  {},
) {}
export class LookingAtDamage extends Core.State<LookingAtDamage>()("LookingAtDamage", {}) {}
const cost = { euros: Schema.Number };
export class ManagerDecidesSameDay extends Core.State<ManagerDecidesSameDay>()(
  "ManagerDecidesSameDay",
  cost,
) {}
export class OwnerDecidesInWriting extends Core.State<OwnerDecidesInWriting>()(
  "OwnerDecidesInWriting",
  cost,
) {}
export class Repairing extends Core.State<Repairing>()("Repairing", {}) {}
const reason = { why: Schema.String };
export class DanaExplainsWhy extends Core.State<DanaExplainsWhy>()("DanaExplainsWhy", reason) {}
export class ClosedWithoutRepair extends Core.State<ClosedWithoutRepair>()(
  "ClosedWithoutRepair",
  reason,
) {}
export class Repaired extends Core.State<Repaired>()("Repaired", {}) {}

class RepairRequestState extends Core.State<RepairRequestState>()(
  "RepairRequestState",
  {},
  {
    states: [
      TakingTheCall,
      HandedToEmergencyService,
      PlumberComesNextWorkingDay,
      PlumberComesWithinTwoHours,
      TechnicianComesWithinFiveWorkingDays,
      LookingAtDamage,
      ManagerDecidesSameDay,
      OwnerDecidesInWriting,
      Repairing,
      DanaExplainsWhy,
      ClosedWithoutRepair,
      Repaired,
    ],
    initial: TakingTheCall,
  },
) {}

export class RepairRequest extends Core.Actor<RepairRequest>()("RepairRequest", {
  incoming: Core.MessageGroup.make(
    // Dana asks the second and the third question only if she has to.
    Core.Message.make("REPAIR_REPORTED", {
      payload: {
        smellsGas: Schema.Boolean,
        isWaterRunning: Schema.optional(Schema.Boolean),
        canShutWaterOff: Schema.optional(Schema.Boolean),
      },
    }),
    Core.Message.make("TECHNICIAN_ARRIVED"),
    Core.Message.make("COST_ESTIMATED", { payload: cost }),
    Core.Message.make("YES"),
    Core.Message.make("YES_IN_WRITING"),
    Core.Message.make("NO", { payload: reason }),
    Core.Message.make("TENANT_WAS_TOLD"),
    Core.Message.make("TENANT_CANCELS"),
    Core.Message.make("REPAIR_FINISHED"),
  ),
}) {}

const chart = RepairRequest.statechart({
  state: RepairRequestState,
  transitions: [
    Core.transition({
      from: TakingTheCall,
      tag: "REPAIR_REPORTED",
      to: [
        HandedToEmergencyService,
        PlumberComesNextWorkingDay,
        PlumberComesWithinTwoHours,
        TechnicianComesWithinFiveWorkingDays,
      ],
      description: {
        HandedToEmergencyService: { "Does the tenant smell gas?": "yes" },
        PlumberComesNextWorkingDay: {
          "Does the tenant smell gas?": "no",
          "Is water running where it shouldn't?": "yes",
          "Can the tenant shut the water off?": "yes",
        },
        PlumberComesWithinTwoHours: {
          "Does the tenant smell gas?": "no",
          "Is water running where it shouldn't?": "yes",
          "Can the tenant shut the water off?": "no",
        },
        TechnicianComesWithinFiveWorkingDays: {
          "Does the tenant smell gas?": "no",
          "Is water running where it shouldn't?": "no",
        },
      },
    }),
    Core.transition({
      from: PlumberComesNextWorkingDay,
      tag: "TECHNICIAN_ARRIVED",
      to: LookingAtDamage,
    }),
    Core.transition({
      from: PlumberComesWithinTwoHours,
      tag: "TECHNICIAN_ARRIVED",
      to: LookingAtDamage,
    }),
    Core.transition({
      from: TechnicianComesWithinFiveWorkingDays,
      tag: "TECHNICIAN_ARRIVED",
      to: LookingAtDamage,
    }),
    Core.transition({
      from: LookingAtDamage,
      tag: "COST_ESTIMATED",
      to: [Repairing, ManagerDecidesSameDay, OwnerDecidesInWriting],
      description: {
        Repairing: { "How much does it cost?": "under 100 euros" },
        ManagerDecidesSameDay: { "How much does it cost?": "100 up to 1,000 euros" },
        OwnerDecidesInWriting: { "How much does it cost?": "more than 1,000 euros" },
      },
    }),
    Core.transition({ from: ManagerDecidesSameDay, tag: "YES", to: Repairing }),
    Core.transition({ from: ManagerDecidesSameDay, tag: "NO", to: DanaExplainsWhy }),
    Core.transition({ from: OwnerDecidesInWriting, tag: "YES_IN_WRITING", to: Repairing }),
    Core.transition({ from: OwnerDecidesInWriting, tag: "NO", to: DanaExplainsWhy }),
    Core.transition({ from: DanaExplainsWhy, tag: "TENANT_WAS_TOLD", to: ClosedWithoutRepair }),
    Core.transition({ from: Repairing, tag: "REPAIR_FINISHED", to: Repaired }),
    // Until the repair starts, one phone call is enough.
    ...(
      [
        PlumberComesNextWorkingDay,
        PlumberComesWithinTwoHours,
        TechnicianComesWithinFiveWorkingDays,
        LookingAtDamage,
        ManagerDecidesSameDay,
        OwnerDecidesInWriting,
      ] as const
    ).map((from) => Core.transition({ from, tag: "TENANT_CANCELS", to: ClosedWithoutRepair })),
  ],
});

export const initial = new TakingTheCall();
export const machine = chart.implement({
  reducers: {
    REPAIR_REPORTED: ({ payload }) => {
      if (payload.smellsGas) return new HandedToEmergencyService();
      if (payload.isWaterRunning === true)
        return payload.canShutWaterOff === true
          ? new PlumberComesNextWorkingDay()
          : new PlumberComesWithinTwoHours();
      return new TechnicianComesWithinFiveWorkingDays();
    },
    TECHNICIAN_ARRIVED: () => new LookingAtDamage(),
    COST_ESTIMATED: ({ payload }) => {
      if (payload.euros < 100) return new Repairing();
      return payload.euros <= 1000
        ? new ManagerDecidesSameDay(payload)
        : new OwnerDecidesInWriting(payload);
    },
    YES: () => new Repairing(),
    YES_IN_WRITING: () => new Repairing(),
    NO: ({ payload }) => new DanaExplainsWhy(payload),
    TENANT_WAS_TOLD: ({ state: { why } }) => new ClosedWithoutRepair({ why }),
    TENANT_CANCELS: () => new ClosedWithoutRepair({ why: "The tenant cancelled" }),
    REPAIR_FINISHED: () => new Repaired(),
  },
});
