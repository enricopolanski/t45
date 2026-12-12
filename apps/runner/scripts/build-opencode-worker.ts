// @effect-diagnostics nodeBuiltinImport:off - A build script run by wrangler before it uploads.
/**
 * Builds the OpenCode Worker as ES modules with code splitting, which wrangler's own bundling doesn't
 * do. Cloudflare compiles a Worker's modules at startup and caps the CPU that may take, and OpenCode
 * is about ten times the rest: split off behind its dynamic import, it is compiled only when a run
 * starts. Its built-in model catalog is cut to the providers T45 offers, a few of 230.
 */
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { PROVIDERS } from "@t45/contracts/models/Provider";
import { build, type Plugin } from "esbuild";

const OUT = NodePath.resolve(import.meta.dirname, "../dist/opencode");
/** The SDK's Workers host and profile, which its package exports only wrapped in a client. */
const SDK = NodePath.dirname(NodeURL.fileURLToPath(import.meta.resolve("@opencode/sdk/workerd")));

/** Workers provide `cloudflare:` modules and, with nodejs_compat, Node's built-ins. */
const builtins = new Set(NodeModule.builtinModules);
const runtimeModules: Plugin = {
  name: "runtime-modules",
  // esbuild runs filters as Go regular expressions, which take no flags.
  setup(builder) {
    builder.onResolve({ filter: /^@opencode\/sdk\/internal\/(host|workerd)$/ }, ({ path }) => ({
      path: NodePath.join(SDK, "internal", `${path.split("/").at(-1)}.js`),
    }));
    builder.onResolve({ filter: /^(cloudflare|node):/ }, ({ path }) => ({ path, external: true }));
    builder.onResolve({ filter: /^[a-z_][\w/]*$/ }, ({ path }) =>
      builtins.has(path) ? { path: `node:${path}`, external: true } : undefined,
    );
  },
};

/** OpenCode's catalog of every provider's models, of which T45 calls only its own providers. */
const CATALOG = "snapshot_default = `";
const trimCatalog = (file: string) => {
  const source = NodeFS.readFileSync(file, "utf8");
  const start = source.indexOf(CATALOG);
  if (start < 0) return;
  let end = start + CATALOG.length;
  while (end < source.length && source[end] !== "`") end += source[end] === "\\" ? 2 : 1;
  if (end >= source.length) throw new Error("OpenCode's model catalog is unterminated.");
  const literal = source.slice(start + CATALOG.length - 1, end + 1);
  // A template literal without substitutions: its value is the catalog's JSON.
  if (/(^|[^\\])\$\{/u.test(literal)) throw new Error("OpenCode's model catalog changed form.");
  const catalog: Record<string, unknown> = JSON.parse(new Function(`return ${literal};`)());
  const kept = Object.fromEntries(Object.entries(catalog).filter(([id]) => id in PROVIDERS));
  if (Object.keys(kept).length === 0)
    throw new Error("OpenCode's model catalog lists no T45 provider.");
  NodeFS.writeFileSync(
    file,
    `${source.slice(0, start)}snapshot_default = ${JSON.stringify(JSON.stringify(kept))}${source.slice(end + 1)}`,
  );
};

NodeFS.rmSync(OUT, { recursive: true, force: true });
const { metafile } = await build({
  absWorkingDir: NodePath.resolve(import.meta.dirname, ".."),
  entryPoints: { worker: "cloudflare/opencode-worker.ts" },
  outdir: OUT,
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
  metafile: true,
  logLevel: "warning",
});
for (const file of Object.keys(metafile.outputs)) if (file.endsWith(".js")) trimCatalog(file);
