import { describe, it, beforeEach, mock } from "node:test";
import assert from "node:assert";
import { NextRequest } from "next/server";
import type {
  KnowledgeActorRef,
  KnowledgeCategoryInput,
  KnowledgeClassificationInput,
} from "@/lib/knowledge-common";

// Route contract coverage for category management and metadata-only
// classification (#253): every route stays behind requireAdminActor and the
// classification payload is forwarded to the non-revisioning data-layer seam.

mock.module("server-only", { namedExports: {} });

mock.module("@/lib/admin-auth", {
  namedExports: {
    requireAdminActor: async (idToken: string) => {
      if (idToken !== "id-token") {
        const error = new Error("Forbidden.") as Error & {
          status: number;
          clientSafe: true;
        };
        error.status = 403;
        error.clientSafe = true;
        throw error;
      }
      return {
        token: { uid: "admin-1", email: "admin@example.test" },
        claims: { admin: true, role: "admin" },
        record: { uid: "admin-1", email: "admin@example.test" },
      };
    },
  },
});

const calls: string[] = [];

mock.module("@/lib/knowledge-admin", {
  namedExports: {
    knowledgeActorOf: () => ({ uid: "admin-1", name: "Admin One" }),
    listKnowledgeCategories: async () => {
      calls.push("list");
      return [{ slug: "brewing", label: "Brewing", builtIn: true }];
    },
    createKnowledgeCategory: async (
      input: KnowledgeCategoryInput,
      actor: KnowledgeActorRef
    ) => {
      calls.push(`create:${input.slug}:${actor.uid}`);
      return { ...input, builtIn: false };
    },
    updateKnowledgeCategory: async (
      slug: string,
      label: string,
      actor: KnowledgeActorRef
    ) => {
      calls.push(`update:${slug}:${label}:${actor.uid}`);
      return { slug, label, builtIn: false };
    },
    deleteKnowledgeCategory: async (slug: string, actor: KnowledgeActorRef) => {
      calls.push(`delete:${slug}:${actor.uid}`);
    },
    updateKnowledgeClassification: async (
      slug: string,
      input: KnowledgeClassificationInput,
      actor: KnowledgeActorRef
    ) => {
      calls.push(`classify:${slug}:${input.category}:${input.documentType}:${actor.uid}`);
      return {
        title: "Test Article",
        slug,
        summary: "",
        category: input.category,
        documentType: input.documentType,
        tags: [],
        bodyMarkdown: "body",
        status: "published",
        version: 7,
        createdAt: "2026-01-01T00:00:00.000Z",
        createdBy: { uid: "admin-1", name: "Admin One" },
        updatedAt: "2026-01-02T00:00:00.000Z",
        updatedBy: { uid: "admin-1", name: "Admin One" },
        publishedAt: "2026-01-01T00:00:00.000Z",
        publishedBy: { uid: "admin-1", name: "Admin One" },
        lastReviewedAt: null,
        ownerRole: "",
      };
    },
  },
});

function req(
  url: string,
  method = "GET",
  body?: unknown,
  authenticated = true,
  token = "id-token"
): NextRequest {
  return new NextRequest(`https://deepdivebrewing.com${url}`, {
    method,
    headers: {
      ...(authenticated ? { authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

beforeEach(() => {
  calls.length = 0;
});

describe("GET/POST /api/admin/knowledge-categories", () => {
  it("rejects unauthenticated category reads and writes", async () => {
    const listRoute = await import("@/app/api/admin/knowledge-categories/route");
    assert.strictEqual(
      (await listRoute.GET(req("/api/admin/knowledge-categories", "GET", undefined, false))).status,
      401
    );
    assert.strictEqual(
      (
        await listRoute.POST(
          req(
            "/api/admin/knowledge-categories",
            "POST",
            { slug: "water-quality", label: "Water Quality" },
            false
          )
        )
      ).status,
      401
    );
    assert.deepStrictEqual(calls, []);
  });

  it("rejects a non-admin actor before parsing or mutating the payload", async () => {
    const route = await import("@/app/api/admin/knowledge-categories/route");
    const response = await route.POST(
      req(
        "/api/admin/knowledge-categories",
        "POST",
        { slug: "water-quality", label: "Water Quality" },
        true,
        "non-admin-token"
      )
    );

    assert.strictEqual(response.status, 403);
    assert.deepStrictEqual(calls, []);
  });

  it("rejects oversized authenticated bodies before parsing or mutating", async () => {
    const route = await import("@/app/api/admin/knowledge-categories/route");
    const response = await route.POST(
      req("/api/admin/knowledge-categories", "POST", {
        slug: "water-quality",
        label: `Water Quality ${"x".repeat(10_000)}`,
      })
    );

    assert.strictEqual(response.status, 413);
    assert.deepStrictEqual(calls, []);
  });

  it("lists and creates categories through the authorized data layer", async () => {
    const route = await import("@/app/api/admin/knowledge-categories/route");
    const list = await route.GET(req("/api/admin/knowledge-categories"));
    assert.strictEqual(list.status, 200);
    assert.deepStrictEqual((await list.json()).categories, [
      { slug: "brewing", label: "Brewing", builtIn: true },
    ]);

    const created = await route.POST(
      req("/api/admin/knowledge-categories", "POST", {
        slug: "water-quality",
        label: "Water Quality",
      })
    );
    assert.strictEqual(created.status, 200);
    assert.deepStrictEqual(calls, ["list", "create:water-quality:admin-1"]);
  });
});

describe("PUT/DELETE /api/admin/knowledge-categories/[slug]", () => {
  it("renames and deletes categories without accepting slug changes", async () => {
    const route = await import(
      "@/app/api/admin/knowledge-categories/[slug]/route"
    );
    const params = { params: Promise.resolve({ slug: "water-quality" }) };

    const renamed = await route.PUT(
      req("/api/admin/knowledge-categories/water-quality", "PUT", {
        slug: "water-quality",
        label: "Water Chemistry",
      }),
      params
    );
    assert.strictEqual(renamed.status, 200);

    const mismatch = await route.PUT(
      req("/api/admin/knowledge-categories/water-quality", "PUT", {
        slug: "other",
        label: "Other",
      }),
      params
    );
    assert.strictEqual(mismatch.status, 400);

    const deleted = await route.DELETE(
      req("/api/admin/knowledge-categories/water-quality", "DELETE"),
      params
    );
    assert.strictEqual(deleted.status, 200);
    assert.deepStrictEqual(calls, [
      "update:water-quality:Water Chemistry:admin-1",
      "delete:water-quality:admin-1",
    ]);
  });
});

describe("POST /api/admin/knowledge/[id]/classification", () => {
  it("requires authentication and forwards only classification metadata", async () => {
    const route = await import(
      "@/app/api/admin/knowledge/[id]/classification/route"
    );
    const params = { params: Promise.resolve({ id: "fermenter-cip" }) };

    assert.strictEqual(
      (
        await route.POST(
          req(
            "/api/admin/knowledge/fermenter-cip/classification",
            "POST",
            { category: "quality-control", documentType: "quick-reference" },
            false
          ),
          params
        )
      ).status,
      401
    );

    const res = await route.POST(
      req("/api/admin/knowledge/fermenter-cip/classification", "POST", {
        category: "quality-control",
        documentType: "quick-reference",
      }),
      params
    );
    assert.strictEqual(res.status, 200);
    const body = await res.json();
    assert.strictEqual(body.article.version, 7);
    assert.deepStrictEqual(calls, [
      "classify:fermenter-cip:quality-control:quick-reference:admin-1",
    ]);
  });

  it("rejects invalid classification payloads before data access", async () => {
    const route = await import(
      "@/app/api/admin/knowledge/[id]/classification/route"
    );
    const res = await route.POST(
      req("/api/admin/knowledge/fermenter-cip/classification", "POST", {
        category: "quality-control",
        documentType: "memo",
      }),
      { params: Promise.resolve({ id: "fermenter-cip" }) }
    );
    assert.strictEqual(res.status, 400);
    assert.deepStrictEqual(calls, []);
  });
});
