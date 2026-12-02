// Shared trade-inquiry rate limiter (finding: the old per-instance `Map`
// reset on cold start and never coordinated across serverless instances).
// One Firestore document per hashed client-IP bucket holds the timestamps of
// recent accepted submissions; a transaction reads and updates it, so every
// instance enforces the same sliding window. The Firestore handle is injected
// so this module stays free of server-only imports and is testable against
// the emulator; `lib/trade-inquiry-rate-limit.ts` wires the real Admin SDK.
import { createHash } from "node:crypto";
import { isIPv4, isIPv6 } from "node:net";
import type { Firestore } from "firebase-admin/firestore";

export const TRADE_INQUIRY_RATE_LIMITS_COLLECTION = "tradeInquiryRateLimits";
export const TRADE_INQUIRY_RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000;
export const TRADE_INQUIRY_RATE_LIMIT_MAX = 5;

// Raw IPs are never stored: the document id is a namespaced SHA-256 of the
// bucket, and the documents expire via the `expiresAt` TTL policy.
const KEY_NAMESPACE = "trade-inquiry-rate-limit:v1:";

function expandIpv6(address: string): number[] | null {
  let addr = address;
  const embedded = addr.match(/(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (embedded) {
    const octets = embedded.slice(1).map(Number);
    const tail = [(octets[0]! << 8) | octets[1]!, (octets[2]! << 8) | octets[3]!]
      .map((n) => n.toString(16))
      .join(":");
    addr = addr.slice(0, embedded.index) + tail;
  }
  const halves = addr.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const fill = halves.length === 2 ? 8 - head.length - tail.length : 0;
  if (fill < 0) return null;
  const groups = [...head, ...Array<string>(fill).fill("0"), ...tail].map(
    (g) => parseInt(g, 16)
  );
  if (groups.length !== 8 || groups.some((g) => !Number.isInteger(g))) {
    return null;
  }
  return groups;
}

// IPv4 is limited per address. IPv6 is limited per /64, the smallest block a
// single subscriber is normally assigned, so rotating addresses inside one
// allocation does not mint a fresh budget. IPv4-mapped IPv6 is treated as
// the IPv4 address. Anything unparseable falls back to its normalized text.
export function tradeInquiryRateLimitBucket(clientIp: string): string {
  const ip = clientIp.trim().toLowerCase();
  if (isIPv4(ip)) return ip;
  const unzoned = ip.split("%")[0]!;
  if (isIPv6(unzoned)) {
    const groups = expandIpv6(unzoned);
    // ::ffff:0:0/96 in any spelling (dotted, hex, fully expanded).
    if (
      groups &&
      groups.slice(0, 5).every((g) => g === 0) &&
      groups[5] === 0xffff
    ) {
      const [hi, lo] = [groups[6]!, groups[7]!];
      return [hi >> 8, hi & 0xff, lo >> 8, lo & 0xff].join(".");
    }
    if (groups) {
      return `${groups
        .slice(0, 4)
        .map((g) => g.toString(16))
        .join(":")}::/64`;
    }
  }
  return ip || "unknown";
}

export function tradeInquiryRateLimitKey(clientIp: string): string {
  return createHash("sha256")
    .update(KEY_NAMESPACE + tradeInquiryRateLimitBucket(clientIp))
    .digest("hex");
}

export interface TradeInquiryRateLimitDecision {
  limited: boolean;
  // Hits still inside the window, including `now` when the request is
  // allowed. Bounded to TRADE_INQUIRY_RATE_LIMIT_MAX entries.
  hits: number[];
}

// Sliding window over stored hit timestamps (epoch ms). Malformed stored
// values are ignored rather than trusted.
export function decideTradeInquiryRateLimit(
  storedHits: unknown,
  now: number
): TradeInquiryRateLimitDecision {
  const recent = (Array.isArray(storedHits) ? storedHits : [])
    .filter(
      (t): t is number =>
        typeof t === "number" &&
        Number.isFinite(t) &&
        now - t < TRADE_INQUIRY_RATE_LIMIT_WINDOW_MS
    )
    .sort((a, b) => a - b)
    .slice(-TRADE_INQUIRY_RATE_LIMIT_MAX);

  if (recent.length >= TRADE_INQUIRY_RATE_LIMIT_MAX) {
    return { limited: true, hits: recent };
  }
  return { limited: false, hits: [...recent, now] };
}

// Returns true when the client has exhausted its budget. Allowed requests
// record their hit in the same transaction, so concurrent requests from any
// instance serialize on the bucket document. Throws when Firestore is
// unavailable — callers must fail closed.
export async function checkTradeInquiryRateLimit(
  db: Firestore,
  clientIp: string,
  now: number = Date.now()
): Promise<boolean> {
  const ref = db
    .collection(TRADE_INQUIRY_RATE_LIMITS_COLLECTION)
    .doc(tradeInquiryRateLimitKey(clientIp));

  return db.runTransaction(async (tx) => {
    const snapshot = await tx.get(ref);
    const decision = decideTradeInquiryRateLimit(
      snapshot.exists ? snapshot.get("hits") : undefined,
      now
    );
    if (!decision.limited) {
      tx.set(ref, {
        hits: decision.hits,
        // TTL field: once the newest hit leaves the window the document is
        // irrelevant and Firestore's TTL policy deletes it.
        expiresAt: new Date(
          Math.max(...decision.hits) + TRADE_INQUIRY_RATE_LIMIT_WINDOW_MS
        ),
      });
    }
    return decision.limited;
  });
}
