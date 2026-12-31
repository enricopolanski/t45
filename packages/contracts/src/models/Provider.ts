import * as Arr from "effect/Array";
import * as Schema from "effect/Schema";

/**
 * The model providers an agent's model can name (`provider/model`): what people call each, the one
 * host OpenCode calls with its key and the path of its API there, and the variable OpenCode reads
 * that key from.
 */
export const PROVIDERS = {
  anthropic: {
    name: "Anthropic",
    host: "api.anthropic.com",
    path: "/v1",
    keyEnv: "ANTHROPIC_API_KEY",
  },
  openai: { name: "OpenAI", host: "api.openai.com", path: "/v1", keyEnv: "OPENAI_API_KEY" },
  "opencode-go": {
    name: "OpenCode Go",
    host: "opencode.ai",
    path: "/zen/go/v1",
    keyEnv: "OPENCODE_API_KEY",
  },
} as const;

export const ProviderId = Schema.Literals(["anthropic", "openai", "opencode-go"]);
export type ProviderId = typeof ProviderId.Type;

/** The provider of a model reference (`provider/model#effort`), or null when T45 has none by its name. */
export const providerOf = (model: string): ProviderId | null => {
  const id = model.slice(0, model.indexOf("/"));
  return Object.hasOwn(PROVIDERS, id) ? (id as ProviderId) : null;
};

/** The statuses a provider answers a key it won't serve with: invalid, unpaid, forbidden, capped. */
const KEY_REFUSALS = new Set([401, 402, 403, 429]);

/**
 * Whether a provider's failed answer refused the key itself, so another key could do better. An
 * account out of credit is one: Anthropic answers it with a 400 that says the credit balance is too
 * low, where other 400s are about the request.
 */
export const isKeyRefusal = (error: {
  readonly type?: string | undefined;
  readonly status?: number | undefined;
  readonly message?: string | undefined;
}) =>
  error.type === "provider.quota" ||
  (error.status !== undefined &&
    (KEY_REFUSALS.has(error.status) ||
      (error.status === 400 && /credit balance is too low/iu.test(error.message ?? ""))));

/** A key a run can call a provider with; a key a provider refused stays out until cleared. */
export interface RunKey {
  readonly provider: string;
  readonly isRefused: boolean;
}

/**
 * The model a run takes, and the keys it takes one of: the first of the agent's `models`, in order,
 * whose provider has a key no provider refused; null when none has.
 */
export const runModel = <Key extends RunKey>(
  models: ReadonlyArray<string | null>,
  keys: ReadonlyArray<Key>,
) => {
  for (const model of models) {
    if (model === null) continue;
    const provider = providerOf(model);
    const usable = keys.filter((key) => key.provider === provider && !key.isRefused);
    if (Arr.isReadonlyArrayNonEmpty(usable)) return { model, keys: usable };
  }
  return null;
};
