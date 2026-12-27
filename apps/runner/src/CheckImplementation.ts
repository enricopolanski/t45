// @effect-diagnostics nodeBuiltinImport:off - The compiler is a process that reads real files.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  CHART_PATH,
  CheckFailed,
  type Diagnostic,
  ENTRY_PATH,
} from "@t45/contracts/models/ChartAutomation";
import type { CheckedImplementation, ImplementationRequest } from "@t45/contracts/resources/Runner";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { build, type BuildFailure } from "esbuild";
import { type Node, type SourceFile, SyntaxKind } from "typescript/unstable/ast";
import {
  isCallExpression,
  isIdentifier,
  isStringLiteralLikeNode,
} from "typescript/unstable/ast/is";
import { API } from "typescript/unstable/async";

const TIME_LIMIT = "30 seconds";
const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;

/** The runner's own installation, one folder up from its source as well as from a bundle in dist. */
const NODE_MODULES = NodePath.join(import.meta.dirname, "../node_modules");
const ALLOWED_PACKAGES =
  /^(effect(\/[\w-]+)*|@t45\/execution-engine\/core|@t45\/charts\/capabilities\/[\w-]+)$/;

/** Our own module, whose name has a dot that no user's path can have. */
const EXPORT_CHECK_PATH = "implementation.check.ts";
const EXPORT_CHECK = `import { chart } from "./${CHART_PATH}";
import { machine } from "./${ENTRY_PATH}";
machine satisfies ReturnType<typeof chart.implement>;
type IsAny<T> = 0 extends 1 & T ? true : false;
false satisfies IsAny<typeof machine>;
`;
/** What a place runs of the code. In JavaScript, where a machine that only types declare is missing. */
const BUNDLE_PATH = "implementation.bundle.js";
const BUNDLE_ENTRY = `import { serveMachine } from "@t45/execution-engine/guest";
import { machine } from "./${ENTRY_PATH}";
export default serveMachine(machine);
`;
const MISSING_EXPORT = `${ENTRY_PATH} must export the implemented chart: export const machine = chart.implement({ ... }).`;

const compilerOptions = {
  target: "ESNext",
  module: "Preserve",
  moduleResolution: "Bundler",
  lib: ["ESNext"],
  types: [],
  noEmit: true,
  allowImportingTsExtensions: true,
  verbatimModuleSyntax: true,
  strict: true,
  noUncheckedIndexedAccess: true,
  exactOptionalPropertyTypes: true,
  skipLibCheck: true,
};
const IMPORTS_CONFIG = "tsconfig.imports.json";
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Json));

const atEntry = (message: string): Diagnostic => ({
  path: ENTRY_PATH,
  line: 1,
  column: 1,
  message,
});

const writeFiles = async (folder: string, files: Readonly<Record<string, string>>) => {
  for (const [path, source] of Object.entries(files)) {
    const file = NodePath.join(folder, path);
    await NodeFSP.mkdir(NodePath.dirname(file), { recursive: true });
    await NodeFSP.writeFile(file, source);
  }
};

const isComputedImport = (node: Node) =>
  isCallExpression(node) &&
  node.expression.kind === SyntaxKind.ImportKeyword &&
  !(node.arguments[0] && isStringLiteralLikeNode(node.arguments[0]));
/** The bundler reads what a `require` names, wherever on the disk that is. */
const isRequire = (node: Node) => isIdentifier(node) && node.text === "require";

const findNodes = (root: Node, isWanted: (node: Node) => boolean): readonly Node[] => {
  const found: Node[] = [];
  const visit = (node: Node) => {
    if (isWanted(node)) found.push(node);
    node.forEachChild(visit);
  };
  visit(root);
  return found;
};

/** The imports in one file that the code can't have, and the comments that would hide its mistakes. */
function findRefusals(path: string, source: SourceFile, paths: ReadonlySet<string>) {
  const at = (position: number, message: string): Diagnostic => {
    const { line, character } = source.getLineAndCharacterOfPosition(position);
    return { path, line: line + 1, column: character + 1, message };
  };
  const explainRefusal = (specifier: string) => {
    if (/^\.\.?\//.test(specifier))
      return paths.has(NodePath.posix.join(NodePath.posix.dirname(path), specifier))
        ? undefined
        : `"${specifier}" isn't one of the automation's files. Import a file by its full name, such as "./${CHART_PATH}".`;
    return ALLOWED_PACKAGES.test(specifier)
      ? undefined
      : `"${specifier}" can't be imported. Besides its own files, the code can import effect, @t45/execution-engine/core and @t45/charts/capabilities.`;
  };
  // `declare global` counts as an augmentation, with an identifier for its name.
  const specifiers = [...source.imports, ...source.moduleAugmentations].filter(
    isStringLiteralLikeNode,
  );
  return [
    ...specifiers.flatMap((node) => {
      const message = explainRefusal(node.text);
      return message === undefined ? [] : [at(node.getStart(source), message)];
    }),
    ...findNodes(source, isComputedImport).map((node) =>
      at(node.getStart(source), "An import needs the path itself, in quotes."),
    ),
    ...findNodes(source, isRequire).map((node) =>
      at(node.getStart(source), "The code can't use require. Import the file instead."),
    ),
    ...[...source.text.matchAll(/@ts-(nocheck|ignore|expect-error)\b/gi)].map(
      ({ 0: text, index }) => at(index, `The code can't use ${text}, which hides its mistakes.`),
    ),
    ...[...source.referencedFiles, ...source.typeReferenceDirectives].map(({ pos }) =>
      at(pos, "The code can't use reference comments. Import the file instead."),
    ),
  ];
}

/** Only parses the files, so the compiler reads nothing that they name. */
const findAllRefusals = (folder: string, paths: readonly string[]) =>
  Effect.acquireUseRelease(
    Effect.sync(() => new API({ cwd: folder })),
    (api) =>
      Effect.promise(async () => {
        const snapshot = await api.updateSnapshot({
          openProjects: [NodePath.join(folder, IMPORTS_CONFIG)],
        });
        const program = snapshot.getProjects()[0]!.program;
        const known = new Set([...paths, CHART_PATH]);
        const refused: Diagnostic[] = [];
        for (const path of paths) {
          const source = await program.getSourceFile(NodePath.join(folder, path));
          refused.push(...findRefusals(path, source!, known));
        }
        return refused;
      }),
    (api) => Effect.promise(() => api.close()),
  );

const runCompiler = (folder: string) =>
  Effect.callback<string, CheckFailed>((resume) => {
    const child = NodeChildProcess.execFile(
      process.execPath,
      [NodePath.join(NODE_MODULES, "typescript/bin/tsc"), "--project", ".", "--pretty", "false"],
      { cwd: folder, env: {}, maxBuffer: MAX_OUTPUT_BYTES, killSignal: "SIGKILL" },
      (error, stdout) => {
        const isDone = error === null || (typeof error.code === "number" && stdout !== "");
        resume(
          isDone
            ? Effect.succeed(stdout)
            : Effect.logError("The compiler failed", error).pipe(
                Effect.andThen(new CheckFailed({ reason: "The compiler stopped unexpectedly." })),
              ),
        );
      },
    );
    return Effect.sync(() => void child.kill("SIGKILL"));
  });

/** Starts with what is missing, which the compiler says in the middle of long types. */
const putMissingFirst = (message: string) => {
  const names = [...message.matchAll(/Property '([^']+)' is missing in type/g)].map(
    ([, name]) => `'${name}'`,
  );
  const [, list] = /missing the following properties from type .*: (.*)$/m.exec(message) ?? [];
  const missing = names.length > 0 ? [...new Set(names)].join(", ") : list;
  return missing === undefined ? message : `Missing here: ${missing}.\n${message}`;
};

/** What the compiler printed, one diagnostic with its indented explanation at a time. */
const parseDiagnostics = (output: string) => {
  const diagnostics: Diagnostic[] = [];
  for (const line of output.split("\n")) {
    const [, path, row, column, message] =
      /^(\S.*?)\((\d+),(\d+)\): error TS\d+: (.*)$/.exec(line) ?? [];
    if (path !== undefined)
      diagnostics.push({ path, line: Number(row), column: Number(column), message: message! });
    else if (line.trim() !== "") {
      const last = diagnostics.pop();
      diagnostics.push(
        last === undefined ? atEntry(line) : { ...last, message: `${last.message}\n${line}` },
      );
    }
  }
  return diagnostics.map((diagnostic) => ({
    ...diagnostic,
    message: putMissingFirst(diagnostic.message),
  }));
};

const typecheck = Effect.fnUntraced(function* (folder: string, paths: readonly string[]) {
  const diagnostics = parseDiagnostics(yield* runCompiler(folder));
  const own = diagnostics.filter(({ path }) => path === CHART_PATH || paths.includes(path));
  if (own.length > 0) return own;
  if (diagnostics.some(({ path }) => path === EXPORT_CHECK_PATH)) return [atEntry(MISSING_EXPORT)];
  // In a package, which only the user's code can have broken, by declaring its types anew.
  return diagnostics.map(({ message }) => atEntry(message));
});

const refuse = (diagnostics: readonly Diagnostic[]): CheckedImplementation => ({
  diagnostics,
  bundle: null,
});

const compile = (folder: string) =>
  Effect.promise(async (): Promise<CheckedImplementation> => {
    try {
      const { outputFiles } = await build({
        absWorkingDir: folder,
        stdin: { contents: BUNDLE_ENTRY, resolveDir: folder, sourcefile: BUNDLE_PATH },
        bundle: true,
        minify: true,
        write: false,
        format: "esm",
        platform: "neutral",
        mainFields: ["module", "main"],
        logLevel: "silent",
      });
      return { diagnostics: [], bundle: outputFiles[0]!.text };
    } catch (cause) {
      const { errors } = cause as BuildFailure;
      if (errors === undefined) throw cause;
      return refuse(
        errors.map(({ text, location }) => {
          if (location === null) return atEntry(text);
          const { file, line, column } = location;
          // Types alone can declare a machine that no code makes.
          return file === BUNDLE_PATH
            ? atEntry(MISSING_EXPORT)
            : { path: file, line, column: column + 1, message: text };
        }),
      );
    }
  });

/** Names the packages as the code imports them, instead of where the runner keeps them. */
const makeCleaner = async (folder: string) => {
  const places = await Promise.all(
    ["effect", "@t45/execution-engine", "@t45/charts"].map(
      async (name) => [await NodeFSP.realpath(NodePath.join(NODE_MODULES, name)), name] as const,
    ),
  );
  return (message: string) =>
    places.reduce(
      (text, [place, name]) => text.replaceAll(place, name),
      message.replaceAll(`${folder}/`, "./"),
    );
};

/**
 * Typechecks and bundles the code that implements a chart, in a folder of its own that is gone
 * afterwards. None of the code runs.
 */
export const checkImplementation = ({ chart, files }: ImplementationRequest) =>
  Effect.acquireUseRelease(
    Effect.promise(async () =>
      // The compiler names files by their real path.
      NodeFSP.realpath(await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t45-check-"))),
    ),
    Effect.fnUntraced(function* (folder) {
      if (files[ENTRY_PATH] === undefined) return refuse([atEntry(`${ENTRY_PATH} is missing.`)]);
      const paths = Object.keys(files);
      yield* Effect.promise(async () => {
        await writeFiles(folder, {
          ...files,
          [CHART_PATH]: chart,
          [EXPORT_CHECK_PATH]: EXPORT_CHECK,
          "tsconfig.json": encodeJson({
            compilerOptions,
            files: [...paths, CHART_PATH, EXPORT_CHECK_PATH],
          }),
          [IMPORTS_CONFIG]: encodeJson({
            compilerOptions: { ...compilerOptions, noResolve: true, noLib: true },
            files: paths,
          }),
        });
        await NodeFSP.symlink(NODE_MODULES, NodePath.join(folder, "node_modules"));
      });
      const refused = yield* findAllRefusals(folder, paths);
      if (refused.length > 0) return refuse(refused);
      const mistakes = yield* typecheck(folder, paths);
      const { diagnostics, bundle } =
        mistakes.length > 0 ? refuse(mistakes) : yield* compile(folder);
      const clean = yield* Effect.promise(() => makeCleaner(folder));
      return {
        bundle,
        diagnostics: diagnostics.map((diagnostic) => ({
          ...diagnostic,
          message: clean(diagnostic.message),
        })),
      };
    }),
    (folder) => Effect.promise(() => NodeFSP.rm(folder, { recursive: true })),
  ).pipe(
    Effect.timeoutOrElse({
      duration: TIME_LIMIT,
      orElse: () => Effect.fail(new CheckFailed({ reason: "Checking the code took too long." })),
    }),
  );
