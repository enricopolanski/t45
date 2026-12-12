/**
 * The OpenCode SDK's Workers host and profile, which its package exports only wrapped in a client.
 * scripts/build-opencode-worker.ts resolves them to the SDK's own files; these are the parts the runner uses.
 */
declare module "@opencode/sdk/internal/host" {
  import type { Plugin } from "@opencode/plugin/effect";
  import type * as Effect from "effect/Effect";

  export const create: (
    options: Readonly<Record<string, unknown>> & {
      readonly plugins?: ReadonlyArray<Plugin.Plugin>;
    },
    embed?: { readonly overrides?: unknown },
  ) => Effect.Effect<
    {
      readonly fetch: (request: Request) => Promise<Response>;
      readonly close: () => Promise<void>;
    },
    Error
  >;
}

declare module "@opencode/sdk/internal/workerd" {
  export const make: (options: {
    readonly storage: DurableObjectStorage;
    readonly config?: Readonly<Record<string, unknown>>;
    readonly models?: { readonly fetch?: boolean };
  }) => { readonly options: Readonly<Record<string, unknown>>; readonly replacements: unknown };
}
