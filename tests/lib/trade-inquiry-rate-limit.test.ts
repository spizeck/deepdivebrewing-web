import { describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import type { Firestore } from "firebase-admin/firestore";
import {
  checkTradeInquiryRateLimit,
  decideTradeInquiryRateLimit,
  tradeInquiryRateLimitBucket,
  tradeInquiryRateLimitKey,
  TRADE_INQUIRY_RATE_LIMITS_COLLECTION,
  TRADE_INQUIRY_RATE_LIMIT_MAX,
  TRADE_INQUIRY_RATE_LIMIT_WINDOW_MS,
} from "@/lib/trade-inquiry-rate-limit-common";

const WINDOW = TRADE_INQUIRY_RATE_LIMIT_WINDOW_MS;
const MAX = TRADE_INQUIRY_RATE_LIMIT_MAX;

describe("decideTradeInquiryRateLimit", () => {
  it("allows up to the max within the window, then limits", () => {
    let hits: unknown = undefined;
    const now = 1_000_000;
    for (let i = 0; i < MAX; i++) {
      const decision = decideTradeInquiryRateLimit(hits, now + i);
      assert.equal(decision.limited, false, `request ${i + 1} should pass`);
      hits = decision.hits;
    }
    const sixth = decideTradeInquiryRateLimit(hits, now + MAX);
    assert.equal(sixth.limited, true);
    assert.equal(sixth.hits.length, MAX);
  });

  it("drops hits older than the window (sliding window)", () => {
    const now = 10 * WINDOW;
    const stale = Array.from({ length: MAX }, (_, i) => now - WINDOW - i);
    const decision = decideTradeInquiryRateLimit(stale, now);
    assert.deepEqual(decision, { limited: false, hits: [now] });
  });

  it("counts a hit exactly one window old as expired", () => {
    const now = 5 * WINDOW;
    const hits = [now - WINDOW, ...Array(MAX - 1).fill(now - 1)];
    assert.equal(decideTradeInquiryRateLimit(hits, now).limited, false);
  });

  it("ignores malformed stored values instead of trusting them", () => {
    const now = 1_000_000;
    for (const stored of [undefined, null, "x", { 0: now }, [now, "1", NaN, null]]) {
      const decision = decideTradeInquiryRateLimit(stored, now);
      assert.equal(decision.limited, false);
    }
    assert.deepEqual(
      decideTradeInquiryRateLimit([now - 1, "1", NaN, null], now).hits,
      [now - 1, now]
    );
  });

  it("keeps stored hits bounded to the max", () => {
    const now = 1_000_000;
    const many = Array.from({ length: 50 }, (_, i) => now - i);
    const decision = decideTradeInquiryRateLimit(many, now);
    assert.equal(decision.limited, true);
    assert.equal(decision.hits.length, MAX);
  });
});

describe("tradeInquiryRateLimitBucket", () => {
  it("keys IPv4 per address", () => {
    assert.equal(tradeInquiryRateLimitBucket(" 203.0.113.10 "), "203.0.113.10");
  });

  it("treats IPv4-mapped IPv6 as the IPv4 address", () => {
    assert.equal(tradeInquiryRateLimitBucket("::ffff:203.0.113.10"), "203.0.113.10");
  });

  it("treats hex and fully expanded IPv4-mapped spellings as the IPv4 address", () => {
    for (const spelling of [
      "::ffff:cb00:710a",
      "0:0:0:0:0:ffff:cb00:710a",
      "0000:0000:0000:0000:0000:FFFF:203.0.113.10",
    ]) {
      assert.equal(tradeInquiryRateLimitBucket(spelling), "203.0.113.10", spelling);
    }
    assert.notEqual(
      tradeInquiryRateLimitBucket("::ffff:cb00:710a"),
      tradeInquiryRateLimitBucket("::ffff:c633:6401")
    );
  });

  it("keys IPv6 per /64 so rotating within one allocation shares a budget", () => {
    const a = tradeInquiryRateLimitBucket("2001:db8:1:2:aaaa::1");
    const b = tradeInquiryRateLimitBucket("2001:0DB8:0001:0002:ffff:eeee:dddd:cccc");
    const c = tradeInquiryRateLimitBucket("2001:db8:1:3::1");
    assert.equal(a, "2001:db8:1:2::/64");
    assert.equal(a, b);
    assert.notEqual(a, c);
    assert.equal(tradeInquiryRateLimitBucket("::1"), "0:0:0:0::/64");
    assert.equal(tradeInquiryRateLimitBucket("fe80::1%eth0"), "fe80:0:0:0::/64");
    assert.equal(
      tradeInquiryRateLimitBucket("64:ff9b::203.0.113.10"),
      "64:ff9b:0:0::/64"
    );
  });

  it("falls back to normalized text for unparseable values", () => {
    assert.equal(tradeInquiryRateLimitBucket("unknown"), "unknown");
    assert.equal(tradeInquiryRateLimitBucket("  "), "unknown");
    assert.equal(tradeInquiryRateLimitBucket("Not-An-IP"), "not-an-ip");
  });
});

describe("tradeInquiryRateLimitKey", () => {
  it("is a stable SHA-256 hex digest that never contains the raw IP", () => {
    const key = tradeInquiryRateLimitKey("203.0.113.10");
    assert.match(key, /^[0-9a-f]{64}$/);
    assert.equal(key, tradeInquiryRateLimitKey("203.0.113.10"));
    assert.ok(!key.includes("203"));
    assert.notEqual(key, tradeInquiryRateLimitKey("203.0.113.11"));
    assert.equal(
      tradeInquiryRateLimitKey("2001:db8:1:2::1"),
      tradeInquiryRateLimitKey("2001:db8:1:2::2")
    );
  });
});

// Minimal in-memory stand-in for the Admin SDK surface the limiter uses. Two
// "instances" sharing one store model two serverless instances sharing
// Firestore — the property the old per-process Map lacked.
function fakeFirestore(store: Map<string, Record<string, unknown>>) {
  const writes: { path: string; data: Record<string, unknown> }[] = [];
  const db = {
    collection: (name: string) => ({
      doc: (id: string) => ({ path: `${name}/${id}` }),
    }),
    runTransaction: async <T>(
      fn: (tx: unknown) => Promise<T>
    ): Promise<T> => {
      const pending: { path: string; data: Record<string, unknown> }[] = [];
      const tx = {
        get: async (ref: { path: string }) => {
          const data = store.get(ref.path);
          return {
            exists: data !== undefined,
            get: (field: string) => data?.[field],
          };
        },
        set: (ref: { path: string }, data: Record<string, unknown>) => {
          pending.push({ path: ref.path, data });
        },
      };
      const result = await fn(tx);
      for (const w of pending) {
        store.set(w.path, w.data);
        writes.push(w);
      }
      return result;
    },
  };
  return { db: db as unknown as Firestore, writes };
}

describe("checkTradeInquiryRateLimit", () => {
  it("shares one budget across instances and limits the sixth request", async () => {
    const store = new Map<string, Record<string, unknown>>();
    const instanceA = fakeFirestore(store);
    const instanceB = fakeFirestore(store);
    const now = 1_700_000_000_000;
    const results: boolean[] = [];
    for (let i = 0; i < MAX + 1; i++) {
      const db = i % 2 === 0 ? instanceA.db : instanceB.db;
      results.push(await checkTradeInquiryRateLimit(db, "203.0.113.10", now + i));
    }
    assert.deepEqual(results, [false, false, false, false, false, true]);
    assert.equal(
      await checkTradeInquiryRateLimit(instanceA.db, "198.51.100.7", now),
      false,
      "another client keeps its own budget"
    );
  });

  it("stores only hashed keys, bounded hits, and a TTL expiresAt", async () => {
    const store = new Map<string, Record<string, unknown>>();
    const { db, writes } = fakeFirestore(store);
    const now = 1_700_000_000_000;
    await checkTradeInquiryRateLimit(db, "203.0.113.10", now);
    assert.equal(writes.length, 1);
    const [write] = writes;
    assert.equal(
      write!.path,
      `${TRADE_INQUIRY_RATE_LIMITS_COLLECTION}/${tradeInquiryRateLimitKey("203.0.113.10")}`
    );
    assert.deepEqual(Object.keys(write!.data).sort(), ["expiresAt", "hits"]);
    assert.deepEqual(write!.data.hits, [now]);
    assert.deepEqual(write!.data.expiresAt, new Date(now + WINDOW));
    assert.ok(!JSON.stringify(write!.data).includes("203.0.113.10"));
  });

  it("does not write when limited, and recovers once the window passes", async () => {
    const store = new Map<string, Record<string, unknown>>();
    const { db, writes } = fakeFirestore(store);
    const now = 1_700_000_000_000;
    for (let i = 0; i < MAX; i++) {
      await checkTradeInquiryRateLimit(db, "203.0.113.10", now);
    }
    const before = writes.length;
    assert.equal(await checkTradeInquiryRateLimit(db, "203.0.113.10", now + 1), true);
    assert.equal(writes.length, before);
    assert.equal(
      await checkTradeInquiryRateLimit(db, "203.0.113.10", now + WINDOW),
      false
    );
  });

  it("propagates store failures so callers can fail closed", async () => {
    const db = {
      collection: () => ({ doc: () => ({}) }),
      runTransaction: async () => {
        throw new Error("UNAVAILABLE");
      },
    } as unknown as Firestore;
    await assert.rejects(checkTradeInquiryRateLimit(db, "203.0.113.10"), /UNAVAILABLE/);
  });
});

describe("isTradeInquiryRateLimited (server wiring)", () => {
  it("logs and rethrows when Firestore is unavailable", async () => {
    mock.module("server-only", { namedExports: {} });
    const logged: { event: string; context: unknown }[] = [];
    mock.module("@/lib/log", {
      namedExports: {
        logError: (event: string, _error: unknown, context: unknown) => {
          logged.push({ event, context });
        },
      },
    });
    mock.module("@/lib/firebase-admin-db", {
      namedExports: {
        getFirebaseAdminDb: () => {
          throw new Error("Firebase Admin is not configured");
        },
      },
    });
    const { isTradeInquiryRateLimited } = await import(
      "@/lib/trade-inquiry-rate-limit"
    );
    await assert.rejects(
      isTradeInquiryRateLimited("203.0.113.10", "req-7"),
      /not configured/
    );
    assert.deepEqual(logged, [
      {
        event: "trade_inquiry.rate_limit_unavailable",
        context: { requestId: "req-7" },
      },
    ]);
  });
});
