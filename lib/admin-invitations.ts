import "server-only";
import { getFirebaseAdminDb } from "@/lib/firebase-admin-db";
import { normalizeEmail } from "@/lib/admin-common";
import {
  ADMIN_INVITATION_TTL_MS,
  evaluateInvitationAcceptance,
  selectInvitationForAcceptance,
} from "@/lib/admin-invitation-policy";
import type {
  AdminInvitation,
  AdminRole,
  AdminUserRecord,
} from "@/lib/admin-types";
import { FieldValue, Timestamp } from "firebase-admin/firestore";

const COLLECTION = "adminInvitations";

export function getAdminInvitationsCollection() {
  return getFirebaseAdminDb().collection(COLLECTION);
}

export async function createInvitation(
  email: string,
  role: AdminRole,
  invitedByUid: string
): Promise<AdminInvitation> {
  const normalized = normalizeEmail(email);
  const ref = getAdminInvitationsCollection().doc();
  const createdAt = Timestamp.now();
  const data: Omit<AdminInvitation, "id"> = {
    email: normalized,
    role,
    status: "pending",
    invitedBy: invitedByUid,
    createdAt,
    expiresAt: invitationExpiryFrom(createdAt.toMillis()),
  };
  await ref.set(data);
  return { id: ref.id, ...data };
}

export function invitationExpiryFrom(nowMillis: number): Timestamp {
  return Timestamp.fromMillis(nowMillis + ADMIN_INVITATION_TTL_MS);
}

// Duplicate pending invitations for one email can exist; pick the one
// acceptance should use (see selectInvitationForAcceptance).
export async function getPendingInvitationByEmail(
  email: string,
  now: number = Date.now()
): Promise<AdminInvitation | null> {
  const snapshot = await getAdminInvitationsCollection()
    .where("email", "==", normalizeEmail(email))
    .where("status", "==", "pending")
    .get();
  const invitations = snapshot.docs.map((doc) => ({
    id: doc.id,
    ...(doc.data() as Omit<AdminInvitation, "id">),
  }));
  return selectInvitationForAcceptance(invitations, now);
}

export async function listPendingInvitations(): Promise<AdminInvitation[]> {
  const snapshot = await getAdminInvitationsCollection()
    .where("status", "==", "pending")
    .orderBy("createdAt", "asc")
    .get();
  return snapshot.docs.map((doc) => ({
    id: doc.id,
    ...(doc.data() as Omit<AdminInvitation, "id">),
  }));
}

export async function getInvitationById(
  id: string
): Promise<AdminInvitation | null> {
  const doc = await getAdminInvitationsCollection().doc(id).get();
  if (!doc.exists) return null;
  return { id: doc.id, ...(doc.data() as Omit<AdminInvitation, "id">) };
}

export async function recordInvitationEmailAttempt(
  id: string,
  status: "sent" | "failed",
  messageId?: string
): Promise<void> {
  const payload: Record<string, unknown> = {
    emailStatus: status,
    lastEmailAttemptAt: Timestamp.now(),
  };
  if (status === "failed") {
    payload.messageId = FieldValue.delete();
  } else if (messageId) {
    payload.messageId = messageId;
  }
  await getAdminInvitationsCollection().doc(id).update(payload);
}

export type InvitationMutationResult =
  | { ok: true; invitation: AdminInvitation }
  | { ok: false; status: number; error: string };

export interface CommitInvitationAcceptanceInput {
  invitationId: string;
  uid: string;
  email: string;
  displayName?: string;
  isProtectedEmail: boolean;
  isEmailVerified: boolean;
  // The decision the route reached from its pre-transaction reads. The
  // transaction re-evaluates against fresh reads and aborts if it differs.
  expected: { role: AdminRole; idempotent: boolean };
}

const ACCEPTANCE_CHANGED_ERROR =
  "This invitation or account changed while it was being accepted. Please try again.";

// Re-reads the invitation and the caller's adminUsers record inside the
// transaction and re-runs the acceptance policy, so a concurrent cancel,
// accept, expiry, or record change aborts instead of being overwritten.
export async function commitInvitationAcceptance(
  input: CommitInvitationAcceptanceInput
): Promise<InvitationMutationResult> {
  const db = getFirebaseAdminDb();
  const invitationRef = db.collection(COLLECTION).doc(input.invitationId);
  const userRef = db.collection("adminUsers").doc(input.uid);

  return db.runTransaction(async (tx) => {
    const invitationSnap = await tx.get(invitationRef);
    const userSnap = await tx.get(userRef);
    // Taken after the reads, per attempt, so expiry is checked against the
    // time the transaction actually commits from (including retries).
    const nowMillis = Date.now();
    if (!invitationSnap.exists) {
      return {
        ok: false as const,
        status: 404,
        error: "No pending invitation was found for this account.",
      };
    }
    const invitation: AdminInvitation = {
      id: invitationSnap.id,
      ...(invitationSnap.data() as Omit<AdminInvitation, "id">),
    };
    const existingRecord = userSnap.exists
      ? ({
          uid: userSnap.id,
          ...(userSnap.data() as Omit<AdminUserRecord, "uid">),
        } as AdminUserRecord)
      : null;

    const result = evaluateInvitationAcceptance({
      existingRecord,
      invitation,
      existingClaims: null,
      isProtectedEmail: input.isProtectedEmail,
      isEmailVerified: input.isEmailVerified,
      email: input.email,
      now: nowMillis,
    });
    if (result.decision === "reject") {
      return { ok: false as const, status: result.status, error: result.error };
    }
    if (
      result.idempotent !== input.expected.idempotent ||
      result.role !== input.expected.role
    ) {
      return { ok: false as const, status: 409, error: ACCEPTANCE_CHANGED_ERROR };
    }

    const now = Timestamp.fromMillis(nowMillis);
    if (!result.idempotent) {
      tx.set(userRef, {
        email: input.email,
        role: result.role,
        status: "active",
        createdAt: now,
        createdBy: input.uid,
        updatedAt: now,
        updatedBy: input.uid,
        lastLoginAt: now,
        ...(input.displayName ? { displayName: input.displayName } : {}),
      });
    }
    tx.update(invitationRef, {
      status: "accepted",
      acceptedAt: now,
      acceptedBy: input.uid,
    });
    return {
      ok: true as const,
      invitation: { ...invitation, status: "accepted" as const },
    };
  });
}

// Best-effort undo when claims cannot be set after a committed acceptance.
// Only reverts an invitation this uid accepted, and only deletes the
// adminUsers record when this acceptance created it.
export async function revertInvitationAcceptance(
  invitationId: string,
  uid: string,
  deleteCreatedRecord: boolean
): Promise<void> {
  const db = getFirebaseAdminDb();
  const invitationRef = db.collection(COLLECTION).doc(invitationId);
  const userRef = db.collection("adminUsers").doc(uid);
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(invitationRef);
    const data = snap.exists ? (snap.data() as Partial<AdminInvitation>) : null;
    if (deleteCreatedRecord) tx.delete(userRef);
    if (data?.status === "accepted" && data.acceptedBy === uid) {
      tx.update(invitationRef, {
        status: "pending",
        acceptedAt: FieldValue.delete(),
        acceptedBy: FieldValue.delete(),
      });
    }
  });
}

export async function cancelInvitation(
  invitationId: string,
  cancelledByUid: string
): Promise<InvitationMutationResult> {
  const db = getFirebaseAdminDb();
  const ref = db.collection(COLLECTION).doc(invitationId);
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) {
      return { ok: false as const, status: 404, error: "Invitation not found." };
    }
    const invitation: AdminInvitation = {
      id: snap.id,
      ...(snap.data() as Omit<AdminInvitation, "id">),
    };
    if (invitation.status !== "pending") {
      return {
        ok: false as const,
        status: 409,
        error: "Only pending invitations can be cancelled.",
      };
    }
    const now = Timestamp.now();
    tx.update(ref, {
      status: "cancelled",
      cancelledAt: now,
      cancelledBy: cancelledByUid,
    });
    return {
      ok: true as const,
      invitation: {
        ...invitation,
        status: "cancelled" as const,
        cancelledAt: now,
        cancelledBy: cancelledByUid,
      },
    };
  });
}
