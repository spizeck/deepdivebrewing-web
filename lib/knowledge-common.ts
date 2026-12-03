/**
 * Knowledge Base shared model (#201) — client-safe, Firebase-free.
 *
 * Everything in this module is usable from both the browser bundles and the
 * Admin SDK server layer: document shapes, validated vocabularies
 * (categories, document types, statuses), slug rules, input validation,
 * serialization, and the bounded in-memory search used by
 * /api/admin/knowledge. Nothing here may import firebase/*.
 */

export const KNOWLEDGE_COLLECTION = "knowledgeArticles";
export const KNOWLEDGE_VERSIONS_SUBCOLLECTION = "versions";
export const KNOWLEDGE_CATEGORIES_COLLECTION = "knowledgeCategories";
export const KNOWLEDGE_UNCATEGORIZED = "uncategorized";

// Built-in categories combine the requested brewery operations vocabulary
// with the pre-existing slugs. Overlapping legacy slugs keep their stored
// values but use the current owner-facing labels (for example the existing
// `equipment` slug is presented as Equipment & Maintenance). Administrators
// can rename or delete unused entries; custom categories are stored in the
// knowledgeCategories collection and merged over these defaults server-side.
export const KNOWLEDGE_CATEGORY_DEFINITIONS = [
  { slug: "brewery-operations", label: "General Operations" },
  { slug: "brewing", label: "Brewing" },
  { slug: "cellar-fermentation", label: "Cellar & Fermentation" },
  { slug: "cleaning-sanitation", label: "Cleaning & Sanitation" },
  { slug: "packaging", label: "Packaging" },
  { slug: "equipment", label: "Equipment & Maintenance" },
  { slug: "quality-control", label: "Quality Control" },
  { slug: "safety", label: "Health & Safety" },
  { slug: "tours", label: "Tours" },
  { slug: "sales-distribution", label: "Sales & Distribution" },
  { slug: "accounting", label: "Accounting" },
  { slug: "admin-it", label: "Admin / IT" },
] as const;

// Categories are dynamic, so article documents store the slug as a string.
export type KnowledgeCategory = string;

export const KNOWLEDGE_CATEGORIES = KNOWLEDGE_CATEGORY_DEFINITIONS.map(
  (category) => category.slug
);

export const KNOWLEDGE_CATEGORY_LABELS: Record<string, string> = Object.fromEntries(
  KNOWLEDGE_CATEGORY_DEFINITIONS.map((category) => [
    category.slug,
    category.label,
  ])
);

export interface KnowledgeCategoryView {
  slug: string;
  label: string;
  builtIn: boolean;
}

export interface KnowledgeCategoryInput {
  slug: string;
  label: string;
}

export const KNOWLEDGE_DOCUMENT_TYPES = [
  "sop",
  "quick-reference",
  "checklist",
  "reference",
  "policy",
] as const;

export type KnowledgeDocumentType =
  (typeof KNOWLEDGE_DOCUMENT_TYPES)[number];

export const KNOWLEDGE_DOCUMENT_TYPE_LABELS: Record<
  KnowledgeDocumentType,
  string
> = {
  sop: "SOP",
  "quick-reference": "Quick Reference",
  checklist: "Checklist",
  reference: "General Reference",
  policy: "Policy",
};

export const KNOWLEDGE_STATUSES = ["draft", "published", "archived"] as const;
export type KnowledgeStatus = (typeof KNOWLEDGE_STATUSES)[number];

export const KNOWLEDGE_CALLOUT_TYPES = [
  "note",
  "info",
  "tip",
  "warning",
  "danger",
] as const;

export type KnowledgeCalloutType = (typeof KNOWLEDGE_CALLOUT_TYPES)[number];

// Storage prefix for article attachments. storage.rules grants
// active-admin read/write on this root and excludes it from the public-read
// catch-all. Markdown references objects with the `kb:` scheme, e.g.
// ![photo](kb:my-sop/valve.jpg).
export const KNOWLEDGE_STORAGE_PREFIX = "knowledge";

/** Attachment metadata returned by the admin attachments API. */
export interface KnowledgeAttachmentView {
  // Object basename under knowledge/<slug>/ — the same token `kb:` Markdown
  // references use.
  name: string;
  size: number;
  contentType: string;
  updatedAt: string | null;
  // True when the stored article body or any stored version snapshot
  // references this object. The editor additionally checks the live draft
  // text client-side before allowing a delete.
  referenced: boolean;
}

// Attachment basenames are produced by the upload sanitizer plus a
// timestamp prefix. Validation only needs to guarantee a single flat object
// name — no "/" means no cross-article path traversal, and the leading
// alphanumeric rules out dot segments like "..". The length bound tracks
// the GCS object-name limit (1024 bytes) rather than filename conventions —
// uploaded names can legitimately run long.
const ATTACHMENT_NAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,1023}$/;

export function isKnowledgeAttachmentName(value: string): boolean {
  return ATTACHMENT_NAME_PATTERN.test(value);
}

// `kb:` references as they appear in Markdown source. Both `![alt](…)` and
// `[label](…)` forms use the scheme; the capture is `<slug>/<basename>`.
const KB_ATTACHMENT_REF_PATTERN =
  /kb:([a-z0-9][a-z0-9-]*\/[a-z0-9._-]+)/gi;

export function extractKnowledgeAttachmentPaths(markdown: string): string[] {
  const paths = new Set<string>();
  for (const match of markdown.matchAll(KB_ATTACHMENT_REF_PATTERN)) {
    paths.add(match[1].toLowerCase());
  }
  return [...paths];
}

// Trailing punctuation from surrounding prose (or an author's trailing dot)
// must not defeat the reference check, so both sides compare without it.
function normalizeAttachmentRef(path: string): string {
  return path.toLowerCase().replace(/[._-]+$/, "");
}

export function knowledgeMarkdownReferencesAttachment(
  markdown: string,
  slug: string,
  name: string
): boolean {
  const target = normalizeAttachmentRef(`${slug}/${name}`);
  return extractKnowledgeAttachmentPaths(markdown).some(
    (path) => normalizeAttachmentRef(path) === target
  );
}

const IMAGE_ATTACHMENT_EXTENSIONS = [
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".avif",
  ".svg",
];

// uploadBytes records the file's content type, but objects landed by other
// tooling may lack it — fall back to the extension so images still get the
// image Markdown form and thumbnails.
export function isKnowledgeImageAttachment(
  contentType: string,
  name: string
): boolean {
  if (contentType.toLowerCase().startsWith("image/")) return true;
  const lower = name.toLowerCase();
  return IMAGE_ATTACHMENT_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

export interface KnowledgeActorRef {
  uid: string;
  name: string;
}

export interface KnowledgeClassificationInput {
  category: KnowledgeCategory;
  documentType: KnowledgeDocumentType;
}

export interface KnowledgeArticleInput {
  title: string;
  slug: string;
  summary: string;
  category: KnowledgeCategory;
  documentType: KnowledgeDocumentType;
  tags: string[];
  bodyMarkdown: string;
}

export interface KnowledgeArticleDoc extends KnowledgeArticleInput {
  status: KnowledgeStatus;
  // Number of the most recent published revision; 0 while never published.
  version: number;
  createdAt: number;
  createdBy: KnowledgeActorRef;
  updatedAt: number;
  updatedBy: KnowledgeActorRef;
  publishedAt: number | null;
  publishedBy: KnowledgeActorRef | null;
  lastReviewedAt: number | null;
  ownerRole: string;
}

/** Serialized view returned by the API — timestamps as ISO strings. */
export interface KnowledgeArticleView extends KnowledgeArticleInput {
  status: KnowledgeStatus;
  version: number;
  createdAt: string;
  createdBy: KnowledgeActorRef;
  updatedAt: string;
  updatedBy: KnowledgeActorRef;
  publishedAt: string | null;
  publishedBy: KnowledgeActorRef | null;
  lastReviewedAt: string | null;
  ownerRole: string;
}

/** List/landing payload — everything except the (potentially large) body. */
export type KnowledgeArticleSummary = Omit<KnowledgeArticleView, "bodyMarkdown">;

export type KnowledgeVersionChangeType = "publish" | "restore";

export interface KnowledgeVersionDoc {
  version: number;
  snapshot: KnowledgeArticleInput;
  changedAt: number;
  changedBy: KnowledgeActorRef;
  changeType: KnowledgeVersionChangeType;
  // Idempotency handle for the client operation that created the revision.
  // Internal metadata only — it is not part of the serialized revision view.
  clientRequestId?: string;
}

export interface KnowledgeVersionView {
  versionId: string;
  version: number;
  snapshot: KnowledgeArticleInput;
  changedAt: string;
  changedBy: KnowledgeActorRef;
  changeType: KnowledgeVersionChangeType;
}

const SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
// Browser-generated UUID identifying one logical publish operation. The
// server stores it on the revision it creates, so a retry of that operation
// can be recognized without creating a second revision.
export const KNOWLEDGE_CLIENT_REQUEST_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TITLE_MAX = 200;
const SUMMARY_MAX = 500;
const TAG_MAX = 40;
const TAGS_MAX = 20;
const BODY_MAX = 200_000;

export function slugifyKnowledgeTitle(title: string): string {
  return title
    .toLowerCase()
    .trim()
    .replace(/['’]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80)
    .replace(/-+$/g, "");
}

export function isKnowledgeSlug(value: string): boolean {
  return value.length > 0 && value.length <= 80 && SLUG_PATTERN.test(value);
}

export function isKnowledgeCategory(value: string): value is KnowledgeCategory {
  return value === KNOWLEDGE_UNCATEGORIZED || isKnowledgeSlug(value);
}

export function isManagedKnowledgeCategorySlug(value: string): boolean {
  return value !== KNOWLEDGE_UNCATEGORIZED && isKnowledgeSlug(value);
}

export function isKnowledgeDocumentType(
  value: string
): value is KnowledgeDocumentType {
  return (KNOWLEDGE_DOCUMENT_TYPES as readonly string[]).includes(value);
}

function humanizeKnowledgeSlug(value: string): string {
  return value
    .split("-")
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

export function knowledgeCategoryLabel(
  value: string,
  categories: KnowledgeCategoryView[] = []
): string {
  if (value === KNOWLEDGE_UNCATEGORIZED) return "Uncategorized";
  const managed = categories.find((category) => category.slug === value);
  if (managed) return managed.label;
  return Object.prototype.hasOwnProperty.call(KNOWLEDGE_CATEGORY_LABELS, value)
    ? KNOWLEDGE_CATEGORY_LABELS[value as KnowledgeCategory]
    : humanizeKnowledgeSlug(value);
}

export function sortKnowledgeCategories(
  categories: KnowledgeCategoryView[]
): KnowledgeCategoryView[] {
  return [...categories].sort((a, b) => a.label.localeCompare(b.label));
}

export function builtInKnowledgeCategories(): KnowledgeCategoryView[] {
  return sortKnowledgeCategories(
    KNOWLEDGE_CATEGORY_DEFINITIONS.map((category) => ({
      ...category,
      builtIn: true,
    }))
  );
}

export type KnowledgeCategoryValidation =
  | { ok: true; input: KnowledgeCategoryInput }
  | { ok: false; error: string };

const CATEGORY_LABEL_MAX = 80;

export function parseKnowledgeCategoryInput(
  body: unknown
): KnowledgeCategoryValidation {
  if (typeof body !== "object" || body === null) {
    return { ok: false, error: "Invalid category payload." };
  }
  const raw = body as Record<string, unknown>;
  const slug =
    typeof raw.slug === "string" ? raw.slug.trim().toLowerCase() : "";
  if (!isManagedKnowledgeCategorySlug(slug)) {
    return {
      ok: false,
      error:
        "Category slug must be lowercase letters, numbers, and hyphens, and cannot be Uncategorized.",
    };
  }
  const label = typeof raw.label === "string" ? raw.label.trim() : "";
  if (!label) return { ok: false, error: "Category name is required." };
  if (label.length > CATEGORY_LABEL_MAX) {
    return {
      ok: false,
      error: `Category name must be ${CATEGORY_LABEL_MAX} characters or fewer.`,
    };
  }
  return { ok: true, input: { slug, label } };
}

export function knowledgeDocumentTypeLabel(value: string): string {
  return isKnowledgeDocumentType(value)
    ? KNOWLEDGE_DOCUMENT_TYPE_LABELS[value]
    : value;
}

export function knowledgeStatusLabel(value: string): string {
  if (value === "draft") return "Draft";
  if (value === "published") return "Published";
  if (value === "archived") return "Archived";
  return value;
}

export function normalizeTags(tags: unknown): string[] {
  if (!Array.isArray(tags)) return [];
  const seen = new Set<string>();
  for (const tag of tags) {
    if (typeof tag !== "string") continue;
    const normalized = tag.trim().toLowerCase().slice(0, TAG_MAX);
    if (normalized) seen.add(normalized);
  }
  return [...seen].slice(0, TAGS_MAX);
}

export function sameKnowledgeArticleInput(
  a: KnowledgeArticleInput,
  b: KnowledgeArticleInput
): boolean {
  return (
    a.title === b.title &&
    a.slug === b.slug &&
    a.summary === b.summary &&
    a.category === b.category &&
    a.documentType === b.documentType &&
    a.bodyMarkdown === b.bodyMarkdown &&
    a.tags.length === b.tags.length &&
    a.tags.every((tag, index) => tag === b.tags[index])
  );
}

export type KnowledgeValidation =
  | { ok: true; input: KnowledgeArticleInput }
  | { ok: false; error: string };

// Shared validation for API create/update bodies. The editor enforces the
// same rules client-side; the server re-checks because the API is the trust
// boundary.
export function parseKnowledgeInput(body: unknown): KnowledgeValidation {
  if (typeof body !== "object" || body === null) {
    return { ok: false, error: "Invalid article payload." };
  }
  const raw = body as Record<string, unknown>;

  const title = typeof raw.title === "string" ? raw.title.trim() : "";
  if (!title) return { ok: false, error: "Title is required." };
  if (title.length > TITLE_MAX) {
    return { ok: false, error: `Title must be ${TITLE_MAX} characters or fewer.` };
  }

  const slug =
    typeof raw.slug === "string"
      ? raw.slug.trim().toLowerCase()
      : "";
  if (!isKnowledgeSlug(slug)) {
    return {
      ok: false,
      error:
        "Slug must be 1–80 characters of lowercase letters, numbers, and hyphens.",
    };
  }

  const summary = typeof raw.summary === "string" ? raw.summary.trim() : "";
  if (summary.length > SUMMARY_MAX) {
    return {
      ok: false,
      error: `Summary must be ${SUMMARY_MAX} characters or fewer.`,
    };
  }

  if (typeof raw.category !== "string" || !isKnowledgeCategory(raw.category)) {
    return { ok: false, error: "Choose a valid category." };
  }

  if (
    typeof raw.documentType !== "string" ||
    !isKnowledgeDocumentType(raw.documentType)
  ) {
    return { ok: false, error: "Choose a valid document type." };
  }

  const bodyMarkdown =
    typeof raw.bodyMarkdown === "string" ? raw.bodyMarkdown : "";
  if (!bodyMarkdown.trim()) {
    return { ok: false, error: "Body content is required." };
  }
  if (bodyMarkdown.length > BODY_MAX) {
    return { ok: false, error: "Article body is too large." };
  }

  return {
    ok: true,
    input: {
      title,
      slug,
      summary,
      category: raw.category,
      documentType: raw.documentType,
      tags: normalizeTags(raw.tags),
      bodyMarkdown,
    },
  };
}

export type KnowledgeClassificationValidation =
  | { ok: true; input: KnowledgeClassificationInput }
  | { ok: false; error: string };

// Classification is taxonomy metadata rather than article content. It is
// validated separately because the metadata-only classification endpoint must
// not snapshot or republish the article body.
export function parseKnowledgeClassificationInput(
  body: unknown
): KnowledgeClassificationValidation {
  if (typeof body !== "object" || body === null) {
    return { ok: false, error: "Invalid classification payload." };
  }
  const raw = body as Record<string, unknown>;
  if (typeof raw.category !== "string" || !isKnowledgeCategory(raw.category)) {
    return { ok: false, error: "Choose a valid category." };
  }
  if (
    typeof raw.documentType !== "string" ||
    !isKnowledgeDocumentType(raw.documentType)
  ) {
    return { ok: false, error: "Choose a valid document type." };
  }
  return {
    ok: true,
    input: {
      category: raw.category,
      documentType: raw.documentType,
    },
  };
}

export type KnowledgePublishValidation =
  | {
      ok: true;
      input: KnowledgeArticleInput | null;
      clientRequestId: string;
    }
  | { ok: false; error: string };

// Publish carries one idempotency id plus either the exact edited content to
// commit atomically, or null for a clean editor publishing the stored content.
// Keeping clean publishes server-mediated avoids overwriting newer edits from
// another tab with a stale, untouched form.
export function parseKnowledgePublishBody(
  body: unknown
): KnowledgePublishValidation {
  if (typeof body !== "object" || body === null) {
    return { ok: false, error: "Invalid publish payload." };
  }
  const raw = body as Record<string, unknown>;
  const clientRequestId =
    typeof raw.clientRequestId === "string" ? raw.clientRequestId.trim() : "";
  if (!KNOWLEDGE_CLIENT_REQUEST_ID_PATTERN.test(clientRequestId)) {
    return {
      ok: false,
      error:
        "Missing or invalid publish request id. Reload the editor before publishing.",
    };
  }
  if (raw.input === null) {
    return { ok: true, input: null, clientRequestId };
  }
  const parsed = parseKnowledgeInput(raw.input);
  if (!parsed.ok) return parsed;
  return { ok: true, input: parsed.input, clientRequestId };
}

interface MillisLike {
  toMillis(): number;
}

function isMillisLike(value: unknown): value is MillisLike {
  return (
    typeof value === "object" &&
    value !== null &&
    "toMillis" in value &&
    typeof (value as { toMillis: unknown }).toMillis === "function"
  );
}

// Admin SDK timestamps arrive as Timestamp objects; views use ISO strings so
// client code never sees Firestore types.
export function knowledgeMillisToIso(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (isMillisLike(value)) {
    const ms = value.toMillis();
    return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
  }
  if (typeof value === "number") return new Date(value).toISOString();
  return null;
}

export function serializeKnowledgeArticle(
  data: Record<string, unknown>
): KnowledgeArticleView {
  const actor = (v: unknown): KnowledgeActorRef => {
    const r = (typeof v === "object" && v !== null ? v : {}) as Record<
      string,
      unknown
    >;
    return {
      uid: typeof r.uid === "string" ? r.uid : "",
      name: typeof r.name === "string" ? r.name : "unknown",
    };
  };
  return {
    title: typeof data.title === "string" ? data.title : "",
    slug: typeof data.slug === "string" ? data.slug : "",
    summary: typeof data.summary === "string" ? data.summary : "",
    category:
      typeof data.category === "string" && isKnowledgeCategory(data.category)
        ? data.category
        : KNOWLEDGE_UNCATEGORIZED,
    documentType:
      typeof data.documentType === "string" &&
      isKnowledgeDocumentType(data.documentType)
        ? data.documentType
        : "reference",
    tags: normalizeTags(data.tags),
    bodyMarkdown:
      typeof data.bodyMarkdown === "string" ? data.bodyMarkdown : "",
    status:
      data.status === "published" || data.status === "archived"
        ? data.status
        : "draft",
    version: typeof data.version === "number" ? data.version : 0,
    createdAt: knowledgeMillisToIso(data.createdAt) ?? "",
    createdBy: actor(data.createdBy),
    updatedAt: knowledgeMillisToIso(data.updatedAt) ?? "",
    updatedBy: actor(data.updatedBy),
    publishedAt: knowledgeMillisToIso(data.publishedAt),
    publishedBy: data.publishedBy ? actor(data.publishedBy) : null,
    lastReviewedAt: knowledgeMillisToIso(data.lastReviewedAt),
    ownerRole: typeof data.ownerRole === "string" ? data.ownerRole : "",
  };
}

export function toKnowledgeSummary(
  article: KnowledgeArticleView
): KnowledgeArticleSummary {
  const summary = { ...article } as Partial<KnowledgeArticleView>;
  delete summary.bodyMarkdown;
  return summary as KnowledgeArticleSummary;
}

export function serializeKnowledgeVersion(
  versionId: string,
  data: Record<string, unknown>
): KnowledgeVersionView {
  const article = serializeKnowledgeArticle(
    (typeof data.snapshot === "object" && data.snapshot !== null
      ? data.snapshot
      : {}) as Record<string, unknown>
  );
  const changedBy =
    typeof data.changedBy === "object" && data.changedBy !== null
      ? (data.changedBy as Record<string, unknown>)
      : {};
  return {
    versionId,
    version: typeof data.version === "number" ? data.version : 0,
    snapshot: {
      title: article.title,
      slug: article.slug,
      summary: article.summary,
      category: article.category,
      documentType: article.documentType,
      tags: article.tags,
      bodyMarkdown: article.bodyMarkdown,
    },
    changedAt: knowledgeMillisToIso(data.changedAt) ?? "",
    changedBy: {
      uid: typeof changedBy.uid === "string" ? changedBy.uid : "",
      name: typeof changedBy.name === "string" ? changedBy.name : "unknown",
    },
    changeType: data.changeType === "restore" ? "restore" : "publish",
  };
}

export interface KnowledgeSearchHit {
  article: KnowledgeArticleSummary;
  score: number;
  snippet: string;
}

function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  let count = 0;
  let index = haystack.indexOf(needle);
  while (index !== -1) {
    count += 1;
    index = haystack.indexOf(needle, index + needle.length);
  }
  return count;
}

function bodySnippet(body: string, needle: string): string {
  const index = body.toLowerCase().indexOf(needle.toLowerCase());
  if (index === -1) return "";
  const start = Math.max(0, index - 60);
  const end = Math.min(body.length, index + needle.length + 120);
  const prefix = start > 0 ? "…" : "";
  const suffix = end < body.length ? "…" : "";
  // Collapse markdown noise in the excerpt so results read like prose.
  const text = body
    .slice(start, end)
    .replace(/[#>*`\-[\]|]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return `${prefix}${text}${suffix}`;
}

// Bounded in-memory search over a small corpus. Weighted field scoring keeps
// the ranking explainable; callers bound the candidate set server-side.
export function searchKnowledgeArticles(
  articles: KnowledgeArticleView[],
  rawQuery: string,
  categories: KnowledgeCategoryView[] = []
): KnowledgeSearchHit[] {
  const queryText = rawQuery.trim().toLowerCase();
  if (!queryText) return [];

  const hits: KnowledgeSearchHit[] = [];
  for (const article of articles) {
    const title = article.title.toLowerCase();
    const summary = article.summary.toLowerCase();
    const category = knowledgeCategoryLabel(article.category, categories).toLowerCase();
    const tags = article.tags.join(" ").toLowerCase();
    const body = article.bodyMarkdown;

    const score =
      countOccurrences(title, queryText) * 8 +
      countOccurrences(tags, queryText) * 5 +
      countOccurrences(category, queryText) * 4 +
      countOccurrences(summary, queryText) * 3 +
      countOccurrences(body.toLowerCase(), queryText);

    if (score <= 0) continue;
    hits.push({
      article: toKnowledgeSummary(article),
      score,
      snippet: bodySnippet(body, queryText) || article.summary,
    });
  }

  return hits.sort((a, b) => b.score - a.score);
}

/**
 * Browser tab/print document title for an article page. Browsers use
 * document.title as the default filename for Print → Save as PDF, so this
 * names exports after the SOP instead of the generic page metadata.
 */
export function knowledgeDocumentTitle(title: string): string {
  const trimmed = title.trim();
  if (!trimmed) {
    return "Article — Knowledge Base | Deep Dive Brewing Co";
  }
  return `${trimmed} | Knowledge Base | Deep Dive Brewing Co`;
}
