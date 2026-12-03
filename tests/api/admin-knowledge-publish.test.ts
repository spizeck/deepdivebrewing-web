import { describe, it, beforeEach, mock } from "node:test";
import assert from "node:assert";
import { NextRequest } from "next/server";
import type {
  KnowledgeActorRef,
  KnowledgeArticleInput,
  KnowledgeArticleView,
} from "@/lib/knowledge-common";

// Route contract coverage for atomic publish (#251): the endpoint requires
// the complete article input plus the client's idempotency id and forwards
// both to the data layer unchanged.

mock.module("server-only", { namedExports: {} });

mock.module("@/lib/admin-auth", {
  namedExports: {
    requireAdminActor: async () => ({
      token: { uid: "admin-1", email: "admin@example.test" },
      claims: { admin: true, role: "admin" },
      record: { uid: "admin-1", email: "admin@example.test" },
    }),
  },
});

const publishCalls: {
  slug: string;
  input: KnowledgeArticleInput | null;
  actor: KnowledgeActorRef;
  clientRequestId: string;
}[] = [];

const publishedArticle: KnowledgeArticleView = {
  title: "Test Article",
  slug: "lautering-test",
  summary: "Test summary",
  category: "brewery-operations",
  documentType: "sop",
  tags: ["test"],
  bodyMarkdown: "## Procedure\n\nBody.\n",
  status: "published",
  version: 2,
  createdAt: "2026-01-01T00:00:00.000Z",
  createdBy: { uid: "admin-1", name: "Admin One" },
  updatedAt: "2026-01-02T00:00:00.000Z",
  updatedBy: { uid: "admin-1", name: "Admin One" },
  publishedAt: "2026-01-02T00:00:00.000Z",
  publishedBy: { uid: "admin-1", name: "Admin One" },
  lastReviewedAt: null,
  ownerRole: "",
};

mock.module("@/lib/knowledge-admin", {
  namedExports: {
    knowledgeActorOf: () => ({ uid: "admin-1", name: "Admin One" }),
    publishKnowledgeArticle: async (
      slug: string,
      input: KnowledgeArticleInput | null,
      actor: KnowledgeActorRef,
      clientRequestId: string
    ) => {
      publishCalls.push({ slug, input, actor, clientRequestId });
      return publishedArticle;
    },
  },
});

function input(): KnowledgeArticleInput {
  return {
    title: "Test Article",
    slug: "lautering-test",
    summary: "Test summary",
    category: "brewery-operations",
    documentType: "sop",
    tags: ["test"],
    bodyMarkdown: "## Procedure\n\nBody.\n",
  };
}

function req(body?: string): NextRequest {
  return new NextRequest(
    "https://deepdivebrewing.com/api/admin/knowledge/lautering-test/publish",
    {
      method: "POST",
      headers: {
        authorization: "Bearer id-token",
        ...(body ? { "content-type": "application/json" } : {}),
      },
      body,
    }
  );
}

function params(id = "lautering-test") {
  return { params: Promise.resolve({ id }) };
}

beforeEach(() => {
  publishCalls.length = 0;
});

describe("POST /api/admin/knowledge/[id]/publish", () => {
  it("rejects unauthenticated calls", async () => {
    const { POST } = await import(
      "@/app/api/admin/knowledge/[id]/publish/route"
    );
    const res = await POST(
      new NextRequest(
        "https://deepdivebrewing.com/api/admin/knowledge/lautering-test/publish",
        { method: "POST" }
      ),
      params()
    );
    assert.strictEqual(res.status, 401);
    assert.strictEqual(publishCalls.length, 0);
  });

  it("rejects invalid JSON and missing publish request ids", async () => {
    const { POST } = await import(
      "@/app/api/admin/knowledge/[id]/publish/route"
    );
    assert.strictEqual((await POST(req("{"), params())).status, 400);
    assert.strictEqual(
      (
        await POST(
          req(JSON.stringify({ input: input() })),
          params()
        )
      ).status,
      400
    );
    assert.strictEqual(publishCalls.length, 0);
  });

  it("rejects invalid article input", async () => {
    const { POST } = await import(
      "@/app/api/admin/knowledge/[id]/publish/route"
    );
    const res = await POST(
      req(
        JSON.stringify({
          input: { ...input(), title: "" },
          clientRequestId: "11111111-1111-4111-8111-111111111111",
        })
      ),
      params()
    );
    assert.strictEqual(res.status, 400);
    assert.strictEqual(publishCalls.length, 0);
  });

  it("forwards the complete input and idempotency id", async () => {
    const { POST } = await import(
      "@/app/api/admin/knowledge/[id]/publish/route"
    );
    const articleInput = input();
    const clientRequestId = "22222222-2222-4222-8222-222222222222";
    const res = await POST(
      req(JSON.stringify({ input: articleInput, clientRequestId })),
      params()
    );

    assert.strictEqual(res.status, 200);
    const body = await res.json();
    assert.strictEqual(body.ok, true);
    assert.strictEqual(body.article.version, 2);
    assert.strictEqual(publishCalls.length, 1);
    assert.strictEqual(publishCalls[0].slug, "lautering-test");
    assert.deepStrictEqual(publishCalls[0].input, articleInput);
    assert.strictEqual(publishCalls[0].clientRequestId, clientRequestId);
    assert.deepStrictEqual(publishCalls[0].actor, {
      uid: "admin-1",
      name: "Admin One",
    });
  });

  it("accepts a null input for clean publish-current operations", async () => {
    const { POST } = await import(
      "@/app/api/admin/knowledge/[id]/publish/route"
    );
    const clientRequestId = "66666666-6666-4666-8666-666666666666";
    const res = await POST(
      req(JSON.stringify({ input: null, clientRequestId })),
      params()
    );

    assert.strictEqual(res.status, 200);
    assert.strictEqual(publishCalls.length, 1);
    assert.strictEqual(publishCalls[0].input, null);
    assert.strictEqual(publishCalls[0].clientRequestId, clientRequestId);
  });
});
