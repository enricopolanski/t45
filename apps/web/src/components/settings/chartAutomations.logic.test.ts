import { describe, expect, it } from "vite-plus/test";

import { addMissingFiles, takeUploads } from "./chartAutomations.logic";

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
