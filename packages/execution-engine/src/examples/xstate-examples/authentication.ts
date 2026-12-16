import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as Core from "../../core.ts";

const Session = Schema.Struct({
  user: Schema.String,
  token: Schema.String,
  expiresAt: Schema.Number,
});
export class Sessions extends Context.Service<
  Sessions,
  {
    login: (email: string, password: string) => Effect.Effect<typeof Session.Type, string>;
    refresh: (session: typeof Session.Type) => Effect.Effect<typeof Session.Type, string>;
  }
>()("@t45/execution-engine/examples/xstate-examples/authentication/Sessions") {}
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

class Authenticate extends Core.Program<Authenticate>()("Authenticate", {
  input: Authenticating,
  onDone: [Idle],
  onError: Schema.String,
}) {}

class RefreshToken extends Core.Program<RefreshToken>()("RefreshToken", {
  input: Refreshing,
  onDone: [Idle],
  onError: Schema.String,
}) {}

const login = Core.invoke(Authenticate, { onDone: { idle: Idle }, onError: LoggedOut });

const refresh = Core.invoke(RefreshToken, { onDone: { idle: Idle }, onError: SessionExpired });

class Authentication extends Core.Program<Authentication>()("Authentication", {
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
    Core.transition({ from: LoggedOut, tag: "submit", to: Authenticating, triggers: login }),
    Core.transition({
      from: Idle,
      tag: "refreshInterval",
      to: Refreshing,
      after: 4000,
      triggers: refresh,
    }),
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
    logout: () => initial,
    retry: ({ state }) => new LoggedOut({ error: state.error }),
    expire: () => new SessionExpired({ error: null }),
    refreshInterval: ({ state }) => new Refreshing({ session: state.session }),
    Authenticate: {
      onDone: { idle: ({ payload }) => payload },
      onError: ({ payload }) => new LoggedOut({ error: payload }),
    },
    RefreshToken: {
      onDone: { idle: ({ payload }) => payload },
      onError: ({ payload }) => new SessionExpired({ error: payload }),
    },
  },
  programs: {
    Authenticate: ({ input }) =>
      Sessions.use((api) => api.login(input.email, input.password)).pipe(
        Effect.map((session) => new Idle({ session })),
      ),
    RefreshToken: ({ input }) =>
      Sessions.use((api) => api.refresh(input.session)).pipe(
        Effect.map((session) => new Idle({ session })),
      ),
  },
});
