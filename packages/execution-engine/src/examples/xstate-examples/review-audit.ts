import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as Core from "../../core.ts";

export class AuditLog extends Context.Service<
  AuditLog,
  { record: (reviewer: string) => Effect.Effect<void> }
>()("@t45/execution-engine/examples/xstate-examples/review-audit/AuditLog") {}
class Pending extends Core.State<Pending>()("pending", {}) {}
class Approved extends Core.State<Approved>()("approved", { reviewer: Schema.String }) {}

class ReviewAuditState extends Core.State<ReviewAuditState>()(
  "ReviewAuditState",
  {},
  { states: [Pending, Approved], initial: Pending },
) {}

class Audit extends Core.Program<Audit>()("Audit", { input: Approved }) {}

class ReviewAudit extends Core.Program<ReviewAudit>()("ReviewAudit", {
  incoming: Core.MessageGroup.make(
    Core.Message.make("APPROVE", { payload: { reviewer: Schema.String } }),
  ),
}) {}

const chart = ReviewAudit.statechart({
  state: ReviewAuditState,
  transitions: [Core.transition({ from: Pending, tag: "APPROVE", to: Approved, triggers: Audit })],
});

export const initial = new Pending();
export const machine = chart.implement({
  reducers: {
    APPROVE: ({ payload }) => new Approved(payload),
  },
  programs: { Audit: ({ input }) => AuditLog.use((log) => log.record(input.reviewer)) },
});
