import { assert, describe, it } from "@effect/vitest";

import { lastAdminRefusal } from "./User.ts";

const admin = { id: "user-ana", role: "admin", state: "active" } as const;
const otherAdmin = { id: "user-ben", role: "admin", state: "active" } as const;
const member = { id: "user-cleo", role: "member", state: "active" } as const;
const formerAdmin = { id: "user-dan", role: "admin", state: "deactivated" } as const;

describe("the organization's last admin", () => {
  it("can't step down or leave while no other active person administers it", () => {
    assert.strictEqual(
      lastAdminRefusal([admin, member, formerAdmin], admin.id),
      "last_admin_protected",
    );
  });

  it("can step down once another active person administers it", () => {
    assert.isNull(lastAdminRefusal([admin, otherAdmin, member], admin.id));
  });

  it("doesn't hold back people who aren't that last admin", () => {
    assert.isNull(lastAdminRefusal([admin, member], member.id));
  });
});
