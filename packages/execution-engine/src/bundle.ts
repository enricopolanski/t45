/** Bundles programs when T45 is built, and in tests. */
import { build } from "vite-plus/pack";

/** One module exporting `program` becomes one module without imports: the code a place loads. */
export async function bundleProgram(modulePath: string): Promise<string> {
  const entry = "program";
  const { bundles } = await build({
    config: false,
    entry: { [entry]: entry },
    write: false,
    dts: false,
    platform: "neutral",
    minify: true,
    outputOptions: { codeSplitting: false },
    deps: { alwaysBundle: () => true, onlyBundle: false },
    logLevel: "warn",
    plugins: [
      {
        name: "serve-program",
        resolveId: (id) => (id === entry ? id : null),
        load: (id) =>
          id === entry
            ? `import { program } from ${JSON.stringify(modulePath)};
import { serve } from ${JSON.stringify(`${import.meta.dirname}/guest.ts`)};
export default serve(program);`
            : null,
      },
    ],
  });
  const chunk = bundles[0]?.chunks.find((chunk) => chunk.type === "chunk");
  if (chunk === undefined) throw new Error(`"${modulePath}" has no code.`);
  return chunk.code;
}
