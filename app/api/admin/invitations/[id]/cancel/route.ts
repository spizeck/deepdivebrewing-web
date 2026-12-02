import { type NextRequest, NextResponse } from "next/server";
import { normalizeEmail, requireSuperAdminActor } from "@/lib/admin-auth";
import { logAdminAudit } from "@/lib/admin-audit";
import { cancelInvitation } from "@/lib/admin-invitations";
import { serializeAdminInvitation } from "@/lib/admin-serializers";
import { getBearerToken, unauthorizedResponse } from "@/lib/api-auth";
import { apiErrorResponse } from "@/lib/api-error";
import { getRequestId, logError } from "@/lib/log";

interface RouteParams {
  params: Promise<{ id: string }>;
}

export async function POST(req: NextRequest, { params }: RouteParams) {
  const requestId = getRequestId(req.headers);
  const idToken = getBearerToken(req);
  if (!idToken) return unauthorizedResponse();

  try {
    const actor = await requireSuperAdminActor(idToken);
    const { id: invitationId } = await params;

    const result = await cancelInvitation(invitationId, actor.token.uid);
    if (!result.ok) {
      return NextResponse.json(
        { ok: false, error: result.error },
        { status: result.status }
      );
    }

    const { invitation } = result;
    try {
      await logAdminAudit({
        action: "cancel_invitation",
        targetEmail: normalizeEmail(invitation.email),
        newRole: invitation.role,
        actingUid: actor.token.uid,
        actingEmail: normalizeEmail(actor.token.email),
        metadata: { invitationId: invitation.id },
      });
    } catch (auditError) {
      logError("admin_invitation.audit_failed", auditError, {
        invitationId: invitation.id,
        requestId,
      });
    }

    return NextResponse.json({
      ok: true,
      invitation: serializeAdminInvitation(invitation),
    });
  } catch (error) {
    return apiErrorResponse(error, {
      fallback: "Failed to cancel invitation.",
      event: "admin_invitation.cancel_failed",
      context: { requestId },
    });
  }
}
