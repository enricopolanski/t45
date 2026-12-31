// @effect-diagnostics nodeBuiltinImport:off - Also a build script run by wrangler before it uploads.
/**
 * Builds the OpenCode Worker as ES modules with code splitting, which wrangler's own bundling doesn't
 * do. Cloudflare compiles a Worker's modules at startup and caps the CPU that may take, and OpenCode
 * is about ten times the rest: split off behind its dynamic import, it is compiled only when a run
 * starts.
 */
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import { build, type Plugin } from "esbuild";

/** Workers provide `cloudflare:` modules and, with nodejs_compat, Node's built-ins. */
const builtins = new Set(NodeModule.builtinModules);
const runtimeModules: Plugin = {
  name: "runtime-modules",
  // esbuild runs filters as Go regular expressions, which take no flags.
  setup(builder) {
    builder.onResolve({ filter: /^(cloudflare|node):/ }, ({ path }) => ({ path, external: true }));
    builder.onResolve({ filter: /^[a-z_][\w/]*$/ }, ({ path }) =>
      builtins.has(path) ? { path: `node:${path}`, external: true } : undefined,
    );
  },
};

/** Writes `worker.js` and its chunks to `outdir`. */
export const buildOpenCodeWorker = async (
  entry: "opencode-worker.ts" | "opencode-local.ts",
  outdir: string,
) => {
  await build({
    entryPoints: { worker: NodePath.resolve(import.meta.dirname, "../cloudflare", entry) },
    outdir,
    chunkNames: "chunks/[name]-[hash]",
    bundle: true,
    splitting: true,
    format: "esm",
    platform: "neutral",
    target: "es2024",
    conditions: ["workerd", "worker", "browser", "import", "module", "default"],
    mainFields: ["module", "main"],
    plugins: [runtimeModules],
    // CommonJS packages require Node's built-ins, which ES modules reach through createRequire.
    banner: {
      js: 'import { createRequire as __createRequire } from "node:module"; const require = __createRequire(import.meta.url);',
    },
    logLevel: "warning",
  });
};

if (import.meta.main) {
  const outdir = NodePath.resolve(import.meta.dirname, "../dist/opencode");
  NodeFS.rmSync(outdir, { recursive: true, force: true });
  NodeFS.mkdirSync(outdir, { recursive: true });
  await buildOpenCodeWorker("opencode-worker.ts", outdir);
}
