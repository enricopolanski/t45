/**
 * The OpenCode Worker as the local runner serves it (src/OpenCodeWorkerd.ts): in a workerd process of
 * its own for each execution, which the runner reaches over HTTP instead of a binding.
 */
import type { OpenCodeHost } from "./opencode-worker.ts";

export { OpenCodeHost } from "./opencode-worker.ts";

interface LocalEnv {
  readonly OPENCODE: DurableObjectNamespace<OpenCodeHost>;
}

export default {
  async fetch(request, env) {
    const host = env.OPENCODE.getByName("execution");
    if (new URL(request.url).pathname !== "/start") return host.fetch(request);
    const { execution, password } = await request.json<{ execution: string; password: string }>();
    return Response.json(await host.start(execution, password));
  },
} satisfies ExportedHandler<LocalEnv>;
