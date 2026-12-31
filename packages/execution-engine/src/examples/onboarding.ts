import * as Schema from "effect/Schema";

import * as Core from "../core.ts";

class Pending extends Core.State<Pending>()("Pending", {}) {}
class Checking extends Core.State<Checking>()("Checking", {}) {}

class Verification extends Core.State<Verification>()(
  "Verification",
  {},
  {
    states: [Pending, Checking],
    initial: Pending,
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

class Onboarding extends Core.Actor<Onboarding>()("Onboarding", {
  incoming: Core.MessageGroup.make(
    Core.Message.make("START"),
    Core.Message.make("VERIFY", { payload: Schema.String }),
    Core.Message.make("REJECT", { payload: Schema.String }),
    Core.Message.make("ACCOUNT_CREATED"),
  ),
}) {}

const chart = Onboarding.statechart({
  state: OnboardingState,
  transitions: [
    Core.transition({ from: Pending, tag: "START", to: Checking }),
    Core.transition({ from: Checking, tag: "VERIFY", to: CreatingAccount }),
    Core.transition({ from: Checking, tag: "REJECT", to: Cancelled }),
    Core.transition({ from: CreatingAccount, tag: "ACCOUNT_CREATED", to: Completed }),
  ],
});

export const onboarding = chart.implement({
  reducers: {
    START: () => new Checking(),
    VERIFY: ({ payload: email }) => new CreatingAccount({ email }),
    REJECT: ({ payload: reason }) => new Cancelled({ reason }),
    ACCOUNT_CREATED: ({ state }) => new Completed({ email: state.email }),
  },
});
