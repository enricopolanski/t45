import * as Schema from "effect/Schema";

import * as Core from "../core.ts";

class Pending extends Core.State<Pending>()("Pending", {}) {}
class Checking extends Core.State<Checking>()("Checking", {}) {}
class Verified extends Core.State<Verified>()("Verified", { email: Schema.String }) {}
class Rejected extends Core.State<Rejected>()("Rejected", { reason: Schema.String }) {}

class Verification extends Core.State<Verification>()(
  "Verification",
  {},
  {
    states: [Pending, Checking, Verified, Rejected],
    initial: Pending,
    onDone: [Verified, Rejected],
  },
) {}

export class CreatingAccount extends Core.State<CreatingAccount>()("CreatingAccount", {
  email: Schema.String,
}) {}
export class Completed extends Core.State<Completed>()("Completed", { email: Schema.String }) {}
export class Cancelled extends Core.State<Cancelled>()("Cancelled", { reason: Schema.String }) {}

class OnboardingState extends Core.State<OnboardingState>()(
  "OnboardingState",
  {},
  {
    states: [Verification, CreatingAccount, Completed, Cancelled],
    initial: Verification,
  },
) {}

class Onboarding extends Core.Program<Onboarding>()("Onboarding", {
  incoming: Core.MessageGroup.make(
    Core.Message.make("START"),
    Core.Message.make("VERIFY", { payload: Schema.String }),
    Core.Message.make("REJECT", { payload: Schema.String }),
    Core.Message.make("ACCOUNT_CREATED"),
  ),
  onDone: [Completed, Cancelled],
}) {}

const chart = Onboarding.statechart({
  state: OnboardingState,
  transitions: [
    Core.transition({ from: Pending, tag: "START", to: Checking }),
    Core.transition({ from: Checking, tag: "VERIFY", to: Verified }),
    Core.transition({ from: Checking, tag: "REJECT", to: Rejected }),
    Core.transition({ from: Verification, onDone: Verified, to: CreatingAccount }),
    Core.transition({ from: Verification, onDone: Rejected, to: Cancelled }),
    Core.transition({ from: CreatingAccount, tag: "ACCOUNT_CREATED", to: Completed }),
  ],
});

export const onboarding = chart.implement({
  reducers: {
    START: () => new Checking(),
    VERIFY: ({ payload: email }) => new Verified({ email }),
    REJECT: ({ payload: reason }) => new Rejected({ reason }),
    Verification: {
      onDone: {
        Verified: ({ state }) => new CreatingAccount({ email: state.email }),
        Rejected: ({ state }) => new Cancelled({ reason: state.reason }),
      },
    },
    ACCOUNT_CREATED: ({ state }) => new Completed({ email: state.email }),
  },
});
