// Emulator integration test for the shared trade-inquiry rate limiter: runs
// the real Admin SDK transaction against the Firestore emulator started by
// `npm run test:rules`. Two independent Admin apps stand in for two
// serverless instances — the old per-process Map gave each its own budget.
import { after, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { deleteApp, initializeApp, type App } from "firebase-admin/app";
import { getFirestore, Timestamp, type Firestore } from "firebase-admin/firestore";
import {
  checkTradeInquiryRateLimit,
  tradeInquiryRateLimitKey,
  TRADE_INQUIRY_RATE_LIMITS_COLLECTION,
  TRADE_INQUIRY_RATE_LIMIT_MAX,
  TRADE_INQUIRY_RATE_LIMIT_WINDOW_MS,
} from "../lib/trade-inquiry-rate-limit-common";

// Own demo project so clearing data cannot race the other rules suites.
const PROJECT_ID = "demo-deepdivebrewing-web-ratelimit";

let apps: App[] = [];
let instanceA: Firestore;
let instanceB: Firestore;

before(() => {
  process.env.FIRESTORE_EMULATOR_HOST ??= "127.0.0.1:8180";
  apps = ["rate-limit-a", "rate-limit-b"].map((name) =>
    initializeApp({ projectId: PROJECT_ID }, name)
  );
  instanceA = getFirestore(apps[0]!);
  instanceB = getFirestore(apps[1]!);
});

after(async () => {
  await Promise.all(apps.map((app) => deleteApp(app)));
});

beforeEach(async () => {
  const docs = await instanceA.collection(TRADE_INQUIRY_RATE_LIMITS_COLLECTION).listDocuments();
  await Promise.all(docs.map((ref) => ref.delete()));
});

describe("shared trade-inquiry rate limit (Firestore emulator)", () => {
  it("returns limited on the sixth request even when spread across instances", async () => {
    const now = Date.now();
    const results: boolean[] = [];
    for (let i = 0; i <= TRADE_INQUIRY_RATE_LIMIT_MAX; i++) {
      const db = i % 2 === 0 ? instanceA : instanceB;
      results.push(await checkTradeInquiryRateLimit(db, "203.0.113.10", now + i));
    }
    assert.deepEqual(results, [false, false, false, false, false, true]);
  });

  it("admits exactly the max under concurrent bursts from both instances", async () => {
    const now = Date.now();
    const results = await Promise.all(
      Array.from({ length: 12 }, (_, i) =>
        checkTradeInquiryRateLimit(i % 2 ? instanceA : instanceB, "198.51.100.7", now)
      )
    );
    assert.equal(results.filter((limited) => !limited).length, TRADE_INQUIRY_RATE_LIMIT_MAX);
  });

  it("persists a hashed id, bounded hits, and a Timestamp expiresAt for the TTL policy", async () => {
    const now = Date.now();
    await checkTradeInquiryRateLimit(instanceA, "203.0.113.10", now);
    const snap = await instanceB
      .collection(TRADE_INQUIRY_RATE_LIMITS_COLLECTION)
      .doc(tradeInquiryRateLimitKey("203.0.113.10"))
      .get();
    assert.ok(snap.exists);
    assert.deepEqual(Object.keys(snap.data()!).sort(), ["expiresAt", "hits"]);
    assert.deepEqual(snap.get("hits"), [now]);
    const expiresAt = snap.get("expiresAt");
    assert.ok(expiresAt instanceof Timestamp);
    assert.equal(expiresAt.toMillis(), now + TRADE_INQUIRY_RATE_LIMIT_WINDOW_MS);
    assert.ok(!snap.id.includes("203.0.113.10"));
  });

  it("allows the client again once its hits leave the window", async () => {
    const now = Date.now();
    for (let i = 0; i < TRADE_INQUIRY_RATE_LIMIT_MAX; i++) {
      await checkTradeInquiryRateLimit(instanceA, "203.0.113.10", now);
    }
    assert.equal(await checkTradeInquiryRateLimit(instanceB, "203.0.113.10", now + 1), true);
    assert.equal(
      await checkTradeInquiryRateLimit(
        instanceB,
        "203.0.113.10",
        now + TRADE_INQUIRY_RATE_LIMIT_WINDOW_MS
      ),
      false
    );
  });
});
