import type { AdminRole, AdminUserRecord, AdminInvitation } from "@/lib/admin-types";
import type { AdminClaims } from "@/lib/admin-common";

// How long a pending invitation stays acceptable. A superadmin resend
// renews it; otherwise the invitee must be invited again.
export const ADMIN_INVITATION_TTL_DAYS = 7;
export const ADMIN_INVITATION_TTL_MS = ADMIN_INVITATION_TTL_DAYS * 24 * 60 * 60 * 1000;

export function timestampToMillis(value: unknown): number | null {
  if (value === undefined || value === null) return null;
  let millis: number;
  if (typeof (value as { toMillis?: unknown }).toMillis === "function") {
    millis = (value as { toMillis: () => number }).toMillis();
  } else if (value instanceof Date) {
    millis = value.getTime();
  } else if (typeof value === "string" || typeof value === "number") {
    millis = new Date(value).getTime();
  } else {
    return null;
  }
  return Number.isFinite(millis) ? millis : null;
}

// Invitations created before `expiresAt` existed expire at createdAt + TTL.
// Returns null when neither timestamp is readable; callers treat that as
// expired (fail closed).
export function getInvitationExpiryMillis(
  invitation: Pick<AdminInvitation, "expiresAt" | "createdAt">
): number | null {
  const explicit = timestampToMillis(invitation.expiresAt);
  if (explicit !== null) return explicit;
  const created = timestampToMillis(invitation.createdAt);
  return created === null ? null : created + ADMIN_INVITATION_TTL_MS;
}

export function isInvitationExpired(
  invitation: Pick<AdminInvitation, "expiresAt" | "createdAt">,
  now: number
): boolean {
  const expiry = getInvitationExpiryMillis(invitation);
  return expiry === null || now >= expiry;
}

// With several pending invitations for one email, prefer the unexpired one
// that expires last; otherwise return any pending one so acceptance can
// explain that it expired.
export function selectInvitationForAcceptance(
  invitations: AdminInvitation[],
  now: number
): AdminInvitation | null {
  const pending = invitations.filter((inv) => inv.status === "pending");
  if (pending.length === 0) return null;
  const live = pending
    .filter((inv) => !isInvitationExpired(inv, now))
    .sort(
      (a, b) =>
        (getInvitationExpiryMillis(b) ?? 0) - (getInvitationExpiryMillis(a) ?? 0)
    );
  return live[0] ?? pending[0];
}

export interface InvitationAcceptanceCheck {
  existingRecord: AdminUserRecord | null;
  invitation: AdminInvitation | null;
  existingClaims: AdminClaims | null;
  isProtectedEmail: boolean;
  isEmailVerified: boolean;
  // Normalized verified email of the caller; must equal the invitation's.
  email: string;
  now: number;
}

export interface InvitationAcceptanceProceed {
  decision: "proceed";
  role: AdminRole;
  idempotent: boolean;
  recordExists: boolean;
}

export interface InvitationAcceptanceReject {
  decision: "reject";
  status: number;
  error: string;
}

export type InvitationAcceptanceResult =
  | InvitationAcceptanceProceed
  | InvitationAcceptanceReject;

export function evaluateInvitationAcceptance(
  check: InvitationAcceptanceCheck
): InvitationAcceptanceResult {
  if (!check.isEmailVerified) {
    return {
      decision: "reject",
      status: 403,
      error: "Email must be verified to accept an invitation.",
    };
  }

  if (!check.invitation) {
    return {
      decision: "reject",
      status: 404,
      error: "No pending invitation was found for this account.",
    };
  }

  if (check.isProtectedEmail) {
    return {
      decision: "reject",
      status: 403,
      error: "This account cannot accept an invitation.",
    };
  }

  if (check.invitation.status !== "pending") {
    return {
      decision: "reject",
      status: 409,
      error: "This invitation is no longer pending.",
    };
  }

  if (!check.email || check.invitation.email !== check.email) {
    return {
      decision: "reject",
      status: 403,
      error: "This invitation was issued to a different email address.",
    };
  }

  if (isInvitationExpired(check.invitation, check.now)) {
    return {
      decision: "reject",
      status: 410,
      error: "This invitation has expired. Ask a superadmin to resend it.",
    };
  }

  if (check.existingRecord?.status === "disabled") {
    return {
      decision: "reject",
      status: 409,
      error:
        "This account is disabled. Ask a superadmin to reactivate it from the Access panel.",
    };
  }

  if (check.existingRecord?.status === "active") {
    if (check.existingRecord.role !== check.invitation.role) {
      return {
        decision: "reject",
        status: 409,
        error:
          "This account already has administrator access with a different role. Ask a superadmin to change your role.",
      };
    }

    return {
      decision: "proceed",
      role: check.existingRecord.role,
      idempotent: true,
      recordExists: true,
    };
  }

  return {
    decision: "proceed",
    role: check.invitation.role,
    idempotent: false,
    recordExists: false,
  };
}
