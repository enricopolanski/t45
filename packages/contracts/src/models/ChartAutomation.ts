/**
 * A `ChartAutomation` is an automation drawn as a statechart, together with the TypeScript that
 * programmers provide for it: the reducers that make each next state, and the programs that do the
 * work. T45 checks that the code fits the drawing before a run of it can start.
 */
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

import { Blueprint } from "./Blueprint.ts";
import { makeId, NonNegativeInt, Title } from "./primitives.ts";

export const ChartAutomationId = makeId("ChartAutomationId");
export type ChartAutomationId = typeof ChartAutomationId.Type;

/** The module T45 makes from the drawing, for the other files to import. Nobody writes it. */
export const CHART_PATH = "chart.ts";
/** The file that exports `machine`, the implemented chart. */
export const ENTRY_PATH = "implementation.ts";

const MAX_FILES = 100;
const MAX_CHARACTERS = 500_000;

/** What is wrong with a file's path, or undefined. */
export const findPathProblem = (path: string) => {
  if (!/^([\w$-]+\/)*[\w$-]+\.ts$/.test(path) || path.split("/").includes("node_modules"))
    return `"${path}" isn't a path such as programs/Upload.ts.`;
  // Some disks don't tell upper from lower case.
  if (path.toLowerCase() === CHART_PATH) return `${CHART_PATH} is made from the drawing.`;
  return undefined;
};

/** The code that people write, by its path. */
export const SourceFiles = Schema.Record(Schema.String, Schema.String).check(
  Schema.makeFilter((files: Readonly<Record<string, string>>) => {
    const paths = Object.keys(files);
    const problem = paths.map(findPathProblem).find((problem) => problem !== undefined);
    if (problem !== undefined) return problem;
    if (new Set(paths.map((path) => path.toLowerCase())).size !== paths.length)
      return "Two files have the same path.";
    if (paths.length > MAX_FILES) return `There can be at most ${MAX_FILES} files.`;
    const characters = Object.values(files).reduce((sum, { length }) => sum + length, 0);
    return (
      characters <= MAX_CHARACTERS ||
      `The files can have at most ${MAX_CHARACTERS} characters together.`
    );
  }),
);
export type SourceFiles = typeof SourceFiles.Type;

const Position = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));
/** Something wrong in the code, in one of the files or in chart.ts. Lines and columns count from 1. */
export const Diagnostic = Schema.Struct({
  path: Schema.String,
  line: Position,
  column: Position,
  message: Schema.String,
});
export type Diagnostic = typeof Diagnostic.Type;

export class ChartAutomation extends Schema.Opaque<ChartAutomation>()(
  Schema.Struct({
    id: ChartAutomationId,
    title: Title,
    blueprint: Blueprint,
    files: SourceFiles,
    /** Null until the code is checked after a save. Without diagnostics, it typechecks and compiles. */
    check: Schema.NullOr(Schema.Struct({ diagnostics: Schema.Array(Diagnostic) })),
    /** Counts the saves. */
    revision: NonNegativeInt,
    isArchived: Schema.Boolean,
    createdAt: Schema.DateTimeUtcFromString,
    updatedAt: Schema.DateTimeUtcFromString,
  }),
) {}

const REFUSALS = {
  stale_revision:
    "This automation changed since you opened it. Reload it and make your changes again.",
};

export class Refused extends Schema.TaggedError<Refused>()("ChartAutomationRefused", {
  reason: Schema.Literals(Struct.keys(REFUSALS)),
}) {
  override get message(): string {
    return REFUSALS[this.reason];
  }
}

/** The code couldn't be checked, so nobody knows whether it is right. */
export class CheckFailed extends Schema.TaggedError<CheckFailed>()("ChartAutomationCheckFailed", {
  reason: Schema.String,
}) {
  override get message(): string {
    return this.reason;
  }
}
