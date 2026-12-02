import { type NextRequest, NextResponse } from "next/server";
import {
  isProtectedAdmin,
  normalizeEmail,
  verifyAdminIdToken,
} from "@/lib/admin-auth";
import { getFirebaseAdminAuth } from "@/lib/firebase-admin-auth";
import { logAdminAudit } from "@/lib/admin-audit";
import {
  commitInvitationAcceptance,
  getPendingInvitationByEmail,
  revertInvitationAcceptance,
} from "@/lib/admin-invitations";
import { getAdminUser } from "@/lib/admin-users";
import {
  evaluateInvitationAcceptance,
  type InvitationAcceptanceCheck,
} from "@/lib/admin-invitation-policy";
import { getBearerToken, unauthorizedResponse } from "@/lib/api-auth";
import { apiErrorResponse } from "@/lib/api-error";
import { getRequestId, logError } from "@/lib/log";

// Lifecycle exception: this route intentionally does NOT require an existing
// active adminUsers record — its purpose is to create that record (and set
// claims) when an invited user accepts. Authorization is the verified-email +
// pending, unexpired invitation policy in evaluateInvitationAcceptance
// instead, which still rejects an existing disabled record. The policy is
// re-run inside the acceptance transaction against fresh reads.
export async function POST(req: NextRequest) {
  const requestId = getRequestId(req.headers);
  const idToken = getBearerToken(req);
  if (!idToken) return unauthorizedResponse();

  try {
    const decoded = await verifyAdminIdToken(idToken);
    const email = normalizeEmail(decoded.email);
    const now = Date.now();
    const invitation = await getPendingInvitationByEmail(email, now);
    const existingRecord = await getAdminUser(decoded.uid);

    const check: InvitationAcceptanceCheck = {
      existingRecord,
      invitation,
      existingClaims: null,
      isProtectedEmail: isProtectedAdmin(email),
      isEmailVerified: !!decoded.email_verified,
      email,
      now,
    };

    const result = evaluateInvitationAcceptance(check);

    if (result.decision === "reject") {
      return NextResponse.json({ ok: false, error: result.error }, { status: result.status });
    }

    const invitationId = invitation!.id;
    const commit = await commitInvitationAcceptance({
      invitationId,
      uid: decoded.uid,
      email,
      displayName: decoded.name,
      isProtectedEmail: check.isProtectedEmail,
      isEmailVerified: check.isEmailVerified,
      expected: { role: result.role, idempotent: result.idempotent },
    });

    if (!commit.ok) {
      return NextResponse.json({ ok: false, error: commit.error }, { status: commit.status });
    }

    // Claims are set only after the transaction commits. On the idempotent
    // path they re-sync with the existing active record's role.
    try {
      await getFirebaseAdminAuth().setCustomUserClaims(decoded.uid, {
        admin: true,
        role: result.role,
      });
    } catch (error) {
      // Best-effort rollback: without working claims a newly created record
      // should not remain, and the invitation should be retryable.
      try {
        await revertInvitationAcceptance(invitationId, decoded.uid, !result.idempotent);
      } catch (rollbackError) {
        logError("admin_invitation.accept_rollback_failed", rollbackError, {
          invitationId,
          requestId,
        });
      }
      throw error;
    }

    await logAdminAudit({
      action: "accept_invitation",
      targetUid: decoded.uid,
      targetEmail: email,
      newRole: result.role,
      newStatus: "active",
      actingUid: decoded.uid,
      actingEmail: email,
      metadata: result.idempotent
        ? { invitationId, idempotent: true }
        : { invitationId },
    });

    return NextResponse.json({
      ok: true,
      message: "Invitation accepted.",
      uid: decoded.uid,
      role: result.role,
    });
  } catch (error) {
    return apiErrorResponse(error, {
      fallback: "Failed to accept invitation.",
      event: "admin_invitation.accept_failed",
      context: { requestId },
    });
  }
}
