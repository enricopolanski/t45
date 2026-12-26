import { ChartAutomation, ChartAutomationId } from "@t45/contracts/models/ChartAutomation";
import { makeBlueprint } from "@t45/dynamic-renderer/model/editBlueprint";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { addMissingFiles, takeLatest, takeUploads } from "./chartAutomations.logic";

describe("a statechart automation's files", () => {
  it("get the missing starter files without losing what is written", () => {
    const written = { "implementation.ts": "mine", "programs/upload.ts": "mine" };
    const starter = { "implementation.ts": "new", "programs/Upload.ts": "new", "a.ts": "new" };
    expect(addMissingFiles(written, starter)).toEqual({ ...written, "a.ts": "new" });
  });

  it("come from a chosen folder with their paths next to the entry", () => {
    const source = "new";
    const { files, refused } = takeUploads({ "implementation.ts": "old", "a.ts": "old" }, [
      { path: "invoices/src/implementation.ts", source },
      { path: "invoices/src/programs/Pay.ts", source },
      { path: "invoices/src/chart.ts", source },
      { path: "invoices/src/types.d.ts", source },
    ]);
    expect(files).toEqual({
      "implementation.ts": source,
      "programs/Pay.ts": source,
      "a.ts": "old",
    });
    expect(refused).toEqual(["invoices/src/types.d.ts"]);
  });

  it("keep the folder's name when it doesn't have the entry", () => {
    const { files } = takeUploads({}, [{ path: "programs/Pay.ts", source: "new" }]);
    expect(files).toEqual({ "programs/Pay.ts": "new" });
  });

  it("are replaced by a file chosen alone, wherever they are", () => {
    const { files } = takeUploads({ "programs/Pay.ts": "old" }, [
      { path: "Pay.ts", source: "new" },
      { path: "Other.ts", source: "new" },
    ]);
    expect(files).toEqual({ "programs/Pay.ts": "new", "Other.ts": "new" });
  });
});

describe("a statechart automation that somebody else saves meanwhile", () => {
  const at = DateTime.makeUnsafe("2026-10-01T09:00:00Z");
  const saved: ChartAutomation = {
    id: ChartAutomationId.make("invoices"),
    title: "Invoices",
    blueprint: makeBlueprint("Invoices"),
    files: { "implementation.ts": "old" },
    check: null,
    revision: 1,
    isArchived: false,
    createdAt: at,
    updatedAt: at,
  };
  const theirs = { ...structuredClone(saved.blueprint), name: "Bills" };
  const latest = { ...saved, files: { ...saved.files }, blueprint: theirs, revision: 2 };

  it("shows their drawing and keeps the code being written here", () => {
    const draft = { ...saved, files: { "implementation.ts": "new" } };
    const taken = takeLatest(draft, saved, latest);
    expect(taken?.draft.blueprint).toBe(theirs);
    expect(taken?.draft.files).toBe(draft.files);
    // The same object is how the page knows that a part is saved.
    expect(taken?.saved.blueprint).toBe(theirs);
    expect(taken?.saved.files).toBe(saved.files);
    expect(taken?.saved.revision).toBe(2);
  });

  it("isn't taken over a drawing changed here as well", () => {
    const draft = { ...saved, blueprint: { ...saved.blueprint, name: "Receipts" } };
    expect(takeLatest(draft, saved, latest)).toBeUndefined();
  });
});
