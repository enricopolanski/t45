import { assert, describe, it } from "@effect/vitest";

import { lastAdminRefusal } from "./User.ts";

const actor = (id: string, role: "admin" | "member" = "member", isActive = true) => ({
  id,
  role,
  isActive,
});

describe("lastAdminRefusal", () => {
  it("refuses demoting or deactivating the sole active admin", () => {
    const admin = actor("user-admin", "admin");
    const member = actor("agent-helper", "member");
    assert.equal(lastAdminRefusal([admin, member], admin), "last_admin_protected");
  });

  it("allows changing an admin when another active admin exists", () => {
    const humanAdmin = actor("user-admin", "admin");
    const agentAdmin = actor("agent-admin", "admin");
    assert.isNull(lastAdminRefusal([humanAdmin, agentAdmin], humanAdmin));
    assert.isNull(lastAdminRefusal([humanAdmin, agentAdmin], agentAdmin));
  });

  it("ignores inactive admins when checking whether another admin remains", () => {
    const activeAdmin = actor("user-admin", "admin", true);
    const inactiveAdmin = actor("agent-retired", "admin", false);
    assert.equal(
      lastAdminRefusal([activeAdmin, inactiveAdmin], activeAdmin),
      "last_admin_protected",
    );
    assert.isNull(lastAdminRefusal([activeAdmin, inactiveAdmin], inactiveAdmin));
  });

  it("allows changing non-admins", () => {
    const admin = actor("user-admin", "admin");
    const member = actor("user-member", "member");
    assert.isNull(lastAdminRefusal([admin, member], member));
  });
});
