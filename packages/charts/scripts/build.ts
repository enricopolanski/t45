// @effect-diagnostics nodeBuiltinImport:off - Build-time packaging writes a generated module.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import { bundleProgram } from "@t45/execution-engine/bundle";

import { programs } from "../src/programs/index.ts";

const root = NodePath.dirname(import.meta.dirname);
const code = await Promise.all(
  Object.keys(programs).map(
    async (name) =>
      [name, await bundleProgram(NodePath.join(root, `src/programs/${name}.ts`))] as const,
  ),
);
const file = NodePath.join(root, "dist/programs.mjs");
await NodeFSP.mkdir(NodePath.dirname(file), { recursive: true });
await NodeFSP.writeFile(file, `export const code = ${JSON.stringify(Object.fromEntries(code))};\n`);
