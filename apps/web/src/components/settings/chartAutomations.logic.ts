import {
  CHART_PATH,
  ENTRY_PATH,
  findPathProblem,
  type SourceFiles,
} from "@t45/contracts/models/ChartAutomation";

/** Whether a file can have `path`, next to `files`. */
export const isFreePath = (path: string, files: SourceFiles) =>
  findPathProblem(path) === undefined &&
  !Object.keys(files).some((other) => other.toLowerCase() === path.toLowerCase());

/** `files` with those of `others` whose path is still free. */
export const addMissingFiles = (files: SourceFiles, others: SourceFiles): SourceFiles => ({
  ...Object.fromEntries(Object.entries(others).filter(([path]) => isFreePath(path, files))),
  ...files,
});

export interface Upload {
  /** A chosen folder's files have their path from that folder, its name included; a file chosen alone has its name. */
  readonly path: string;
  readonly source: string;
}

/**
 * `files` with the uploaded ones added or replaced, and the paths that can't be taken. Paths start
 * at the folder that has the entry, so choosing that folder or one around it gives the same. A file
 * chosen alone replaces the one file that has its name, whatever folder that is in.
 */
export function takeUploads(files: SourceFiles, uploads: ReadonlyArray<Upload>) {
  const entry = uploads.find(({ path }) => path.split("/").at(-1) === ENTRY_PATH)?.path;
  const root = entry?.slice(0, -ENTRY_PATH.length) ?? "";
  const taken: Record<string, string> = { ...files };
  const refused: Array<string> = [];
  const added: Array<string> = [];
  for (const { path: from, source } of uploads) {
    const namesakes = Object.keys(files).filter((path) => path.split("/").at(-1) === from);
    const path =
      !(from in files) && namesakes.length === 1
        ? namesakes[0]!
        : from.startsWith(root)
          ? from.slice(root.length)
          : from;
    // A download has it, for editors; the drawing makes it anew.
    if (path === CHART_PATH) continue;
    if (path in taken || isFreePath(path, taken)) {
      taken[path] = source;
      added.push(path);
    } else refused.push(from);
  }
  return { files: taken, added, refused };
}
