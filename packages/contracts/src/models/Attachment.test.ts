import { assert, describe, it } from "@effect/vitest";

import { ATTACHMENT_MAX_FILE_BYTES, limitRefusal } from "./Attachment.ts";

const MIB = 1024 * 1024;

describe("a message's attachments", () => {
  it("are refused at send when together they pass a file's own limit", () => {
    assert.isNull(limitRefusal([{ sizeBytes: ATTACHMENT_MAX_FILE_BYTES }]));
    assert.equal(
      limitRefusal([{ sizeBytes: 30 * MIB }, { sizeBytes: 30 * MIB }]),
      "attachments_too_large",
    );
  });
});
