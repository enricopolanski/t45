import { assert, it } from "@effect/vitest";

import type { Field } from "../src/model/blueprint.ts";
import { findFiles } from "../src/model/files.ts";

const documents: Field = { name: "documents", type: { type: "list", of: "file" } };

it("files are found wherever the data has them, and texts that look alike aren't files", () => {
  const fields: readonly Field[] = [
    documents,
    { name: "note", type: "string" },
    {
      name: "articles",
      type: {
        type: "list",
        of: {
          type: "group",
          fields: [
            { name: "image", type: "file" },
            {
              name: "supplier",
              type: {
                type: "link",
                collectionId: "s",
                orNew: { type: "group", fields: [documents] },
              },
            },
          ],
        },
      },
    },
  ];
  const found = findFiles(fields, {
    documents: ["a.pdf", "b.pdf"],
    note: "c.pdf",
    articles: [
      { image: "d.png", supplier: "a known one" },
      { image: "", supplier: { documents: ["e.pdf", "a.pdf"] } },
    ],
  });
  assert.deepEqual(found, ["a.pdf", "b.pdf", "d.png", "e.pdf"]);
});
