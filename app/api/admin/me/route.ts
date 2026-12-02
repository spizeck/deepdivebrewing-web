import { type NextRequest, NextResponse } from "next/server";
import { getAdminClaims, verifyAdminIdToken } from "@/lib/admin-auth";
import { getProtectedAdminEmail, isProtectedAdmin } from "@/lib/admin-common";
import { recordPermissions } from "@/lib/admin-permissions";
import { checkAdminActorRecord } from "@/lib/admin-policy";
import { getAdminUser } from "@/lib/admin-users";
import { getPendingInvitationByEmail } from "@/lib/admin-invitations";
import { getBearerToken, unauthorizedResponse } from "@/lib/api-auth";
import { isClientSafeError } from "@/lib/api-error";
import { getRequestId, logError } from "@/lib/log";

export async function GET(req: NextRequest) {
  const requestId = getRequestId(req.headers);
  const idToken = getBearerToken(req);
  if (!idToken) {
    return unauthorizedResponse("Missing bearer token.");
  }

  try {
    const decoded = await verifyAdminIdToken(idToken);
    const claims = getAdminClaims(decoded);
    const adminRecord = await getAdminUser(decoded.uid);

    if (claims) {
      // Claims alone are not sufficient: the record must exist, be active, and
      // agree on role (same invariant as requireAdminActor).
      const check = checkAdminActorRecord({ claims, record: adminRecord });
      if (!check.allowed) {
        return NextResponse.json(
          {
            ok: false,
            isAdmin: false,
            disabled: adminRecord?.status === "disabled",
            error: check.error,
            email: decoded.email,
          },
          { status: 403 }
        );
      }

      return NextResponse.json({
        ok: true,
        isAdmin: true,
        isSuperAdmin: claims.role === "superadmin",
        role: claims.role,
        // Effective capability set from the live record (superadmin => all).
        // Clients use this to decide what to render; enforcement stays
        // server-side on every protected route.
        permissions: recordPermissions(adminRecord),
        uid: decoded.uid,
        email: decoded.email,
      });
    }

    // No admin claim yet; indicate whether this account is the configured bootstrap email
    // or has a pending invitation.
    const isBootstrapEmail =
      !!decoded.email_verified &&
      !!getProtectedAdminEmail() &&
      isProtectedAdmin(decoded.email);
    const pendingInvitation =
      decoded.email_verified && decoded.email
        ? await getPendingInvitationByEmail(decoded.email)
        : null;

    return NextResponse.json({
      ok: true,
      isAdmin: false,
      isBootstrapEmail,
      // An expired invitation is still surfaced so acceptance can explain
      // that it expired; the accept route rejects it.
      pendingInvitation: pendingInvitation
        ? { id: pendingInvitation.id, email: pendingInvitation.email, role: pendingInvitation.role }
        : null,
      email: decoded.email,
    });
  } catch (error) {
    const message = isClientSafeError(error) ? error.message : "Authentication failed.";
    if (!isClientSafeError(error)) {
      logError("admin_me.unexpected", error, { requestId });
    }
    return NextResponse.json({ ok: false, error: message }, { status: 401 });
  }
}
