import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as Core from "../../core.ts";

const Session = Schema.Struct({
  user: Schema.String,
  token: Schema.String,
  expiresAt: Schema.Number,
});
export class Sessions extends Core.Capability<
  Sessions,
  {
    login: (email: string, password: string) => Effect.Effect<typeof Session.Type, string>;
    refresh: (session: typeof Session.Type) => Effect.Effect<typeof Session.Type, string>;
  }
>()("@t45/execution-engine/examples/xstate-examples/authentication/Sessions", { needs: [] }) {}
class LoggedOut extends Core.State<LoggedOut>()("loggedOut", {
  error: Schema.NullOr(Schema.String),
}) {}
class Authenticating extends Core.State<Authenticating>()("authenticating", {
  email: Schema.String,
  password: Schema.String,
}) {}
export class Idle extends Core.State<Idle>()("idle", { session: Session }) {}
class Refreshing extends Core.State<Refreshing>()("refreshing", { session: Session }) {}
export class SessionExpired extends Core.State<SessionExpired>()("sessionExpired", {
  error: Schema.NullOr(Schema.String),
}) {}
class Authenticated extends Core.State<Authenticated>()(
  "authenticated",
  {},
  { states: [Idle, Refreshing], initial: Idle },
) {}
class AuthenticationState extends Core.State<AuthenticationState>()(
  "auth",
  {},
  { states: [LoggedOut, Authenticating, Authenticated, SessionExpired], initial: LoggedOut },
) {}

const newSession = Core.Message.make("newSession", { payload: { session: Session } });

class Authenticate extends Core.Program<Authenticate>()("Authenticate", {
  input: Authenticating,
  outgoing: Core.MessageGroup.make(newSession),
}) {}

const login = Authenticate.implement({
  capabilities: [Sessions],
  run: ({ input, emit }) =>
    Sessions.use((api) => api.login(input.email, input.password)).pipe(
      Effect.flatMap((session) => emit.newSession({ session })),
    ),
});

class RefreshToken extends Core.Program<RefreshToken>()("RefreshToken", {
  input: Refreshing,
  outgoing: Core.MessageGroup.make(newSession),
}) {}

const refresh = RefreshToken.implement({
  capabilities: [Sessions],
  run: ({ input, emit }) =>
    Sessions.use((api) => api.refresh(input.session)).pipe(
      Effect.flatMap((session) => emit.newSession({ session })),
    ),
});

class Authentication extends Core.Actor<Authentication>()("Authentication", {
  incoming: Core.MessageGroup.make(
    Core.Message.make("submit", { payload: { email: Schema.String, password: Schema.String } }),
    Core.Message.make("logout"),
    Core.Message.make("expire"),
    Core.Message.make("retry"),
    Core.Message.make("refreshInterval"),
  ),
}) {}

const chart = Authentication.statechart({
  state: AuthenticationState,
  transitions: [
    Core.transition({ from: LoggedOut, tag: "submit", to: Authenticating, triggers: Authenticate }),
    Core.transition({ from: Authenticating, tag: "newSession", to: Idle }),
    Core.transition({ from: Authenticating, when: Authenticate.Stopped, to: LoggedOut }),
    Core.transition({
      from: Idle,
      tag: "refreshInterval",
      to: Refreshing,
      after: 4000,
      triggers: RefreshToken,
    }),
    Core.transition({ from: Refreshing, tag: "newSession", to: Idle }),
    Core.transition({ from: Refreshing, when: RefreshToken.Stopped, to: SessionExpired }),
    Core.transition({ from: Idle, tag: "expire", to: SessionExpired }),
    Core.transition({ from: Refreshing, tag: "expire", to: SessionExpired }),
    Core.transition({ from: Idle, tag: "logout", to: LoggedOut }),
    Core.transition({ from: Refreshing, tag: "logout", to: LoggedOut }),
    Core.transition({ from: SessionExpired, tag: "logout", to: LoggedOut }),
    Core.transition({ from: SessionExpired, tag: "retry", to: LoggedOut }),
  ],
});

export const initial = new LoggedOut({ error: null });
export const machine = chart.implement({
  reducers: {
    submit: ({ payload }) => new Authenticating(payload),
    newSession: ({ payload }) => new Idle(payload),
    logout: () => initial,
    retry: ({ state }) => new LoggedOut({ error: state.error }),
    expire: () => new SessionExpired({ error: null }),
    refreshInterval: ({ state }) => new Refreshing({ session: state.session }),
    Authenticate: {
      Stopped: ({ payload }) =>
        new LoggedOut({ error: payload._tag === "Failed" ? payload.error : payload._tag }),
    },
    RefreshToken: {
      Stopped: ({ payload }) =>
        new SessionExpired({ error: payload._tag === "Failed" ? payload.error : payload._tag }),
    },
  },
  programs: { Authenticate: login, RefreshToken: refresh },
});
