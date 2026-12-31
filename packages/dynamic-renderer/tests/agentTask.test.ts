import { assert, it } from "@effect/vitest";
import * as Result from "effect/Result";

import { nameApart, readAnswer, writeTask } from "../src/model/agentTask.ts";
import type { Contract } from "../src/model/programs.ts";

const contract: Contract = {
  input: [{ name: "documents", type: { type: "list", of: "file" }, label: "Unterlagen" }],
  answers: [
    {
      name: "ARTICLES_FOUND",
      payload: [
        {
          name: "articles",
          type: {
            type: "list",
            of: {
              type: "group",
              dataType: "Article",
              fields: [
                { name: "code", type: "string", label: "Artikelnummer" },
                { name: "price", type: "number" },
                { name: "source", type: "file" },
              ],
            },
          },
        },
      ],
    },
    { name: "NOTHING_FOUND", payload: [] },
  ],
};
const files = nameApart([
  { id: "1.pdf", name: "offer.pdf" },
  { id: "2.pdf", name: "offer.pdf" },
]);

it("an agent reads what its step gets, with each file by a name of its own", () => {
  const data = { documents: ["1.pdf", "2.pdf"] };
  const task = writeTask({ brief: "Read the articles.", contract, data, files });
  assert.include(task, "Read the articles.");
  assert.include(
    task,
    `Unterlagen:\n\n\`\`\`json\n${JSON.stringify(["offer.pdf", "2 offer.pdf"], null, 2)}`,
  );
  assert.include(task, `"description": "Artikelnummer"`);
  assert.include(task, `"NOTHING_FOUND", which has no data`);
});

it("an answer that fits becomes the program's message, with the files that it names", () => {
  const article = { code: "A-1", price: 12.5, source: "2 offer.pdf" };
  assert.deepEqual(
    readAnswer(contract, files, { answer: "ARTICLES_FOUND", data: { articles: [article] } }),
    Result.succeed({
      answer: "ARTICLES_FOUND",
      data: { articles: [{ ...article, source: "2.pdf" }] },
    }),
  );
  assert.deepEqual(
    readAnswer(contract, files, { answer: "NOTHING_FOUND" }),
    Result.succeed({ answer: "NOTHING_FOUND", data: null }),
  );
});

it("an answer that doesn't fit says all that is wrong with it", () => {
  const explain = (returned: Parameters<typeof readAnswer>[2]) =>
    Result.getOrThrow(Result.flip(readAnswer(contract, files, returned)));
  assert.include(explain({ answer: "FOUND" }), `"ARTICLES_FOUND", "NOTHING_FOUND"`);
  const wrong = explain({
    answer: "ARTICLES_FOUND",
    data: {
      articles: [
        { code: "A-1", price: "12,50", source: "" },
        { price: 1, source: "" },
      ],
    },
  });
  assert.include(wrong, `["articles"][0]["price"]`);
  assert.include(wrong, `["articles"][1]["code"]`);
  const lost = [{ code: "", price: 0, source: "invoice.pdf" }];
  assert.include(explain({ answer: "ARTICLES_FOUND", data: { articles: lost } }), `"invoice.pdf"`);
});
