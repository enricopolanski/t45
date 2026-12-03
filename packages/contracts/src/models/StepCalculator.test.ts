import { assert, describe, it } from "@effect/vitest";

import { withoutRemovedCandidates } from "./StepCalculator.ts";

describe("removing candidates", () => {
  const rows = [
    { key: "offer1", sourceRecordKeys: ["article1", "article2"] },
    { key: "offer2", sourceRecordKeys: ["article1"] },
    { key: "offer3", sourceRecordKeys: ["article2"] },
  ];

  it("drops the removed source records and the candidates left with none", () => {
    assert.deepEqual(
      withoutRemovedCandidates(rows, { offer1: ["article1"], offer2: ["article1"] }),
      [
        { key: "offer1", sourceRecordKeys: ["article2"] },
        { key: "offer3", sourceRecordKeys: ["article2"] },
      ],
    );
  });

  it("keeps every candidate when nothing was removed", () => {
    assert.deepEqual(withoutRemovedCandidates(rows), rows);
  });
});
