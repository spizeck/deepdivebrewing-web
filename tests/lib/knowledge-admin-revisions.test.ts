import { describe, it, beforeEach, mock } from "node:test";
import assert from "node:assert";
import type {
  KnowledgeActorRef,
  KnowledgeArticleInput,
} from "@/lib/knowledge-common";

// Service-level regression coverage for knowledge revision creation (#251).
// The fake Admin SDK persists documents in memory while preserving the real
// data layer's transaction flow, so assertions inspect the actual revision
// records and numbering rather than UI output.

mock.module("server-only", { namedExports: {} });

type DocData = Record<string, unknown>;

interface FakeDocSnapshot {
  id: string;
  exists: boolean;
  data: () => DocData;
}

interface FakeRef {
  kind: "article" | "version";
  slug: string;
  id: string;
}

interface FakeQuery {
  kind: "query";
  slug: string;
  field: string;
  value: unknown;
  limitCount: number;
}

const articles = new Map<string, DocData>();
const versions = new Map<string, Map<string, DocData>>();
let transactionQueue: Promise<void> = Promise.resolve();

function clone(data: DocData): DocData {
  return structuredClone(data);
}

function docSnapshot(id: string, data: DocData | undefined): FakeDocSnapshot {
  return {
    id,
    exists: data !== undefined,
    data: () => clone(data ?? {}),
  };
}

function versionMap(slug: string): Map<string, DocData> {
  let found = versions.get(slug);
  if (!found) {
    found = new Map();
    versions.set(slug, found);
  }
  return found;
}

function queryDocs(
  slug: string,
  predicate: (data: DocData) => boolean
): FakeDocSnapshot[] {
  return [...versionMap(slug).entries()]
    .filter(([, data]) => predicate(data))
    .map(([id, data]) => docSnapshot(id, data));
}

function versionRef(slug: string, id: string) {
  return {
    kind: "version" as const,
    slug,
    id,
    get: async () => docSnapshot(id, versionMap(slug).get(id)),
  };
}

function versionsCollection(slug: string) {
  return {
    doc: (id: string) => versionRef(slug, id),
    where: (field: string, op: string, value: unknown) => {
      if (op !== "==") throw new Error(`Unsupported fake query op ${op}`);
      return {
        limit: (limitCount: number): FakeQuery => ({
          kind: "query",
          slug,
          field,
          value,
          limitCount,
        }),
      };
    },
    get: async () => ({
      docs: queryDocs(slug, () => true),
    }),
  };
}

function articleRef(slug: string) {
  return {
    kind: "article" as const,
    slug,
    id: slug,
    get: async () => docSnapshot(slug, articles.get(slug)),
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
    collection: (name: string) => {
      if (name !== "versions") {
        throw new Error(`Unexpected fake subcollection ${name}`);
      }
      return versionsCollection(slug);
    },
  };
}

function queryResult(query: FakeQuery) {
  const docs = queryDocs(
    query.slug,
    (data) => data[query.field] === query.value
  ).slice(0, query.limitCount);
  return { docs, empty: docs.length === 0, size: docs.length };
}

const tx = {
  get: async (target: FakeRef | FakeQuery) => {
    if (target.kind === "query") return queryResult(target);
    if (target.kind === "article") {
      return docSnapshot(target.slug, articles.get(target.slug));
    }
    return docSnapshot(target.id, versionMap(target.slug).get(target.id));
  },
  set: (target: FakeRef, data: DocData) => {
    if (target.kind !== "version") {
      throw new Error("Fake tx.set only supports version documents");
    }
    versionMap(target.slug).set(target.id, clone(data));
  },
  update: (target: FakeRef, fields: DocData) => {
    if (target.kind !== "article") {
      throw new Error("Fake tx.update only supports article documents");
    }
    articles.set(target.slug, {
      ...articles.get(target.slug),
      ...clone(fields),
    });
  },
};

const fakeDb = {
  collection: (name: string) => {
    if (name === "knowledgeCategories") {
      return {
        get: async () => ({ docs: [] }),
      };
    }
    if (name !== "knowledgeArticles") {
      throw new Error(`Unexpected fake collection ${name}`);
    }
    return {
      doc: articleRef,
      get: async () => ({
        docs: [...articles.entries()].map(([id, data]) =>
          docSnapshot(id, data)
        ),
      }),
    };
  },
  runTransaction: <T>(updateFunction: (transaction: typeof tx) => Promise<T>) => {
    const result = transactionQueue.then(() => updateFunction(tx));
    transactionQueue = result.then(
      () => undefined,
      () => undefined
    );
    return result;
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
  bodyMarkdown = "## Procedure\n\nOriginal body.\n",
  title = "Test Article"
): KnowledgeArticleInput {
  return {
    title,
    slug,
    summary: "Test summary",
    category: "brewery-operations",
    documentType: "sop",
    tags: ["test"],
    bodyMarkdown,
  };
}

async function admin() {
  return import("@/lib/knowledge-admin");
}

function versionData(slug: string, versionId: string): DocData {
  const data = versionMap(slug).get(versionId);
  assert.ok(data, `expected ${slug}/${versionId} to exist`);
  return data;
}

async function errorStatus(fn: () => Promise<unknown>): Promise<number> {
  try {
    await fn();
  } catch (error) {
    return (error as { status?: number }).status ?? 0;
  }
  throw new Error("Expected the operation to throw");
}

beforeEach(() => {
  articles.clear();
  versions.clear();
  transactionQueue = Promise.resolve();
});

describe("knowledge publish revisions", () => {
  it("creates exactly v001 on initial publication", async () => {
    const { createKnowledgeArticle, publishKnowledgeArticle } = await admin();
    const articleInput = input("lautering-test");
    await createKnowledgeArticle(articleInput, actor);

    const article = await publishKnowledgeArticle(
      "lautering-test",
      articleInput,
      actor,
      "11111111-1111-4111-8111-111111111111"
    );

    assert.strictEqual(article.status, "published");
    assert.strictEqual(article.version, 1);
    assert.strictEqual(versionMap("lautering-test").size, 1);
    const v1 = versionData("lautering-test", "v001");
    assert.strictEqual(v1.version, 1);
    assert.strictEqual(v1.changeType, "publish");
    assert.strictEqual(
      (v1.snapshot as KnowledgeArticleInput).bodyMarkdown,
      articleInput.bodyMarkdown
    );
  });

  it("atomically edits and publishes an existing article as one new revision", async () => {
    const { createKnowledgeArticle, publishKnowledgeArticle } = await admin();
    const original = input("lautering-test");
    await createKnowledgeArticle(original, actor);
    await publishKnowledgeArticle(
      "lautering-test",
      original,
      actor,
      "11111111-1111-4111-8111-111111111111"
    );

    const revised = {
      ...original,
      bodyMarkdown: "## Procedure\n\nRevised body.\n",
    };
    const article = await publishKnowledgeArticle(
      "lautering-test",
      revised,
      actor,
      "22222222-2222-4222-8222-222222222222"
    );

    assert.strictEqual(article.version, 2);
    assert.strictEqual(article.bodyMarkdown, revised.bodyMarkdown);
    assert.strictEqual(versionMap("lautering-test").size, 2);
    assert.strictEqual(
      (versionData("lautering-test", "v002").snapshot as KnowledgeArticleInput)
        .bodyMarkdown,
      revised.bodyMarkdown
    );
  });

  it("clean publish-current operations snapshot the stored content", async () => {
    const {
      createKnowledgeArticle,
      publishKnowledgeArticle,
      updateKnowledgeArticle,
    } = await admin();
    const original = input("lautering-test");
    await createKnowledgeArticle(original, actor);
    await publishKnowledgeArticle(
      "lautering-test",
      original,
      actor,
      "11111111-1111-4111-8111-111111111111"
    );
    const revised = {
      ...original,
      bodyMarkdown: "## Procedure\n\nSaved elsewhere.\n",
    };
    await updateKnowledgeArticle("lautering-test", revised, actor);

    const article = await publishKnowledgeArticle(
      "lautering-test",
      null,
      actor,
      "66666666-6666-4666-8666-666666666666"
    );

    assert.strictEqual(article.version, 3);
    assert.strictEqual(article.bodyMarkdown, revised.bodyMarkdown);
    assert.strictEqual(
      (versionData("lautering-test", "v003").snapshot as KnowledgeArticleInput)
        .bodyMarkdown,
      revised.bodyMarkdown
    );
  });

  it("accepts a null-input replay of the same publish operation", async () => {
    const { createKnowledgeArticle, publishKnowledgeArticle } = await admin();
    const articleInput = input("lautering-test");
    await createKnowledgeArticle(articleInput, actor);
    const requestId = "77777777-7777-4777-8777-777777777777";
    await publishKnowledgeArticle(
      "lautering-test",
      articleInput,
      actor,
      requestId
    );

    const replay = await publishKnowledgeArticle(
      "lautering-test",
      null,
      actor,
      requestId
    );

    assert.strictEqual(replay.version, 1);
    assert.strictEqual(versionMap("lautering-test").size, 1);
  });

  it("saving a draft does not create a published revision", async () => {
    const { createKnowledgeArticle, updateKnowledgeArticle } = await admin();
    const original = input("draft-test");
    await createKnowledgeArticle(original, actor);

    const article = await updateKnowledgeArticle(
      "draft-test",
      { ...original, bodyMarkdown: "## Procedure\n\nDraft edit.\n" },
      actor
    );

    assert.strictEqual(article.status, "draft");
    assert.strictEqual(article.version, 0);
    assert.strictEqual(versionMap("draft-test").size, 0);
  });

  it("replays duplicate publish submissions without another revision", async () => {
    const { createKnowledgeArticle, publishKnowledgeArticle } = await admin();
    const articleInput = input("lautering-test");
    await createKnowledgeArticle(articleInput, actor);
    const requestId = "33333333-3333-4333-8333-333333333333";

    const [first, second] = await Promise.all([
      publishKnowledgeArticle("lautering-test", articleInput, actor, requestId),
      publishKnowledgeArticle("lautering-test", articleInput, actor, requestId),
    ]);
    const replay = await publishKnowledgeArticle(
      "lautering-test",
      articleInput,
      actor,
      requestId
    );

    assert.strictEqual(first.version, 1);
    assert.strictEqual(second.version, 1);
    assert.strictEqual(replay.version, 1);
    assert.strictEqual(versionMap("lautering-test").size, 1);
    assert.strictEqual(
      versionData("lautering-test", "v001").clientRequestId,
      requestId
    );
  });

  it("rejects reuse of a publish request id with different content", async () => {
    const { createKnowledgeArticle, publishKnowledgeArticle } = await admin();
    const articleInput = input("lautering-test");
    await createKnowledgeArticle(articleInput, actor);
    const requestId = "44444444-4444-4444-8444-444444444444";
    await publishKnowledgeArticle(
      "lautering-test",
      articleInput,
      actor,
      requestId
    );

    const status = await errorStatus(() =>
      publishKnowledgeArticle(
        "lautering-test",
        { ...articleInput, bodyMarkdown: "## Different\n\nContent.\n" },
        actor,
        requestId
      )
    );

    assert.strictEqual(status, 409);
    assert.strictEqual(versionMap("lautering-test").size, 1);
  });

  it("restore followed by an intentional publish increments once per operation", async () => {
    const {
      createKnowledgeArticle,
      publishKnowledgeArticle,
      restoreKnowledgeVersion,
    } = await admin();
    const original = input("lautering-test");
    await createKnowledgeArticle(original, actor);
    await publishKnowledgeArticle(
      "lautering-test",
      original,
      actor,
      "11111111-1111-4111-8111-111111111111"
    );
    const revised = {
      ...original,
      bodyMarkdown: "## Procedure\n\nRevised body.\n",
    };
    await publishKnowledgeArticle(
      "lautering-test",
      revised,
      actor,
      "22222222-2222-4222-8222-222222222222"
    );

    const restored = await restoreKnowledgeVersion(
      "lautering-test",
      "v001",
      actor
    );
    assert.strictEqual(restored.version, 3);
    assert.strictEqual(versionData("lautering-test", "v003").changeType, "restore");

    const republished = await publishKnowledgeArticle(
      "lautering-test",
      original,
      actor,
      "55555555-5555-4555-8555-555555555555"
    );

    assert.strictEqual(republished.version, 4);
    assert.strictEqual(versionMap("lautering-test").size, 4);
    assert.strictEqual(versionData("lautering-test", "v004").changeType, "publish");
    assert.strictEqual(
      (versionData("lautering-test", "v004").snapshot as KnowledgeArticleInput)
        .bodyMarkdown,
      original.bodyMarkdown
    );
  });
});
