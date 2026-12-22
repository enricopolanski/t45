// @effect-diagnostics nodeBuiltinImport:off - Reads the contract's source beside this program.
import * as NodeFS from "node:fs";

const DOCUMENTED_OPERATION =
  /\/\*\*((?:(?!\*\/)[\s\S])*)\*\/\s*(?:export const \w+ = )?Rpc\.make\(\s*"([\w.]+)"/gu;

/** The comments that document operations in the contract's source, by operation. */
export const readDescriptions = (): ReadonlyMap<string, string> => {
  const resources = new URL(".", import.meta.resolve("@t45/contracts/resources/RpcApi"));
  return new Map(
    NodeFS.readdirSync(resources).flatMap((file) => {
      const source = NodeFS.readFileSync(new URL(file, resources), "utf8");
      const prefix = /\.prefix\("([^"]+)"\)/u.exec(source)?.[1] ?? "";
      return [...source.matchAll(DOCUMENTED_OPERATION)].map(
        ([, comment = "", name = ""]) =>
          [
            name.includes(".") ? name : `${prefix}${name}`,
            comment.replaceAll(/\s*\n\s*\*?\s*/gu, " ").trim(),
          ] as const,
      );
    }),
  );
};
