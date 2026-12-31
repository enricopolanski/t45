import * as Schema from "effect/Schema";

import * as Core from "../../core.ts";

export class AuditLog extends Core.Capability<AuditLog>()(
  "@t45/execution-engine/examples/xstate-examples/review-audit/AuditLog",
  {
    needs: [],
    tools: { record: { input: Schema.String, output: Schema.Void, error: Schema.Never } },
  },
) {}
class Pending extends Core.State<Pending>()("pending", {}) {}
class Approved extends Core.State<Approved>()("approved", { reviewer: Schema.String }) {}
export class Recorded extends Core.State<Recorded>()("recorded", { reviewer: Schema.String }) {}
class NotRecorded extends Core.State<NotRecorded>()("notRecorded", { reviewer: Schema.String }) {}

class ReviewAuditState extends Core.State<ReviewAuditState>()(
  "ReviewAuditState",
  {},
  { states: [Pending, Approved, Recorded, NotRecorded], initial: Pending },
) {}

class Audit extends Core.Program<Audit>()("Audit", { input: Approved }) {}

const audit = Audit.implement({
  capabilities: [AuditLog],
  run: ({ input }) => AuditLog.use((log) => log.record(input.reviewer)),
});

class ReviewAudit extends Core.Actor<ReviewAudit>()("ReviewAudit", {
  incoming: Core.MessageGroup.make(
    Core.Message.make("APPROVE", { payload: { reviewer: Schema.String } }),
  ),
}) {}

const chart = ReviewAudit.statechart({
  state: ReviewAuditState,
  transitions: [
    Core.transition({ from: Pending, tag: "APPROVE", to: Approved, triggers: Audit }),
    Core.transition({ from: Approved, when: Audit.Ended, to: Recorded }),
    Core.transition({ from: Approved, when: Audit.Stopped, to: NotRecorded }),
  ],
});

export const initial = new Pending();
export const machine = chart.implement({
  reducers: {
    APPROVE: ({ payload }) => new Approved(payload),
    Audit: {
      Ended: ({ state: { reviewer } }) => new Recorded({ reviewer }),
      Stopped: ({ state: { reviewer } }) => new NotRecorded({ reviewer }),
    },
  },
  programs: { Audit: audit },
});
