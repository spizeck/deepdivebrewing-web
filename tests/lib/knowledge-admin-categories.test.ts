import { describe, it, beforeEach, mock } from "node:test";
import assert from "node:assert";
import type {
  KnowledgeActorRef,
  KnowledgeArticleInput,
} from "@/lib/knowledge-common";

// Focused coverage for dynamic Knowledge Base categories and metadata-only
// classification (#253). The fake preserves document writes in memory so the
// tests can prove category deletion and classification never rewrite articles
// or create publication revisions as side effects.

mock.module("server-only", { namedExports: {} });

type DocData = Record<string, unknown>;

const categories = new Map<string, DocData>();
const articles = new Map<string, DocData>();

function clone(data: DocData): DocData {
  return structuredClone(data);
}

function snapshot(id: string, data: DocData | undefined) {
  return {
    id,
    exists: data !== undefined,
    data: () => clone(data ?? {}),
  };
}

function categoryRef(slug: string) {
  return {
    get: async () => snapshot(slug, categories.get(slug)),
    create: async (data: DocData) => {
      if (categories.has(slug)) {
        const error = new Error("already exists") as Error & { code: number };
        error.code = 6;
        throw error;
      }
      categories.set(slug, clone(data));
    },
    update: async (fields: DocData) => {
      categories.set(slug, { ...categories.get(slug), ...clone(fields) });
    },
    set: async (data: DocData, options?: { merge?: boolean }) => {
      categories.set(
        slug,
        options?.merge
          ? { ...categories.get(slug), ...clone(data) }
          : clone(data)
      );
    },
  };
}

function articleRef(slug: string) {
  return {
    get: async () => snapshot(slug, articles.get(slug)),
    create: async (data: DocData) => {
      if (articles.has(slug)) {
        const error = new Error("already exists") as Error & { code: number };
        error.code = 6;
        throw error;
      }
      articles.set(slug, clone(data));
    },
    update: async (fields: DocData) => {
      articles.set(slug, { ...articles.get(slug), ...clone(fields) });
    },
  };
}

const fakeDb = {
  collection: (name: string) => {
    if (name === "knowledgeCategories") {
      return {
        doc: categoryRef,
        get: async () => ({
          docs: [...categories.entries()].map(([id, data]) => snapshot(id, data)),
        }),
      };
    }
    if (name !== "knowledgeArticles") {
      throw new Error(`Unexpected fake collection ${name}`);
    }
    return {
      doc: articleRef,
      where: (field: string, op: string, value: unknown) => {
        if (op !== "==") throw new Error(`Unsupported fake query op ${op}`);
        return {
          limit: (limitCount: number) => ({
            get: async () => {
              const docs = [...articles.entries()]
                .filter(([, data]) => data[field] === value)
                .slice(0, limitCount)
                .map(([id, data]) => snapshot(id, data));
              return { docs, empty: docs.length === 0, size: docs.length };
            },
          }),
        };
      },
    };
  },
};

mock.module("@/lib/firebase-admin-db", {
  namedExports: {
    getFirebaseAdminDb: () => fakeDb,
  },
});

const actor: KnowledgeActorRef = { uid: "admin-1", name: "Admin One" };

function input(
  slug: string,
  category = "brewery-operations"
): KnowledgeArticleInput {
  return {
    title: "Test Article",
    slug,
    summary: "Test summary",
    category,
    documentType: "sop",
    tags: ["test"],
    bodyMarkdown: "## Procedure\n\nBody.\n",
  };
}

async function admin() {
  return import("@/lib/knowledge-admin");
}

async function statusOf(fn: () => Promise<unknown>): Promise<number> {
  try {
    await fn();
  } catch (error) {
    return (error as { status?: number }).status ?? 0;
  }
  throw new Error("Expected the operation to throw");
}

beforeEach(() => {
  categories.clear();
  articles.clear();
});

describe("knowledge category management", () => {
  it("exposes operational defaults while preserving legacy slugs", async () => {
    const { listKnowledgeCategories } = await admin();
    const list = await listKnowledgeCategories();
    const bySlug = new Map(list.map((category) => [category.slug, category.label]));

    assert.strictEqual(bySlug.get("brewery-operations"), "General Operations");
    assert.strictEqual(bySlug.get("equipment"), "Equipment & Maintenance");
    assert.strictEqual(bySlug.get("safety"), "Health & Safety");
    assert.strictEqual(bySlug.get("cellar-fermentation"), "Cellar & Fermentation");
    assert.strictEqual(bySlug.get("quality-control"), "Quality Control");
    assert.strictEqual(bySlug.get("tours"), "Tours");
  });

  it("creates, renames, deletes, and re-adds an unused custom category", async () => {
    const {
      createKnowledgeCategory,
      updateKnowledgeCategory,
      deleteKnowledgeCategory,
      listKnowledgeCategories,
    } = await admin();

    await createKnowledgeCategory(
      { slug: "water-quality", label: "Water Quality" },
      actor
    );
    let list = await listKnowledgeCategories();
    assert.ok(list.some((category) => category.slug === "water-quality"));

    await updateKnowledgeCategory("water-quality", "Water Chemistry", actor);
    list = await listKnowledgeCategories();
    assert.strictEqual(
      list.find((category) => category.slug === "water-quality")?.label,
      "Water Chemistry"
    );

    await deleteKnowledgeCategory("water-quality", actor);
    list = await listKnowledgeCategories();
    assert.strictEqual(
      list.some((category) => category.slug === "water-quality"),
      false
    );
    assert.strictEqual(categories.get("water-quality")?.archived, true);

    await createKnowledgeCategory(
      { slug: "water-quality", label: "Water Quality" },
      actor
    );
    list = await listKnowledgeCategories();
    assert.strictEqual(
      list.find((category) => category.slug === "water-quality")?.label,
      "Water Quality"
    );
  });

  it("refuses to delete a category while an article uses it", async () => {
    const {
      createKnowledgeArticle,
      deleteKnowledgeCategory,
      listKnowledgeCategories,
    } = await admin();
    const articleInput = input("cip-test", "cleaning-sanitation");
    await createKnowledgeArticle(articleInput, actor);
    const before = structuredClone(articles.get("cip-test"));

    const status = await statusOf(() =>
      deleteKnowledgeCategory("cleaning-sanitation", actor)
    );

    assert.strictEqual(status, 409);
    assert.deepStrictEqual(articles.get("cip-test"), before);
    assert.ok(
      (await listKnowledgeCategories()).some(
        (category) => category.slug === "cleaning-sanitation"
      )
    );
  });

  it("rejects article creation in an inactive category without writing the article", async () => {
    const { createKnowledgeArticle, deleteKnowledgeCategory } = await admin();
    await deleteKnowledgeCategory("tours", actor);

    const status = await statusOf(() =>
      createKnowledgeArticle(input("tour-test", "tours"), actor)
    );

    assert.strictEqual(status, 400);
    assert.strictEqual(articles.has("tour-test"), false);
  });
});

describe("metadata-only knowledge classification", () => {
  it("changes category and type without publishing or touching revision metadata", async () => {
    const {
      createKnowledgeArticle,
      updateKnowledgeClassification,
    } = await admin();
    await createKnowledgeArticle(input("classification-test"), actor);
    const before = structuredClone(articles.get("classification-test"));
    assert.ok(before);

    const article = await updateKnowledgeClassification(
      "classification-test",
      { category: "quality-control", documentType: "quick-reference" },
      actor
    );

    assert.strictEqual(article.category, "quality-control");
    assert.strictEqual(article.documentType, "quick-reference");
    assert.strictEqual(article.status, "draft");
    assert.strictEqual(article.version, 0);
    assert.strictEqual(article.bodyMarkdown, before.bodyMarkdown);
    assert.strictEqual(article.publishedAt, null);
    const stored = articles.get("classification-test");
    assert.strictEqual(stored?.version, before.version);
    assert.strictEqual(stored?.status, before.status);
    assert.strictEqual(stored?.publishedAt, before.publishedAt);
    assert.strictEqual(stored?.bodyMarkdown, before.bodyMarkdown);
  });

  it("rejects nested document paths before touching revision records", async () => {
    const { updateKnowledgeClassification } = await admin();

    const status = await statusOf(() =>
      updateKnowledgeClassification(
        "example/versions/v001",
        { category: "quality-control", documentType: "sop" },
        actor
      )
    );

    assert.strictEqual(status, 404);
  });

  it("allows uncategorized classification", async () => {
    const {
      createKnowledgeArticle,
      updateKnowledgeClassification,
    } = await admin();
    await createKnowledgeArticle(input("uncategorized-test"), actor);

    const article = await updateKnowledgeClassification(
      "uncategorized-test",
      { category: "uncategorized", documentType: "reference" },
      actor
    );

    assert.strictEqual(article.category, "uncategorized");
    assert.strictEqual(article.version, 0);
  });
});
