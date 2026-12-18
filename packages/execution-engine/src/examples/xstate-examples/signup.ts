import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as Core from "../../core.ts";

const Role = Schema.Literals(["developer", "manager", "designer", ""]);
const fields = {
  email: Schema.String,
  password: Schema.String,
  role: Role,
  name: Schema.String,
  attempts: Schema.Number,
  error: Schema.NullOr(Schema.String),
};

function form({ email, password, role, name, attempts, error }: Schema.Struct.Type<typeof fields>) {
  return { email, password, role, name, attempts, error };
}

function submit(state: Confirm | SubmitFailed) {
  return new Submitting({ ...form(state), attempts: state.attempts + 1, error: null });
}
class Account extends Core.State<Account>()("account", fields) {}
class Profile extends Core.State<Profile>()("profile", fields) {}
class Confirm extends Core.State<Confirm>()("confirm", fields) {}
class Submitting extends Core.State<Submitting>()("submitting", fields) {}
export class SubmitFailed extends Core.State<SubmitFailed>()("submitFailed", fields) {}
export class Done extends Core.State<Done>()("done", fields) {}

class SignupState extends Core.State<SignupState>()(
  "SignupState",
  {},
  { states: [Account, Profile, Confirm, Submitting, SubmitFailed, Done], initial: Account },
) {}

class CreateAccount extends Core.Program<CreateAccount>()("CreateAccount", {
  input: Submitting,
}) {}

class Signup extends Core.Actor<Signup>()("Signup", {
  incoming: Core.MessageGroup.make(
    Core.Message.make("setEmail", { payload: { value: Schema.String } }),
    Core.Message.make("setPassword", { payload: { value: Schema.String } }),
    Core.Message.make("setName", { payload: { value: Schema.String } }),
    Core.Message.make("setRole", { payload: { value: Role } }),
    Core.Message.make("next"),
    Core.Message.make("back"),
    Core.Message.make("submit"),
    Core.Message.make("retry"),
  ),
}) {}

const chart = Signup.statechart({
  state: SignupState,
  transitions: [
    Core.transition({ from: Account, tag: "setEmail", to: Account }),
    Core.transition({ from: Account, tag: "setPassword", to: Account }),
    Core.transition({ from: Account, tag: "next", to: [Account, Profile] }),
    Core.transition({ from: Profile, tag: "next", to: [Profile, Confirm] }),
    Core.transition({ from: Profile, tag: "setName", to: Profile }),
    Core.transition({ from: Profile, tag: "setRole", to: Profile }),
    Core.transition({ from: Profile, tag: "back", to: Account }),
    Core.transition({ from: Confirm, tag: "back", to: Profile }),
    Core.transition({ from: SubmitFailed, tag: "back", to: Confirm }),
    Core.transition({ from: Confirm, tag: "submit", to: Submitting, triggers: CreateAccount }),
    Core.transition({ from: Submitting, when: CreateAccount.Ended, to: Done }),
    Core.transition({ from: Submitting, when: CreateAccount.Stopped, to: SubmitFailed }),
    Core.transition({
      from: SubmitFailed,
      tag: "retry",
      to: Submitting,
      triggers: CreateAccount,
    }),
  ],
});

export const initial = new Account({
  email: "",
  password: "",
  name: "",
  role: "",
  attempts: 0,
  error: null,
});
export const machine = chart.implement({
  reducers: {
    setEmail: ({ state, payload }) => new Account({ ...state, email: payload.value }),
    setPassword: ({ state, payload }) => new Account({ ...state, password: payload.value }),
    setName: ({ state, payload }) => new Profile({ ...state, name: payload.value }),
    setRole: ({ state, payload }) => new Profile({ ...state, role: payload.value }),
    next: ({ state }) => {
      if (state._tag === "account")
        return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(state.email) && state.password.length >= 8
          ? new Profile(form(state))
          : state;
      return state.name.trim().length >= 2 && state.role ? new Confirm(form(state)) : state;
    },
    back: ({ state }) => {
      switch (state._tag) {
        case "profile":
          return new Account(form(state));
        case "confirm":
          return new Profile(form(state));
        case "submitFailed":
          return new Confirm(form(state));
      }
    },
    submit: ({ state }) => submit(state),
    retry: ({ state }) => submit(state),
    CreateAccount: {
      Ended: ({ state }) => new Done(form(state)),
      Stopped: ({ state, payload }) =>
        new SubmitFailed({
          ...form(state),
          error: payload._tag === "Failed" ? payload.error : payload._tag,
        }),
    },
  },
  programs: {
    CreateAccount: ({ input }) =>
      Effect.andThen(
        Effect.sleep(900),
        input.attempts === 1
          ? Effect.fail("The signup service is temporarily unavailable.")
          : Effect.void,
      ),
  },
});
