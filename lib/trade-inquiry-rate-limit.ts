import "server-only";
import { getFirebaseAdminDb } from "@/lib/firebase-admin-db";
import { logError } from "@/lib/log";
import { checkTradeInquiryRateLimit } from "@/lib/trade-inquiry-rate-limit-common";

// Server-side rate limiter for POST /api/trade-inquiry, shared across all
// serverless instances via Firestore. A store failure is logged and rethrown
// so the request pipeline fails closed (503) instead of skipping the limit.
export async function isTradeInquiryRateLimited(
  clientIp: string,
  requestId: string
): Promise<boolean> {
  try {
    return await checkTradeInquiryRateLimit(getFirebaseAdminDb(), clientIp);
  } catch (error) {
    logError("trade_inquiry.rate_limit_unavailable", error, { requestId });
    throw error;
  }
}
