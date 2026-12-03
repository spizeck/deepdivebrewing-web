import {
  KnowledgeApiError,
  type KnowledgeApi,
  type KnowledgeVersionListItem,
} from "@/lib/knowledge-client";
import {
  KNOWLEDGE_CATEGORY_DEFINITIONS,
  knowledgeMarkdownReferencesAttachment,
  sameKnowledgeArticleInput,
  searchKnowledgeArticles,
  sortKnowledgeCategories,
  toKnowledgeSummary,
  type KnowledgeArticleInput,
  type KnowledgeArticleView,
  type KnowledgeCategoryView,
  type KnowledgeVersionView,
} from "@/lib/knowledge-common";

/**
 * Deterministic fixture data + in-memory KnowledgeApi for the test-only
 * /admin-knowledge-fixture route (#201). Lets the smoke suite and local
 * review exercise the real components — landing, editor preview, published
 * view with callouts/TOC, and history — without Firebase.
 *
 * The example SOP below is deliberately generic: it demonstrates formatting
 * (headings, numbered steps, checklist, callouts, table) and must never be
 * treated as real brewery procedure.
 */

export const EXAMPLE_SOP_MARKDOWN = `Example SOP — the content below is a formatting demonstration, not a real procedure.

## Purpose

Demonstrates how a standard operating procedure reads in the Knowledge Base, including callouts, checklists, and tables.

## Before you begin

- [ ] Confirm you have permission to perform this task
- [ ] Gather required tools and protective equipment
- [ ] Review the related checklist

:::note Example note
Callouts highlight context. This example uses the \`note\` style.
:::

:::warning Example warning
Warning callouts mark steps where a mistake could cause injury or product loss. Replace this text with real guidance.
:::

## Procedure

1. Read the entire procedure before starting.
2. Complete each step in order.
3. Record completion in the log.

### Step detail

Steps may have subsections, **bold** key actions, *italic* emphasis, and links to [related articles](/admin/knowledge).

| Parameter | Example value | Notes |
| --- | --- | --- |
| Temperature | 68 °F | Placeholder only |
| Time | 20 min | Placeholder only |

:::tip Example tip
Tips capture shortcuts and lessons learned.
:::

:::danger Example danger
Danger callouts mark severe hazards. Replace with real safety information before publishing a real SOP.
:::

> A plain blockquote stays visually distinct from callouts.

## Records

Note where records are filed and who is responsible.
`;

const now = Date.now();
const actor = { uid: "fixture-user", name: "Fixture Admin" };

function fixtureArticle(
  input: KnowledgeArticleInput,
  overrides: Partial<KnowledgeArticleView> = {}
): KnowledgeArticleView {
  return {
    ...input,
    status: "published",
    version: 1,
    createdAt: new Date(now - 30 * 86400000).toISOString(),
    createdBy: actor,
    updatedAt: new Date(now - 2 * 86400000).toISOString(),
    updatedBy: actor,
    publishedAt: new Date(now - 2 * 86400000).toISOString(),
    publishedBy: actor,
    lastReviewedAt: null,
    ownerRole: "",
    ...overrides,
  };
}

export function buildFixtureArticles(): KnowledgeArticleView[] {
  return [
    fixtureArticle(
      {
        title: "Example SOP: Formatting Reference",
        slug: "example-sop",
        summary:
          "Demonstrates headings, steps, checklists, tables, and callouts. Not a real procedure.",
        category: "brewery-operations",
        documentType: "sop",
        tags: ["example", "template"],
        bodyMarkdown: EXAMPLE_SOP_MARKDOWN,
      },
      { version: 2 }
    ),
    fixtureArticle(
      {
        title: "Example Checklist: Opening Duties",
        slug: "example-opening-checklist",
        summary: "Placeholder checklist showing the checklist document type.",
        category: "tours",
        documentType: "checklist",
        tags: ["example"],
        bodyMarkdown:
          "## Opening\n\n- [ ] Example item one\n- [ ] Example item two\n",
      },
      { updatedAt: new Date(now - 5 * 86400000).toISOString() }
    ),
    fixtureArticle(
      {
        title: "Example Quick Reference: Gravity Corrections",
        slug: "example-gravity-corrections",
        summary: "Placeholder quick reference for brew-day correction values.",
        category: "brewing",
        documentType: "quick-reference",
        tags: ["example", "gravity"],
        bodyMarkdown: "## Corrections\n\nPlaceholder reference values.\n",
      },
      { updatedAt: new Date(now - 3 * 86400000).toISOString() }
    ),
    fixtureArticle(
      {
        title: "Example Draft Reference",
        slug: "example-draft-reference",
        summary: "Unpublished draft visible to admins only.",
        category: "uncategorized",
        documentType: "reference",
        tags: [],
        bodyMarkdown: "## Placeholder\n\nDraft body text.\n",
      },
      { status: "draft", version: 0, publishedAt: null, publishedBy: null }
    ),
  ];
}

export function buildFixtureVersions(
  article: KnowledgeArticleView
): KnowledgeVersionListItem[] {
  if (article.version === 0) return [];
  return Array.from({ length: article.version }, (_, i) => {
    const version = article.version - i;
    return {
      versionId: `v${String(version).padStart(3, "0")}`,
      version,
      snapshotTitle: article.title,
      snapshotSummary: article.summary,
      changedAt: new Date(now - (version + 2) * 86400000).toISOString(),
      changedBy: actor,
      changeType: version === 1 ? "publish" : "restore",
    } as KnowledgeVersionListItem;
  });
}

type FixtureVersion = KnowledgeVersionView & { clientRequestId?: string };

function fixtureVersionId(version: number): string {
  return `v${String(version).padStart(3, "0")}`;
}

function fixtureSnapshot(article: KnowledgeArticleInput): KnowledgeArticleInput {
  return {
    title: article.title,
    slug: article.slug,
    summary: article.summary,
    category: article.category,
    documentType: article.documentType,
    tags: [...article.tags],
    bodyMarkdown: article.bodyMarkdown,
  };
}

function initialFixtureVersions(
  article: KnowledgeArticleView
): FixtureVersion[] {
  return buildFixtureVersions(article).map((meta) => ({
    versionId: meta.versionId,
    version: meta.version,
    snapshot: fixtureSnapshot(article),
    changedAt: meta.changedAt,
    changedBy: meta.changedBy,
    changeType: meta.changeType,
  }));
}

interface FixtureAttachment {
  slug: string;
  name: string;
  size: number;
  contentType: string;
  updatedAt: string;
}

export function createFixtureKnowledgeApi(): KnowledgeApi {
  const articles = buildFixtureArticles();
  const categories: KnowledgeCategoryView[] = KNOWLEDGE_CATEGORY_DEFINITIONS.map(
    (category) => ({ ...category, builtIn: true })
  );
  const versions = new Map<string, FixtureVersion[]>(
    articles.map((article) => [article.slug, initialFixtureVersions(article)])
  );
  // In-memory stand-ins for objects under knowledge/<slug>/. No Markdown in
  // the fixtures references them, so `referenced` is false until a test types
  // a kb: link into the draft — the same check the server performs.
  const attachments: FixtureAttachment[] = [
    {
      slug: "example-sop",
      name: "1700000000000-keg-washer.jpg",
      size: 812_345,
      contentType: "image/jpeg",
      updatedAt: new Date(now - 86400000).toISOString(),
    },
    {
      slug: "example-sop",
      name: "1700000001000-cip-checklist.pdf",
      size: 45_678,
      contentType: "application/pdf",
      updatedAt: new Date(now - 43200000).toISOString(),
    },
  ];

  // Mirror the server's corpus-wide reference scan: current article bodies
  // plus every immutable version snapshot can still render a kb: link.
  const referenceBodies = () => [
    ...articles.map((a) => a.bodyMarkdown),
    ...[...versions.values()].flat().map((v) => v.snapshot.bodyMarkdown),
  ];

  return {
    listArticles: async () => articles.map(toKnowledgeSummary),
    searchArticles: async (queryText) =>
      searchKnowledgeArticles(articles, queryText, categories),
    listCategories: async () => sortKnowledgeCategories(categories),
    createCategory: async (input) => {
      if (categories.some((category) => category.slug === input.slug)) {
        throw new KnowledgeApiError(
          `A category with slug "${input.slug}" already exists.`,
          409
        );
      }
      const category = { ...input, builtIn: false };
      categories.push(category);
      return category;
    },
    updateCategory: async (slug, input) => {
      const index = categories.findIndex((category) => category.slug === slug);
      if (index === -1) throw new KnowledgeApiError("Category not found.", 404);
      categories[index] = { ...categories[index], label: input.label };
      return categories[index];
    },
    deleteCategory: async (slug) => {
      if (articles.some((article) => article.category === slug)) {
        throw new KnowledgeApiError(
          "This category is still used by at least one article.",
          409
        );
      }
      const index = categories.findIndex((category) => category.slug === slug);
      if (index === -1) throw new KnowledgeApiError("Category not found.", 404);
      categories.splice(index, 1);
    },
    updateClassification: async (slug, input) => {
      const index = articles.findIndex((article) => article.slug === slug);
      if (index === -1) throw new Error("Article not found.");
      const article: KnowledgeArticleView = {
        ...articles[index],
        category: input.category,
        documentType: input.documentType,
        updatedAt: new Date().toISOString(),
        updatedBy: actor,
      };
      articles[index] = article;
      return article;
    },
    getArticle: async (slug) => {
      const found = articles.find((a) => a.slug === slug);
      if (!found) throw new Error("Article not found.");
      return found;
    },
    createArticle: async (input) => {
      if (articles.some((a) => a.slug === input.slug)) {
        throw new KnowledgeApiError(
          `An article with slug "${input.slug}" already exists.`,
          409
        );
      }
      const timestamp = new Date().toISOString();
      const article: KnowledgeArticleView = {
        ...input,
        status: "draft",
        version: 0,
        createdAt: timestamp,
        createdBy: actor,
        updatedAt: timestamp,
        updatedBy: actor,
        publishedAt: null,
        publishedBy: null,
        lastReviewedAt: null,
        ownerRole: "",
      };
      articles.push(article);
      versions.set(article.slug, []);
      return article;
    },
    updateArticle: async (slug, input) => {
      const index = articles.findIndex((a) => a.slug === slug);
      if (index === -1) throw new Error("Article not found.");
      const current = articles[index];
      const timestamp = new Date().toISOString();
      let version = current.version;
      let publishedAt = current.publishedAt;
      let publishedBy = current.publishedBy;
      if (current.status === "published") {
        version += 1;
        publishedAt = timestamp;
        publishedBy = actor;
        versions.get(slug)?.push({
          versionId: fixtureVersionId(version),
          version,
          snapshot: fixtureSnapshot(input),
          changedAt: timestamp,
          changedBy: actor,
          changeType: "publish",
        });
      }
      const article: KnowledgeArticleView = {
        ...current,
        ...input,
        version,
        updatedAt: timestamp,
        updatedBy: actor,
        publishedAt,
        publishedBy,
      };
      articles[index] = article;
      return article;
    },
    publishArticle: async (slug, input, clientRequestId) => {
      const index = articles.findIndex((a) => a.slug === slug);
      if (index === -1) throw new Error("Article not found.");
      const current = articles[index];
      const publishInput = input ?? fixtureSnapshot(current);
      const list = versions.get(slug) ?? [];
      const replay = list.find((v) => v.clientRequestId === clientRequestId);
      if (replay) {
        if (input && !sameKnowledgeArticleInput(replay.snapshot, input)) {
          throw new KnowledgeApiError(
            "This publish request id was already used with different article content. Start a new publish instead.",
            409
          );
        }
        return current;
      }
      const version = current.version + 1;
      const timestamp = new Date().toISOString();
      list.push({
        versionId: fixtureVersionId(version),
        version,
        snapshot: fixtureSnapshot(publishInput),
        changedAt: timestamp,
        changedBy: actor,
        changeType: "publish",
        clientRequestId,
      });
      versions.set(slug, list);
      const article: KnowledgeArticleView = {
        ...current,
        ...publishInput,
        status: "published",
        version,
        updatedAt: timestamp,
        updatedBy: actor,
        publishedAt: timestamp,
        publishedBy: actor,
      };
      articles[index] = article;
      return article;
    },
    archiveArticle: async (slug) => {
      const index = articles.findIndex((a) => a.slug === slug);
      if (index === -1) throw new Error("Article not found.");
      const article: KnowledgeArticleView = {
        ...articles[index],
        status: "archived",
        updatedAt: new Date().toISOString(),
        updatedBy: actor,
      };
      articles[index] = article;
      return article;
    },
    listVersions: async (slug) => {
      const found = articles.find((a) => a.slug === slug);
      if (!found) throw new Error("Article not found.");
      return [...(versions.get(slug) ?? [])]
        .sort((a, b) => b.version - a.version)
        .map((version) => ({
          versionId: version.versionId,
          version: version.version,
          snapshotTitle: version.snapshot.title,
          snapshotSummary: version.snapshot.summary,
          changedAt: version.changedAt,
          changedBy: version.changedBy,
          changeType: version.changeType,
        }));
    },
    getVersion: async (slug, versionId): Promise<KnowledgeVersionView> => {
      const found = articles.find((a) => a.slug === slug);
      if (!found) throw new Error("Article not found.");
      const version = (versions.get(slug) ?? []).find(
        (v) => v.versionId === versionId
      );
      if (!version) throw new Error("Version not found.");
      return {
        versionId: version.versionId,
        version: version.version,
        snapshot: fixtureSnapshot(version.snapshot),
        changedAt: version.changedAt,
        changedBy: version.changedBy,
        changeType: version.changeType,
      };
    },
    restoreVersion: async (slug, versionId) => {
      const index = articles.findIndex((a) => a.slug === slug);
      if (index === -1) throw new Error("Article not found.");
      const current = articles[index];
      const stored = (versions.get(slug) ?? []).find(
        (v) => v.versionId === versionId
      );
      if (!stored) throw new Error("Version not found.");
      const timestamp = new Date().toISOString();
      let version = current.version;
      let publishedAt = current.publishedAt;
      let publishedBy = current.publishedBy;
      if (current.status === "published") {
        version += 1;
        publishedAt = timestamp;
        publishedBy = actor;
        versions.get(slug)?.push({
          versionId: fixtureVersionId(version),
          version,
          snapshot: fixtureSnapshot(stored.snapshot),
          changedAt: timestamp,
          changedBy: actor,
          changeType: "restore",
        });
      }
      const article: KnowledgeArticleView = {
        ...current,
        ...fixtureSnapshot(stored.snapshot),
        version,
        updatedAt: timestamp,
        updatedBy: actor,
        publishedAt,
        publishedBy,
      };
      articles[index] = article;
      return article;
    },
    uploadAttachment: async () => {
      throw new Error("Uploads are disabled in the fixture.");
    },
    listAttachments: async (slug) => {
      // Corpus-wide like the server: a `kb:` link in any current body or
      // saved version can point at another article's prefix.
      const bodies = referenceBodies();
      return attachments
        .filter((a) => a.slug === slug)
        .map((a) => ({
          name: a.name,
          size: a.size,
          contentType: a.contentType,
          updatedAt: a.updatedAt,
          referenced: bodies.some((body) =>
            knowledgeMarkdownReferencesAttachment(body, slug, a.name)
          ),
        }));
    },
    deleteAttachment: async (slug, name) => {
      const index = attachments.findIndex(
        (a) => a.slug === slug && a.name === name
      );
      if (index === -1) {
        throw new KnowledgeApiError("Attachment not found.", 404);
      }
      const bodies = referenceBodies();
      if (
        bodies.some((body) =>
          knowledgeMarkdownReferencesAttachment(body, slug, name)
        )
      ) {
        throw new KnowledgeApiError(
          `"${name}" is still referenced by the article or a saved version.`,
          409
        );
      }
      attachments.splice(index, 1);
    },
  };
}
