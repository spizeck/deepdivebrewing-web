import { describe, it, beforeEach, mock } from "node:test";
import assert from "node:assert";
import { NextRequest } from "next/server";
import { Timestamp } from "firebase-admin/firestore";
import { collectionData, fakeDb, resetFakeFirestore } from "./fake-invitation-firestore";

// The cancel route is superadmin-only, flips only pending invitations to
// cancelled, and records a cancel_invitation audit entry.

mock.module("server-only", { namedExports: {} });

mock.module("@/lib/firebase-admin-db", {
  namedExports: { getFirebaseAdminDb: () => fakeDb },
});

class AdminAuthError extends Error {
  readonly clientSafe = true as const;
  constructor(
    message: string,
    public readonly status: number
  ) {
    super(message);
    this.name = "AdminAuthError";
  }
}

let actorRole: "admin" | "superadmin" | "invalid" = "superadmin";

mock.module("@/lib/admin-auth", {
  namedExports: {
    AdminAuthError,
    normalizeEmail: (email: string | null | undefined) =>
      (email ?? "").trim().toLowerCase(),
    requireSuperAdminActor: async () => {
      if (actorRole === "invalid") {
        throw new AdminAuthError("Invalid or expired ID token.", 401);
      }
      if (actorRole !== "superadmin") {
        throw new AdminAuthError("This action requires superadmin access.", 403);
      }
      return {
        token: { uid: "super-1", email: "Super@Example.test", role: "superadmin" },
        record: { uid: "super-1", role: "superadmin", status: "active" },
      };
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

function seedInvitation(id: string, overrides: Record<string, unknown> = {}) {
  collectionData("adminInvitations").set(id, {
    email: "invitee@example.test",
    role: "admin",
    status: "pending",
    invitedBy: "super-1",
    createdAt: Timestamp.fromMillis(Date.now() - 1000),
    expiresAt: Timestamp.fromMillis(Date.now() + 1000 * 60 * 60),
    ...overrides,
  });
}

async function cancel(id: string, withToken = true) {
  const { POST } = await import("@/app/api/admin/invitations/[id]/cancel/route");
  return POST(
    new NextRequest(`http://localhost/api/admin/invitations/${id}/cancel`, {
      method: "POST",
      headers: withToken ? { Authorization: "Bearer token" } : {},
    }),
    { params: Promise.resolve({ id }) }
  );
}

beforeEach(() => {
  resetFakeFirestore();
  auditCalls.length = 0;
  actorRole = "superadmin";
});

describe("POST /api/admin/invitations/[id]/cancel", () => {
  it("cancels a pending invitation and writes an audit entry", async () => {
    seedInvitation("inv-1");
    const res = await cancel("inv-1");
    assert.strictEqual(res.status, 200);
    const body = await res.json();
    assert.strictEqual(body.invitation.status, "cancelled");
    const doc = collectionData("adminInvitations").get("inv-1")!;
    assert.strictEqual(doc.status, "cancelled");
    assert.strictEqual(doc.cancelledBy, "super-1");
    assert.ok(doc.cancelledAt instanceof Timestamp);
    assert.deepStrictEqual(auditCalls, [
      {
        action: "cancel_invitation",
        targetEmail: "invitee@example.test",
        newRole: "admin",
        actingUid: "super-1",
        actingEmail: "super@example.test",
        metadata: { invitationId: "inv-1" },
      },
    ]);
  });

  it("cancels an expired pending invitation", async () => {
    seedInvitation("inv-1", { expiresAt: Timestamp.fromMillis(Date.now() - 1000) });
    const res = await cancel("inv-1");
    assert.strictEqual(res.status, 200);
    assert.strictEqual(collectionData("adminInvitations").get("inv-1")!.status, "cancelled");
  });

  it("requires a bearer token", async () => {
    seedInvitation("inv-1");
    const res = await cancel("inv-1", false);
    assert.strictEqual(res.status, 401);
    assert.strictEqual(collectionData("adminInvitations").get("inv-1")!.status, "pending");
    assert.strictEqual(auditCalls.length, 0);
  });

  it("rejects an invalid token", async () => {
    actorRole = "invalid";
    seedInvitation("inv-1");
    const res = await cancel("inv-1");
    assert.strictEqual(res.status, 401);
    assert.strictEqual(collectionData("adminInvitations").get("inv-1")!.status, "pending");
  });

  it("rejects a non-superadmin admin", async () => {
    actorRole = "admin";
    seedInvitation("inv-1");
    const res = await cancel("inv-1");
    assert.strictEqual(res.status, 403);
    assert.strictEqual(collectionData("adminInvitations").get("inv-1")!.status, "pending");
    assert.strictEqual(auditCalls.length, 0);
  });

  it("returns 404 for an unknown invitation", async () => {
    const res = await cancel("missing");
    assert.strictEqual(res.status, 404);
    assert.strictEqual(auditCalls.length, 0);
  });

  for (const status of ["accepted", "cancelled"] as const) {
    it(`refuses to cancel an ${status} invitation`, async () => {
      seedInvitation("inv-1", { status });
      const res = await cancel("inv-1");
      assert.strictEqual(res.status, 409);
      assert.strictEqual(collectionData("adminInvitations").get("inv-1")!.status, status);
      assert.strictEqual(auditCalls.length, 0);
    });
  }
});
