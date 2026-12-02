import { describe, it, beforeEach, mock } from "node:test";
import assert from "node:assert";
import { NextRequest } from "next/server";
import { Timestamp } from "firebase-admin/firestore";
import {
  collectionData,
  fakeDb,
  hooks,
  resetFakeFirestore,
} from "./fake-invitation-firestore";

// Acceptance re-checks the invitation inside the transaction: expired,
// cancelled, already-accepted, or concurrently changed invitations must not
// grant claims or create/overwrite an adminUsers record.

mock.module("server-only", { namedExports: {} });

mock.module("@/lib/firebase-admin-db", {
  namedExports: { getFirebaseAdminDb: () => fakeDb },
});

let decodedToken: Record<string, unknown> = {};

mock.module("@/lib/admin-auth", {
  namedExports: {
    normalizeEmail: (email: string | null | undefined) =>
      (email ?? "").trim().toLowerCase(),
    isProtectedAdmin: () => false,
    verifyAdminIdToken: async () => decodedToken,
  },
});

const claimCalls: Array<{ uid: string; claims: Record<string, unknown> }> = [];
let claimsError: Error | null = null;

mock.module("@/lib/firebase-admin-auth", {
  namedExports: {
    getFirebaseAdminAuth: () => ({
      setCustomUserClaims: async (uid: string, claims: Record<string, unknown>) => {
        if (claimsError) throw claimsError;
        claimCalls.push({ uid, claims });
      },
    }),
  },
});

mock.module("@/lib/admin-users", {
  namedExports: {
    getAdminUser: async (uid: string) => {
      const data = collectionData("adminUsers").get(uid);
      return data ? { uid, ...data } : null;
    },
  },
});

const auditCalls: Array<Record<string, unknown>> = [];
mock.module("@/lib/admin-audit", {
  namedExports: {
    logAdminAudit: async (record: Record<string, unknown>) => {
      auditCalls.push(record);
    },
  },
});

async function cancelInvitation(id: string, uid: string) {
  const mod = await import("@/lib/admin-invitations");
  return mod.cancelInvitation(id, uid);
}

const DAY = 24 * 60 * 60 * 1000;
const EMAIL = "invitee@example.test";

function seedInvitation(id: string, overrides: Record<string, unknown> = {}) {
  collectionData("adminInvitations").set(id, {
    email: EMAIL,
    role: "admin",
    status: "pending",
    invitedBy: "boss",
    createdAt: Timestamp.fromMillis(Date.now() - DAY),
    expiresAt: Timestamp.fromMillis(Date.now() + 6 * DAY),
    ...overrides,
  });
}

function invitationDoc(id: string) {
  return collectionData("adminInvitations").get(id)!;
}

async function accept() {
  const { POST } = await import("@/app/api/admin/invitations/accept/route");
  return POST(
    new NextRequest("http://localhost/api/admin/invitations/accept", {
      method: "POST",
      headers: { Authorization: "Bearer token" },
    })
  );
}

function assertNothingGranted() {
  assert.strictEqual(claimCalls.length, 0, "claims must not be set");
  assert.strictEqual(collectionData("adminUsers").has("uid-1"), false);
  assert.strictEqual(auditCalls.length, 0);
}

beforeEach(() => {
  resetFakeFirestore();
  claimCalls.length = 0;
  auditCalls.length = 0;
  claimsError = null;
  decodedToken = { uid: "uid-1", email: EMAIL, email_verified: true, name: "Invitee" };
});

describe("POST /api/admin/invitations/accept", () => {
  it("accepts a pending, unexpired invitation", async () => {
    seedInvitation("inv-1");
    const res = await accept();
    assert.strictEqual(res.status, 200);
    assert.strictEqual(invitationDoc("inv-1").status, "accepted");
    assert.strictEqual(invitationDoc("inv-1").acceptedBy, "uid-1");
    const user = collectionData("adminUsers").get("uid-1");
    assert.strictEqual(user?.role, "admin");
    assert.strictEqual(user?.status, "active");
    assert.deepStrictEqual(claimCalls, [
      { uid: "uid-1", claims: { admin: true, role: "admin" } },
    ]);
    assert.strictEqual(auditCalls[0]?.action, "accept_invitation");
  });

  it("rejects an expired invitation without granting access", async () => {
    seedInvitation("inv-1", { expiresAt: Timestamp.fromMillis(Date.now() - 1000) });
    const res = await accept();
    assert.strictEqual(res.status, 410);
    assertNothingGranted();
    assert.strictEqual(invitationDoc("inv-1").status, "pending");
  });

  it("rejects a legacy invitation (no expiresAt) older than the TTL", async () => {
    seedInvitation("inv-1", {
      expiresAt: undefined,
      createdAt: Timestamp.fromMillis(Date.now() - 30 * DAY),
    });
    const res = await accept();
    assert.strictEqual(res.status, 410);
    assertNothingGranted();
  });

  it("accepts a recent legacy invitation without expiresAt", async () => {
    seedInvitation("inv-1", { expiresAt: undefined });
    const res = await accept();
    assert.strictEqual(res.status, 200);
    assert.strictEqual(invitationDoc("inv-1").status, "accepted");
  });

  it("rejects after a superadmin cancels the invitation", async () => {
    seedInvitation("inv-1");
    const cancelled = await cancelInvitation("inv-1", "boss");
    assert.strictEqual(cancelled.ok, true);
    const res = await accept();
    assert.strictEqual(res.status, 404);
    assertNothingGranted();
    assert.strictEqual(invitationDoc("inv-1").status, "cancelled");
  });

  it("aborts when the invitation is cancelled between the pre-check and the transaction", async () => {
    seedInvitation("inv-1");
    hooks.beforeTransaction = () => {
      invitationDoc("inv-1").status = "cancelled";
    };
    const res = await accept();
    assert.strictEqual(res.status, 409);
    assertNothingGranted();
    assert.strictEqual(invitationDoc("inv-1").status, "cancelled");
  });

  it("aborts when the invitation expires between the pre-check and the transaction", async () => {
    seedInvitation("inv-1");
    hooks.beforeTransaction = () => {
      invitationDoc("inv-1").expiresAt = Timestamp.fromMillis(Date.now() - 1000);
    };
    const res = await accept();
    assert.strictEqual(res.status, 410);
    assertNothingGranted();
  });

  it("aborts when the invitation email changes before the transaction", async () => {
    seedInvitation("inv-1");
    hooks.beforeTransaction = () => {
      invitationDoc("inv-1").email = "someone-else@example.test";
    };
    const res = await accept();
    assert.strictEqual(res.status, 403);
    assertNothingGranted();
  });

  it("aborts when the invitation is deleted before the transaction", async () => {
    seedInvitation("inv-1");
    hooks.beforeTransaction = () => {
      collectionData("adminInvitations").delete("inv-1");
    };
    const res = await accept();
    assert.strictEqual(res.status, 404);
    assertNothingGranted();
  });

  it("does not overwrite an adminUsers record created concurrently", async () => {
    seedInvitation("inv-1");
    hooks.beforeTransaction = () => {
      collectionData("adminUsers").set("uid-1", {
        email: EMAIL,
        role: "admin",
        status: "disabled",
      });
    };
    const res = await accept();
    assert.strictEqual(res.status, 409);
    assert.strictEqual(claimCalls.length, 0);
    assert.strictEqual(collectionData("adminUsers").get("uid-1")?.status, "disabled");
    assert.strictEqual(invitationDoc("inv-1").status, "pending");
  });

  it("prefers a live invitation over an expired duplicate", async () => {
    seedInvitation("old", { expiresAt: Timestamp.fromMillis(Date.now() - DAY) });
    seedInvitation("new");
    const res = await accept();
    assert.strictEqual(res.status, 200);
    assert.strictEqual(invitationDoc("new").status, "accepted");
    assert.strictEqual(invitationDoc("old").status, "pending");
  });

  it("rolls back the record and invitation when claims cannot be set", async () => {
    seedInvitation("inv-1");
    claimsError = new Error("auth unavailable");
    const res = await accept();
    assert.strictEqual(res.status, 500);
    assert.strictEqual(collectionData("adminUsers").has("uid-1"), false);
    assert.strictEqual(invitationDoc("inv-1").status, "pending");
    assert.strictEqual("acceptedBy" in invitationDoc("inv-1"), false);
  });

  describe("idempotent path (active record with the invited role)", () => {
    beforeEach(() => {
      collectionData("adminUsers").set("uid-1", {
        email: EMAIL,
        role: "admin",
        status: "active",
        createdBy: "boss",
      });
    });

    it("consumes the invitation and re-syncs claims", async () => {
      seedInvitation("inv-1");
      const res = await accept();
      assert.strictEqual(res.status, 200);
      assert.strictEqual(invitationDoc("inv-1").status, "accepted");
      assert.strictEqual(collectionData("adminUsers").get("uid-1")?.createdBy, "boss");
      assert.strictEqual(claimCalls.length, 1);
      assert.deepStrictEqual(auditCalls[0]?.metadata, {
        invitationId: "inv-1",
        idempotent: true,
      });
    });

    it("rejects an expired invitation", async () => {
      seedInvitation("inv-1", { expiresAt: Timestamp.fromMillis(Date.now() - 1000) });
      const res = await accept();
      assert.strictEqual(res.status, 410);
      assert.strictEqual(claimCalls.length, 0);
      assert.strictEqual(invitationDoc("inv-1").status, "pending");
    });

    it("aborts when the invitation is cancelled before the transaction", async () => {
      seedInvitation("inv-1");
      hooks.beforeTransaction = () => {
        invitationDoc("inv-1").status = "cancelled";
      };
      const res = await accept();
      assert.strictEqual(res.status, 409);
      assert.strictEqual(claimCalls.length, 0);
      assert.strictEqual(invitationDoc("inv-1").status, "cancelled");
    });

    it("aborts when the record is disabled before the transaction", async () => {
      seedInvitation("inv-1");
      hooks.beforeTransaction = () => {
        collectionData("adminUsers").get("uid-1")!.status = "disabled";
      };
      const res = await accept();
      assert.strictEqual(res.status, 409);
      assert.strictEqual(claimCalls.length, 0);
      assert.strictEqual(invitationDoc("inv-1").status, "pending");
    });

    it("keeps the record when claims fail and reverts the invitation", async () => {
      seedInvitation("inv-1");
      claimsError = new Error("auth unavailable");
      const res = await accept();
      assert.strictEqual(res.status, 500);
      assert.strictEqual(collectionData("adminUsers").get("uid-1")?.status, "active");
      assert.strictEqual(invitationDoc("inv-1").status, "pending");
    });
  });
});
