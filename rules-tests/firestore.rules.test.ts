import { after, before, beforeEach, describe, it } from "node:test";
import fs from "node:fs";
import path from "node:path";
import {
  assertFails,
  assertSucceeds,
  initializeTestEnvironment,
  type RulesTestContext,
  type RulesTestEnvironment,
} from "@firebase/rules-unit-testing";
import {
  addDoc,
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  query,
  setDoc,
  updateDoc,
  where,
} from "firebase/firestore";

// Each rules test file uses its own demo project: node:test runs test files
// in parallel, and clearFirestore() only wipes the caller's project, so
// separate projectIds keep the suites isolated on the shared emulator.
const PROJECT_ID = "demo-deepdivebrewing-web-firestore";

let testEnv: RulesTestEnvironment;

function adminContext(
  uid: string,
  role: "admin" | "superadmin"
): RulesTestContext {
  return testEnv.authenticatedContext(uid, { admin: true, role });
}

function seedAdminRecord(
  uid: string,
  role: "admin" | "superadmin",
  status: "active" | "disabled"
): Promise<void> {
  return testEnv.withSecurityRulesDisabled(async (ctx) => {
    await setDoc(doc(ctx.firestore(), "adminUsers", uid), {
      uid,
      email: `${uid}@example.com`,
      role,
      status,
    });
  });
}

function seedBeer(
  slug: string,
  isPublic: boolean
): Promise<void> {
  return testEnv.withSecurityRulesDisabled(async (ctx) => {
    await setDoc(doc(ctx.firestore(), "beers", slug), {
      slug,
      name: slug,
      isPublic,
      sortOrder: 1,
    });
  });
}

const validTradeLead = {
  businessName: "Test Venue",
  contactName: "Test Contact",
  email: "venue@example.com",
  phoneOrWhatsapp: "+599 000 0000",
  venueType: "bar",
  message: "We would like to carry your beer.",
  status: "new",
  source: "trade_form",
  createdAt: 0,
  updatedAt: 0,
};

before(async () => {
  testEnv = await initializeTestEnvironment({
    projectId: PROJECT_ID,
    firestore: {
      rules: fs.readFileSync(path.join(process.cwd(), "firestore.rules"), "utf8"),
      host: "127.0.0.1",
      port: 8180,
    },
  });
});

after(async () => {
  await testEnv.cleanup();
});

beforeEach(async () => {
  await testEnv.clearFirestore();
});

describe("beers and venues content writes", () => {
  it("allows an active admin with matching claims to write", async () => {
    await seedAdminRecord("admin1", "admin", "active");
    const db = adminContext("admin1", "admin").firestore();
    await assertSucceeds(
      setDoc(doc(db, "beers", "new-beer"), { slug: "new-beer", name: "New", isPublic: true })
    );
    await assertSucceeds(
      setDoc(doc(db, "venues", "new-venue"), { slug: "new-venue", name: "Venue", island: "saba", isPublic: true })
    );
  });

  it("requires a canonical island value on venue writes (Issue #134)", async () => {
    await seedAdminRecord("admin1", "admin", "active");
    const db = adminContext("admin1", "admin").firestore();

    for (const island of ["saba", "sxm", "statia"]) {
      await assertSucceeds(
        setDoc(doc(db, "venues", `ok-${island}`), { slug: `ok-${island}`, island, isPublic: true })
      );
    }

    // Missing, free-text, and locality-shaped islands are all rejected —
    // "Philipsburg" must never be storable as an island again.
    await assertFails(
      setDoc(doc(db, "venues", "no-island"), { slug: "no-island", name: "V", isPublic: true })
    );
    await assertFails(
      setDoc(doc(db, "venues", "bad-island"), { slug: "bad-island", island: "Philipsburg", isPublic: true })
    );
    await assertFails(
      setDoc(doc(db, "venues", "bad-island-2"), { slug: "bad-island-2", island: "bonaire", isPublic: true })
    );

    // An update that keeps the merged doc's valid island is allowed.
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), "venues", "existing"), { slug: "existing", island: "sxm", isPublic: true });
    });
    await assertSucceeds(
      updateDoc(doc(db, "venues", "existing"), { name: "Renamed" })
    );
  });

  it("allows an active superadmin with matching claims to write", async () => {
    await seedAdminRecord("super1", "superadmin", "active");
    const db = adminContext("super1", "superadmin").firestore();
    await assertSucceeds(
      setDoc(doc(db, "beers", "new-beer"), { slug: "new-beer", name: "New", isPublic: true })
    );
  });

  it("denies a stale admin claim when the adminUsers record is missing", async () => {
    const db = adminContext("ghost", "admin").firestore();
    await assertFails(
      setDoc(doc(db, "beers", "new-beer"), { slug: "new-beer", name: "New", isPublic: true })
    );
    await assertFails(setDoc(doc(db, "meta", "siteRebuild"), { lastTriggeredAt: 1 }));
  });

  it("denies a stale superadmin claim when the adminUsers record is missing", async () => {
    const db = adminContext("ghost", "superadmin").firestore();
    await assertFails(
      setDoc(doc(db, "beers", "new-beer"), { slug: "new-beer", name: "New", isPublic: true })
    );
  });

  it("denies a stale admin claim when the record is disabled", async () => {
    await seedAdminRecord("admin1", "admin", "disabled");
    const db = adminContext("admin1", "admin").firestore();
    await assertFails(
      setDoc(doc(db, "beers", "new-beer"), { slug: "new-beer", name: "New", isPublic: true })
    );
  });

  it("denies a stale superadmin claim when the record is disabled", async () => {
    await seedAdminRecord("super1", "superadmin", "disabled");
    const db = adminContext("super1", "superadmin").firestore();
    await assertFails(
      setDoc(doc(db, "beers", "new-beer"), { slug: "new-beer", name: "New", isPublic: true })
    );
  });

  it("denies a stale superadmin claim after demotion (record says admin)", async () => {
    await seedAdminRecord("demoted", "admin", "active");
    const db = adminContext("demoted", "superadmin").firestore();
    await assertFails(
      setDoc(doc(db, "beers", "new-beer"), { slug: "new-beer", name: "New", isPublic: true })
    );
  });

  it("denies a stale admin claim after promotion (record says superadmin)", async () => {
    await seedAdminRecord("promoted", "superadmin", "active");
    const db = adminContext("promoted", "admin").firestore();
    await assertFails(
      setDoc(doc(db, "beers", "new-beer"), { slug: "new-beer", name: "New", isPublic: true })
    );
  });

  it("denies an admin claim with no role claim", async () => {
    await seedAdminRecord("norole", "admin", "active");
    const db = testEnv.authenticatedContext("norole", { admin: true }).firestore();
    await assertFails(
      setDoc(doc(db, "beers", "new-beer"), { slug: "new-beer", name: "New", isPublic: true })
    );
  });

  it("denies unauthenticated and ordinary authenticated writes", async () => {
    const anonDb = testEnv.unauthenticatedContext().firestore();
    await assertFails(
      setDoc(doc(anonDb, "beers", "new-beer"), { slug: "new-beer", name: "New", isPublic: true })
    );

    const userDb = testEnv.authenticatedContext("plain-user").firestore();
    await assertFails(
      setDoc(doc(userDb, "beers", "new-beer"), { slug: "new-beer", name: "New", isPublic: true })
    );
  });
});

describe("reads", () => {
  it("keeps public document reads open to everyone", async () => {
    await seedBeer("public-beer", true);
    await seedBeer("private-beer", false);

    const anonDb = testEnv.unauthenticatedContext().firestore();
    await assertSucceeds(getDoc(doc(anonDb, "beers", "public-beer")));
    await assertFails(getDoc(doc(anonDb, "beers", "private-beer")));
    await assertSucceeds(
      getDocs(query(collection(anonDb, "beers"), where("isPublic", "==", true)))
    );
  });

  it("lets an active admin read non-public docs but not a disabled admin", async () => {
    await seedBeer("private-beer", false);
    await seedAdminRecord("admin1", "admin", "active");
    await seedAdminRecord("admin2", "admin", "disabled");

    const activeDb = adminContext("admin1", "admin").firestore();
    await assertSucceeds(getDoc(doc(activeDb, "beers", "private-beer")));
    await assertSucceeds(getDocs(query(collection(activeDb, "beers"))));

    const disabledDb = adminContext("admin2", "admin").firestore();
    await assertFails(getDoc(doc(disabledDb, "beers", "private-beer")));
  });
});

describe("meta collection", () => {
  it("requires an active matching admin record for rebuild metadata", async () => {
    await seedAdminRecord("admin1", "admin", "active");
    const db = adminContext("admin1", "admin").firestore();
    await assertSucceeds(
      setDoc(doc(db, "meta", "siteRebuild"), { lastTriggeredAt: 1 }, { merge: true })
    );
    await assertSucceeds(getDoc(doc(db, "meta", "siteRebuild")));
  });
});

describe("superadmin collections", () => {
  it("lets an active superadmin manage adminUsers and invitations", async () => {
    await seedAdminRecord("super1", "superadmin", "active");
    const db = adminContext("super1", "superadmin").firestore();
    await assertSucceeds(
      setDoc(doc(db, "adminUsers", "other"), { uid: "other", role: "admin", status: "active" })
    );
    await assertSucceeds(
      setDoc(doc(db, "adminInvitations", "inv1"), { email: "x@example.com", status: "pending" })
    );
    await assertSucceeds(
      addDoc(collection(db, "adminAuditLogs"), { action: "update_admin" })
    );
  });

  it("denies admin collections to admins, stale claims, and non-admins", async () => {
    await seedAdminRecord("admin1", "admin", "active");
    await seedAdminRecord("demoted", "admin", "active");

    const adminDb = adminContext("admin1", "admin").firestore();
    await assertFails(getDoc(doc(adminDb, "adminUsers", "admin1")));
    await assertFails(
      setDoc(doc(adminDb, "adminUsers", "other"), { uid: "other", role: "admin" })
    );

    // Invitation lifecycle state (status, expiresAt) is superadmin/server
    // only: an admin cannot revive a cancelled or expired invitation.
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), "adminInvitations", "inv-cancelled"), {
        email: "x@example.com",
        status: "cancelled",
        expiresAt: new Date(0),
      });
    });
    await assertFails(getDoc(doc(adminDb, "adminInvitations", "inv-cancelled")));
    await assertFails(
      updateDoc(doc(adminDb, "adminInvitations", "inv-cancelled"), {
        status: "pending",
        expiresAt: new Date(Date.now() + 86_400_000),
      })
    );
    await assertFails(
      setDoc(doc(adminDb, "adminInvitations", "inv-new"), {
        email: "admin1@example.com",
        role: "superadmin",
        status: "pending",
      })
    );

    // Stale superadmin claim whose record now says "admin".
    const staleDb = adminContext("demoted", "superadmin").firestore();
    await assertFails(getDoc(doc(staleDb, "adminUsers", "admin1")));

    const userDb = testEnv.authenticatedContext("plain-user").firestore();
    await assertFails(getDoc(doc(userDb, "adminUsers", "admin1")));
  });

  it("keeps audit logs immutable even for active superadmins", async () => {
    await seedAdminRecord("super1", "superadmin", "active");
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), "adminAuditLogs", "log1"), { action: "update_admin" });
    });
    const db = adminContext("super1", "superadmin").firestore();
    await assertSucceeds(getDoc(doc(db, "adminAuditLogs", "log1")));
    await assertFails(updateDoc(doc(db, "adminAuditLogs", "log1"), { action: "x" }));
  });
});

describe("tradeInquiryRateLimits denies all client access", () => {
  const bucket = {
    hits: [Date.now()],
    expiresAt: new Date(Date.now() + 10 * 60 * 1000),
  };

  async function seedBucket(): Promise<void> {
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), "tradeInquiryRateLimits", "b1"), bucket);
    });
  }

  it("denies unauthenticated and non-admin reads and writes", async () => {
    await seedBucket();
    for (const db of [
      testEnv.unauthenticatedContext().firestore(),
      testEnv.authenticatedContext("visitor1").firestore(),
    ]) {
      await assertFails(getDoc(doc(db, "tradeInquiryRateLimits", "b1")));
      await assertFails(getDocs(collection(db, "tradeInquiryRateLimits")));
      await assertFails(setDoc(doc(db, "tradeInquiryRateLimits", "b2"), bucket));
      // Resetting one's own budget must be impossible.
      await assertFails(updateDoc(doc(db, "tradeInquiryRateLimits", "b1"), { hits: [] }));
      await assertFails(deleteDoc(doc(db, "tradeInquiryRateLimits", "b1")));
    }
  });

  it("denies even active superadmins — buckets are server-only via the Admin SDK", async () => {
    await seedAdminRecord("super1", "superadmin", "active");
    await seedBucket();
    const db = adminContext("super1", "superadmin").firestore();
    await assertFails(getDoc(doc(db, "tradeInquiryRateLimits", "b1")));
    await assertFails(setDoc(doc(db, "tradeInquiryRateLimits", "b2"), bucket));
    await assertFails(deleteDoc(doc(db, "tradeInquiryRateLimits", "b1")));
  });
});

describe("tradeLeads denies all client access", () => {
  it("denies unauthenticated creates, even with the persisted schema", async () => {
    const db = testEnv.unauthenticatedContext().firestore();
    await assertFails(addDoc(collection(db, "tradeLeads"), validTradeLead));
  });

  it("denies unauthenticated reads", async () => {
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), "tradeLeads", "lead1"), validTradeLead);
    });
    const db = testEnv.unauthenticatedContext().firestore();
    await assertFails(getDoc(doc(db, "tradeLeads", "lead1")));
    await assertFails(getDocs(collection(db, "tradeLeads")));
  });

  it("denies authenticated non-admin creates and reads", async () => {
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), "tradeLeads", "lead1"), validTradeLead);
    });
    const db = testEnv.authenticatedContext("visitor1").firestore();
    await assertFails(addDoc(collection(db, "tradeLeads"), validTradeLead));
    await assertFails(getDoc(doc(db, "tradeLeads", "lead1")));
  });

  it("denies even active admins — leads are written/read server-side only", async () => {
    await seedAdminRecord("admin1", "admin", "active");
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), "tradeLeads", "lead1"), validTradeLead);
    });
    const db = adminContext("admin1", "admin").firestore();
    await assertFails(getDoc(doc(db, "tradeLeads", "lead1")));
    await assertFails(addDoc(collection(db, "tradeLeads"), validTradeLead));
    await assertFails(
      updateDoc(doc(db, "tradeLeads", "lead1"), { status: "contacted" })
    );
    await assertFails(
      deleteDoc(doc(db, "tradeLeads", "lead1"))
    );
  });

  // Issue #150: lead history lives in a `activities` subcollection that is
  // part of the same PII boundary — server-only via the Admin SDK.
  it("denies all client access to the lead activities subcollection", async () => {
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), "tradeLeads", "lead1"), validTradeLead);
      await setDoc(
        doc(ctx.firestore(), "tradeLeads", "lead1", "activities", "a1"),
        { type: "note", seq: 0 }
      );
    });

    const anonDb = testEnv.unauthenticatedContext().firestore();
    await assertFails(
      getDoc(doc(anonDb, "tradeLeads", "lead1", "activities", "a1"))
    );
    await assertFails(
      getDocs(collection(anonDb, "tradeLeads", "lead1", "activities"))
    );
    await assertFails(
      addDoc(collection(anonDb, "tradeLeads", "lead1", "activities"), {
        type: "note",
      })
    );

    await seedAdminRecord("admin1", "admin", "active");
    const db = adminContext("admin1", "admin").firestore();
    await assertFails(
      getDoc(doc(db, "tradeLeads", "lead1", "activities", "a1"))
    );
    await assertFails(
      addDoc(collection(db, "tradeLeads", "lead1", "activities"), {
        type: "note",
      })
    );
  });

  // Issue #152: email bodies/threading live in a `communications`
  // subcollection — inside the same deny-all PII boundary as activities.
  it("denies all client access to the lead communications subcollection", async () => {
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), "tradeLeads", "lead1"), validTradeLead);
      await setDoc(
        doc(ctx.firestore(), "tradeLeads", "lead1", "communications", "c1"),
        { channel: "email", direction: "outbound" }
      );
    });

    const anonDb = testEnv.unauthenticatedContext().firestore();
    await assertFails(
      getDoc(doc(anonDb, "tradeLeads", "lead1", "communications", "c1"))
    );
    await assertFails(
      getDocs(collection(anonDb, "tradeLeads", "lead1", "communications"))
    );
    await assertFails(
      addDoc(collection(anonDb, "tradeLeads", "lead1", "communications"), {
        channel: "email",
      })
    );

    await seedAdminRecord("admin1", "admin", "active");
    const db = adminContext("admin1", "admin").firestore();
    await assertFails(
      getDoc(doc(db, "tradeLeads", "lead1", "communications", "c1"))
    );
    await assertFails(
      addDoc(collection(db, "tradeLeads", "lead1", "communications"), {
        channel: "email",
      })
    );
  });
});

const validPayment = {
  purpose: "brewery_tour",
  description: "Brewery Tour",
  amountMinor: 4000,
  currency: "usd",
  customerName: "Test Customer",
  status: "awaiting_payment",
  createdAt: 0,
  updatedAt: 0,
};

describe("payments deny all client access (Issue #155)", () => {
  it("denies unauthenticated reads and writes", async () => {
    const db = testEnv.unauthenticatedContext().firestore();
    await assertFails(setDoc(doc(db, "payments", "p1"), validPayment));
    await assertFails(getDoc(doc(db, "payments", "p1")));
    await assertFails(getDocs(collection(db, "payments")));
  });

  it("denies authenticated non-admin access", async () => {
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), "payments", "p1"), validPayment);
    });
    const db = testEnv.authenticatedContext("visitor1").firestore();
    await assertFails(getDoc(doc(db, "payments", "p1")));
    await assertFails(setDoc(doc(db, "payments", "p2"), validPayment));
  });

  it("denies even active admins — payments are server-only via the Admin SDK", async () => {
    await seedAdminRecord("admin1", "admin", "active");
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), "payments", "p1"), validPayment);
    });
    const db = adminContext("admin1", "admin").firestore();
    await assertFails(getDoc(doc(db, "payments", "p1")));
    await assertFails(setDoc(doc(db, "payments", "p2"), validPayment));
    await assertFails(
      updateDoc(doc(db, "payments", "p1"), { status: "paid" })
    );
    await assertFails(deleteDoc(doc(db, "payments", "p1")));
  });

  it("denies all client access to the payment events subcollection", async () => {
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), "payments", "p1"), validPayment);
      await setDoc(
        doc(ctx.firestore(), "payments", "p1", "events", "e1"),
        { type: "payment_created", seq: 0 }
      );
    });

    const anonDb = testEnv.unauthenticatedContext().firestore();
    await assertFails(getDoc(doc(anonDb, "payments", "p1", "events", "e1")));
    await assertFails(
      getDocs(collection(anonDb, "payments", "p1", "events"))
    );
    await assertFails(
      addDoc(collection(anonDb, "payments", "p1", "events"), {
        type: "payment_created",
      })
    );

    await seedAdminRecord("admin1", "admin", "active");
    const db = adminContext("admin1", "admin").firestore();
    await assertFails(getDoc(doc(db, "payments", "p1", "events", "e1")));
    await assertFails(
      addDoc(collection(db, "payments", "p1", "events"), {
        type: "payment_created",
      })
    );
  });

  it("denies all client access to stripeEvents dedupe markers", async () => {
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), "stripeEvents", "evt_1"), {
        result: "applied",
      });
    });

    const anonDb = testEnv.unauthenticatedContext().firestore();
    await assertFails(getDoc(doc(anonDb, "stripeEvents", "evt_1")));
    await assertFails(
      setDoc(doc(anonDb, "stripeEvents", "evt_2"), { result: "applied" })
    );

    await seedAdminRecord("admin1", "admin", "active");
    const db = adminContext("admin1", "admin").firestore();
    await assertFails(getDoc(doc(db, "stripeEvents", "evt_1")));
    await assertFails(
      setDoc(doc(db, "stripeEvents", "evt_2"), { result: "applied" })
    );
    await assertFails(deleteDoc(doc(db, "stripeEvents", "evt_1")));
  });
});

describe("QuickBooks collections deny all client access (issue #161)", () => {
  const collections = [
    "qboConnections",
    "qboOauthStates",
    "qboConfig",
    "qboSyncRecords",
    "qboReconState",
    "stripePayouts",
    "qboAccountingProposals",
  ];

  it("denies unauthenticated and non-admin reads and writes", async () => {
    const anonDb = testEnv.unauthenticatedContext().firestore();
    const userDb = testEnv.authenticatedContext("visitor1").firestore();
    for (const name of collections) {
      await assertFails(getDoc(doc(anonDb, name, "doc1")));
      await assertFails(getDocs(collection(anonDb, name)));
      await assertFails(setDoc(doc(anonDb, name, "doc1"), { x: 1 }));
      await assertFails(getDoc(doc(userDb, name, "doc1")));
      await assertFails(setDoc(doc(userDb, name, "doc1"), { x: 1 }));
    }
  });

  it("denies even active admins — these collections are server-only", async () => {
    await seedAdminRecord("admin1", "admin", "active");
    const db = adminContext("admin1", "admin").firestore();
    for (const name of collections) {
      await assertFails(getDoc(doc(db, name, "doc1")));
      await assertFails(setDoc(doc(db, name, "doc1"), { x: 1 }));
      await assertFails(updateDoc(doc(db, name, "doc1"), { x: 2 }));
      await assertFails(deleteDoc(doc(db, name, "doc1")));
    }
  });
});

describe("knowledgeArticles deny all client access (issue #201)", () => {
  it("denies unauthenticated and non-admin reads and writes", async () => {
    const anonDb = testEnv.unauthenticatedContext().firestore();
    const userDb = testEnv.authenticatedContext("visitor1").firestore();
    for (const db of [anonDb, userDb]) {
      await assertFails(getDoc(doc(db, "knowledgeArticles", "some-sop")));
      await assertFails(getDocs(collection(db, "knowledgeArticles")));
      await assertFails(
        setDoc(doc(db, "knowledgeArticles", "some-sop"), { title: "x" })
      );
      await assertFails(
        getDoc(
          doc(db, "knowledgeArticles", "some-sop", "versions", "v001")
        )
      );
      await assertFails(
        setDoc(doc(db, "knowledgeArticles", "some-sop", "versions", "v002"), {
          version: 2,
        })
      );
    }
  });

  it("denies even active admins — content flows through the Admin SDK", async () => {
    await seedAdminRecord("admin1", "admin", "active");
    const db = adminContext("admin1", "admin").firestore();
    await assertFails(getDoc(doc(db, "knowledgeArticles", "some-sop")));
    await assertFails(
      setDoc(doc(db, "knowledgeArticles", "some-sop"), { title: "x" })
    );
    await assertFails(
      updateDoc(doc(db, "knowledgeArticles", "some-sop"), { title: "y" })
    );
    await assertFails(deleteDoc(doc(db, "knowledgeArticles", "some-sop")));
    await assertFails(
      getDoc(doc(db, "knowledgeArticles", "some-sop", "versions", "v001"))
    );
  });
});
