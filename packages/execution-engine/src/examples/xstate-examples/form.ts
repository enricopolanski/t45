import * as Schema from "effect/Schema";

import * as Core from "../../core.ts";

const fields = { name: Schema.String, email: Schema.String, error: Schema.String };
class Name extends Core.State<Name>()("name", fields) {}
class Email extends Core.State<Email>()("email", fields) {}
class Review extends Core.State<Review>()("review", fields) {}
class Done extends Core.State<Done>()("done", fields) {}

class FormState extends Core.State<FormState>()(
  "FormState",
  {},
  { states: [Name, Email, Review, Done], initial: Name },
) {}

class Form extends Core.Program<Form>()("Form", {
  incoming: Core.MessageGroup.make(
    Core.Message.make("FILL", { payload: { value: Schema.String } }),
    Core.Message.make("NEXT"),
    Core.Message.make("BACK"),
  ),
}) {}

const chart = Form.statechart({
  state: FormState,
  transitions: [
    Core.transition({ from: Name, tag: "FILL", to: Name }),
    Core.transition({ from: Email, tag: "FILL", to: Email }),
    Core.transition({ from: Name, tag: "NEXT", to: [Name, Email] }),
    Core.transition({ from: Email, tag: "NEXT", to: [Email, Review] }),
    Core.transition({ from: Review, tag: "NEXT", to: Done }),
    Core.transition({ from: Review, tag: "BACK", to: Email }),
    Core.transition({ from: Email, tag: "BACK", to: Name }),
  ],
});

export const initial = new Name({ name: "", email: "", error: "" });
export const machine = chart.implement({
  reducers: {
    FILL: ({ state, payload }) => {
      if (payload.value === state[state._tag]) return state;
      return state._tag === "name"
        ? new Name({ ...state, name: payload.value, error: "" })
        : new Email({ ...state, email: payload.value, error: "" });
    },
    NEXT: ({ state }) => {
      const { name, email } = state;
      const data = { name, email, error: "" };
      switch (state._tag) {
        case "name":
          return name.trim() ? new Email(data) : new Name({ ...data, error: "name is required" });
        case "email":
          return email.includes("@")
            ? new Review(data)
            : new Email({ ...data, error: "email is invalid" });
        case "review":
          return new Done(data);
      }
    },
    BACK: ({ state }) => {
      const { name, email } = state;
      const data = { name, email, error: "" };
      return state._tag === "email" ? new Name(data) : new Email(data);
    },
  },
});
