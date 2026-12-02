import { describe, it } from "node:test";
import assert from "node:assert";
import {
  ADMIN_INVITATION_TTL_MS,
  evaluateInvitationAcceptance,
  getInvitationExpiryMillis,
  isInvitationExpired,
  selectInvitationForAcceptance,
  type InvitationAcceptanceCheck,
} from "@/lib/admin-invitation-policy";
import type { AdminUserRecord, AdminInvitation } from "@/lib/admin-types";

function record(overrides: Partial<AdminUserRecord> = {}): AdminUserRecord {
  return {
    uid: "uid-123",
    email: "a@example.com",
    displayName: "Admin",
    role: "admin",
    status: "active",
    createdAt: {} as FirebaseFirestore.Timestamp,
    createdBy: "inviter",
    ...overrides,
  } as AdminUserRecord;
}

const NOW = Date.parse("2026-06-15T12:00:00Z");
const DAY = 24 * 60 * 60 * 1000;

function ts(millis: number): FirebaseFirestore.Timestamp {
  return { toMillis: () => millis } as FirebaseFirestore.Timestamp;
}

function invitation(
  role: "admin" | "superadmin" = "admin",
  overrides: Partial<AdminInvitation> = {}
): AdminInvitation {
  return {
    id: "invite-1",
    email: "a@example.com",
    role,
    status: "pending",
    invitedBy: "inviter",
    createdAt: ts(NOW - DAY),
    expiresAt: ts(NOW + 6 * DAY),
    ...overrides,
  };
}

describe("evaluateInvitationAcceptance", () => {
  it("proceeds when there is no existing admin record", () => {
    const result = evaluateInvitationAcceptance({
      existingRecord: null,
      invitation: invitation(),
      existingClaims: null,
      isProtectedEmail: false,
      isEmailVerified: true,
      email: "a@example.com",
      now: NOW,
    });
    assert.strictEqual(result.decision, "proceed");
    assert.strictEqual(result.role, "admin");
    assert.strictEqual(result.recordExists, false);
    assert.strictEqual(result.idempotent, false);
  });

  it("proceeds idempotently when the active record already matches the invitation role", () => {
    const result = evaluateInvitationAcceptance({
      existingRecord: record({ role: "admin" }),
      invitation: invitation("admin"),
      existingClaims: null,
      isProtectedEmail: false,
      isEmailVerified: true,
      email: "a@example.com",
      now: NOW,
    });
    assert.strictEqual(result.decision, "proceed");
    assert.strictEqual(result.idempotent, true);
    assert.strictEqual(result.recordExists, true);
  });

  it("rejects when the email is not verified", () => {
    const result = evaluateInvitationAcceptance({
      existingRecord: null,
      invitation: invitation(),
      existingClaims: null,
      isProtectedEmail: false,
      isEmailVerified: false,
      email: "a@example.com",
      now: NOW,
    });
    assert.strictEqual(result.decision, "reject");
    assert.strictEqual(result.status, 403);
  });

  it("rejects when there is no pending invitation", () => {
    const result = evaluateInvitationAcceptance({
      existingRecord: null,
      invitation: null,
      existingClaims: null,
      isProtectedEmail: false,
      isEmailVerified: true,
      email: "a@example.com",
      now: NOW,
    });
    assert.strictEqual(result.decision, "reject");
    assert.strictEqual(result.status, 404);
  });

  it("rejects when the email is the protected bootstrap superadmin", () => {
    const result = evaluateInvitationAcceptance({
      existingRecord: null,
      invitation: invitation(),
      existingClaims: null,
      isProtectedEmail: true,
      isEmailVerified: true,
      email: "a@example.com",
      now: NOW,
    });
    assert.strictEqual(result.decision, "reject");
    assert.strictEqual(result.status, 403);
  });

  it("rejects when the existing admin record is disabled", () => {
    const result = evaluateInvitationAcceptance({
      existingRecord: record({ status: "disabled" }),
      invitation: invitation(),
      existingClaims: null,
      isProtectedEmail: false,
      isEmailVerified: true,
      email: "a@example.com",
      now: NOW,
    });
    assert.strictEqual(result.decision, "reject");
    assert.strictEqual(result.status, 409);
  });

  it("rejects when the active record has a different role than the invitation", () => {
    const result = evaluateInvitationAcceptance({
      existingRecord: record({ role: "admin" }),
      invitation: invitation("superadmin"),
      existingClaims: null,
      isProtectedEmail: false,
      isEmailVerified: true,
      email: "a@example.com",
      now: NOW,
    });
    assert.strictEqual(result.decision, "reject");
    assert.strictEqual(result.status, 409);
  });

  it("rejects a disabled admin even when the invitation is for superadmin", () => {
    const result = evaluateInvitationAcceptance({
      existingRecord: record({ status: "disabled", role: "admin" }),
      invitation: invitation("superadmin"),
      existingClaims: null,
      isProtectedEmail: false,
      isEmailVerified: true,
      email: "a@example.com",
      now: NOW,
    });
    assert.strictEqual(result.decision, "reject");
    assert.strictEqual(result.status, 409);
  });

  function check(
    overrides: Partial<InvitationAcceptanceCheck> = {}
  ): InvitationAcceptanceCheck {
    return {
      existingRecord: null,
      invitation: invitation(),
      existingClaims: null,
      isProtectedEmail: false,
      isEmailVerified: true,
      email: "a@example.com",
      now: NOW,
      ...overrides,
    };
  }

  it("rejects an expired invitation with 410", () => {
    const result = evaluateInvitationAcceptance(
      check({ invitation: invitation("admin", { expiresAt: ts(NOW - 1) }) })
    );
    assert.strictEqual(result.decision, "reject");
    assert.strictEqual(result.status, 410);
  });

  it("rejects at the exact expiry instant", () => {
    const result = evaluateInvitationAcceptance(
      check({ invitation: invitation("admin", { expiresAt: ts(NOW) }) })
    );
    assert.strictEqual(result.decision, "reject");
    assert.strictEqual(result.status, 410);
  });

  it("rejects an expired invitation on the idempotent existing-record path", () => {
    const result = evaluateInvitationAcceptance(
      check({
        existingRecord: record({ role: "admin" }),
        invitation: invitation("admin", { expiresAt: ts(NOW - 1) }),
      })
    );
    assert.strictEqual(result.decision, "reject");
    assert.strictEqual(result.status, 410);
  });

  it("expires a legacy invitation without expiresAt at createdAt + TTL", () => {
    const stale = invitation("admin", {
      expiresAt: undefined,
      createdAt: ts(NOW - ADMIN_INVITATION_TTL_MS - 1),
    });
    const fresh = invitation("admin", {
      expiresAt: undefined,
      createdAt: ts(NOW - DAY),
    });
    assert.strictEqual(
      evaluateInvitationAcceptance(check({ invitation: stale })).decision,
      "reject"
    );
    assert.strictEqual(
      evaluateInvitationAcceptance(check({ invitation: fresh })).decision,
      "proceed"
    );
  });

  it("fails closed when an invitation has no readable timestamps", () => {
    const broken = invitation("admin", {
      expiresAt: undefined,
      createdAt: {} as FirebaseFirestore.Timestamp,
    });
    assert.strictEqual(getInvitationExpiryMillis(broken), null);
    assert.strictEqual(isInvitationExpired(broken, NOW), true);
    const result = evaluateInvitationAcceptance(check({ invitation: broken }));
    assert.strictEqual(result.decision, "reject");
    assert.strictEqual(result.status, 410);
  });

  for (const status of ["cancelled", "accepted"] as const) {
    it(`rejects a ${status} invitation with 409`, () => {
      const result = evaluateInvitationAcceptance(
        check({ invitation: invitation("admin", { status }) })
      );
      assert.strictEqual(result.decision, "reject");
      assert.strictEqual(result.status, 409);
    });

    it(`rejects a ${status} invitation even when an active matching record exists`, () => {
      const result = evaluateInvitationAcceptance(
        check({
          existingRecord: record({ role: "admin" }),
          invitation: invitation("admin", { status }),
        })
      );
      assert.strictEqual(result.decision, "reject");
      assert.strictEqual(result.status, 409);
    });
  }

  it("rejects when the invitation email differs from the caller's email", () => {
    const result = evaluateInvitationAcceptance(
      check({ invitation: invitation("admin", { email: "other@example.com" }) })
    );
    assert.strictEqual(result.decision, "reject");
    assert.strictEqual(result.status, 403);
  });

  it("rejects when the caller has no email", () => {
    const result = evaluateInvitationAcceptance(check({ email: "" }));
    assert.strictEqual(result.decision, "reject");
    assert.strictEqual(result.status, 403);
  });
});

describe("selectInvitationForAcceptance", () => {
  it("prefers the unexpired invitation that expires last", () => {
    const expired = invitation("admin", { id: "old", expiresAt: ts(NOW - DAY) });
    const soon = invitation("admin", { id: "soon", expiresAt: ts(NOW + DAY) });
    const later = invitation("admin", { id: "later", expiresAt: ts(NOW + 3 * DAY) });
    assert.strictEqual(
      selectInvitationForAcceptance([expired, soon, later], NOW)?.id,
      "later"
    );
  });

  it("returns an expired pending invitation when none are live", () => {
    const expired = invitation("admin", { id: "old", expiresAt: ts(NOW - DAY) });
    assert.strictEqual(selectInvitationForAcceptance([expired], NOW)?.id, "old");
  });

  it("ignores non-pending invitations", () => {
    const cancelled = invitation("admin", { status: "cancelled" });
    assert.strictEqual(selectInvitationForAcceptance([cancelled], NOW), null);
    assert.strictEqual(selectInvitationForAcceptance([], NOW), null);
  });
});
