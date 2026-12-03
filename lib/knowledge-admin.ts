import "server-only";
import type { AdminActor } from "@/lib/admin-auth";
import { getFirebaseAdminDb } from "@/lib/firebase-admin-db";
import { getFirebaseAdminBucket } from "@/lib/firebase-admin-storage";
import {
  isKnowledgeAttachmentName,
  isKnowledgeSlug,
  KNOWLEDGE_CATEGORIES_COLLECTION,
  KNOWLEDGE_CATEGORY_DEFINITIONS,
  KNOWLEDGE_COLLECTION,
  KNOWLEDGE_STORAGE_PREFIX,
  KNOWLEDGE_UNCATEGORIZED,
  KNOWLEDGE_VERSIONS_SUBCOLLECTION,
  knowledgeMarkdownReferencesAttachment,
  isManagedKnowledgeCategorySlug,
  parseKnowledgeInput,
  sameKnowledgeArticleInput,
  searchKnowledgeArticles,
  sortKnowledgeCategories,
  serializeKnowledgeArticle,
  serializeKnowledgeVersion,
  type KnowledgeActorRef,
  type KnowledgeArticleDoc,
  type KnowledgeArticleInput,
  type KnowledgeArticleView,
  type KnowledgeArticleSummary,
  type KnowledgeAttachmentView,
  type KnowledgeCategoryInput,
  type KnowledgeCategoryView,
  type KnowledgeClassificationInput,
  type KnowledgeSearchHit,
  type KnowledgeVersionView,
  toKnowledgeSummary,
} from "@/lib/knowledge-common";

/**
 * Server-side Knowledge Base data layer (#201). All access goes through the
 * Admin SDK behind requireAdminActor — `knowledgeArticles` is deny-all to
 * clients in firestore.rules, so these functions are the only read/write
 * surface.
 */

export class KnowledgeError extends Error {
  public readonly clientSafe = true;
  constructor(
    message: string,
    public status: number = 400
  ) {
    super(message);
  }
}

export class KnowledgeNotFoundError extends KnowledgeError {
  constructor(slug: string) {
    super(`Article "${slug}" was not found.`, 404);
  }
}

export function knowledgeActorOf(actor: AdminActor): KnowledgeActorRef {
  return {
    uid: actor.token.uid,
    name:
      actor.record.displayName?.trim() ||
      actor.token.name?.trim() ||
      actor.token.email?.trim() ||
      actor.record.email,
  };
}

function collection() {
  return getFirebaseAdminDb().collection(KNOWLEDGE_COLLECTION);
}

function categoriesCollection() {
  return getFirebaseAdminDb().collection(KNOWLEDGE_CATEGORIES_COLLECTION);
}

function snapshotOf(input: KnowledgeArticleInput): KnowledgeArticleInput {
  return {
    title: input.title,
    slug: input.slug,
    summary: input.summary,
    category: input.category,
    documentType: input.documentType,
    tags: [...input.tags],
    bodyMarkdown: input.bodyMarkdown,
  };
}

function versionId(version: number): string {
  return `v${String(version).padStart(3, "0")}`;
}

function editableFields(
  input: KnowledgeArticleInput,
  actor: KnowledgeActorRef,
  now: number
) {
  return {
    ...snapshotOf(input),
    updatedAt: now,
    updatedBy: actor,
  };
}

interface StoredKnowledgeCategory {
  slug?: unknown;
  label?: unknown;
  archived?: unknown;
}

function storedCategorySlug(data: StoredKnowledgeCategory, fallback: string) {
  return typeof data.slug === "string" ? data.slug : fallback;
}

// Merge stored custom categories and administrator overrides over the
// compatibility built-ins. A stored `archived` document is a tombstone for a
// deleted built-in or custom category; keeping it makes deletion of a built-in
// durable without a deployment or migration.
export async function listKnowledgeCategories(): Promise<KnowledgeCategoryView[]> {
  const snap = await categoriesCollection().get();
  const merged = new Map<string, KnowledgeCategoryView>(
    KNOWLEDGE_CATEGORY_DEFINITIONS.map((category) => [
      category.slug,
      { slug: category.slug, label: category.label, builtIn: true },
    ])
  );

  for (const doc of snap.docs) {
    const data = doc.data() as StoredKnowledgeCategory;
    const slug = storedCategorySlug(data, doc.id);
    if (!isManagedKnowledgeCategorySlug(slug)) continue;
    if (data.archived === true) {
      merged.delete(slug);
      continue;
    }
    if (typeof data.label !== "string" || !data.label.trim()) continue;
    merged.set(slug, {
      slug,
      label: data.label.trim(),
      builtIn: KNOWLEDGE_CATEGORY_DEFINITIONS.some(
        (category) => category.slug === slug
      ),
    });
  }
  return sortKnowledgeCategories([...merged.values()]);
}

async function requireActiveKnowledgeCategory(slug: string) {
  if (slug === KNOWLEDGE_UNCATEGORIZED) return;
  const categories = await listKnowledgeCategories();
  if (!categories.some((category) => category.slug === slug)) {
    throw new KnowledgeError(
      "Choose an active category, or create it before saving the article.",
      400
    );
  }
}

async function requireActiveArticleCategory(input: KnowledgeArticleInput) {
  await requireActiveKnowledgeCategory(input.category);
}

export async function createKnowledgeCategory(
  input: KnowledgeCategoryInput,
  actor: KnowledgeActorRef
): Promise<KnowledgeCategoryView> {
  const categories = await listKnowledgeCategories();
  if (categories.some((category) => category.slug === input.slug)) {
    throw new KnowledgeError(
      `A category with slug "${input.slug}" already exists.`,
      409
    );
  }
  const now = Date.now();
  const ref = categoriesCollection().doc(input.slug);
  const existing = await ref.get();
  const builtIn = KNOWLEDGE_CATEGORY_DEFINITIONS.some(
    (category) => category.slug === input.slug
  );
  if (existing.exists) {
    await ref.update({
      label: input.label,
      archived: false,
      updatedAt: now,
      updatedBy: actor,
    });
  } else {
    try {
      await ref.create({
        slug: input.slug,
        label: input.label,
        archived: false,
        createdAt: now,
        createdBy: actor,
        updatedAt: now,
        updatedBy: actor,
      });
    } catch (error) {
      if (
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        (error as { code: unknown }).code === 6 // ALREADY_EXISTS
      ) {
        throw new KnowledgeError(
          `A category with slug "${input.slug}" already exists.`,
          409
        );
      }
      throw error;
    }
  }
  return { slug: input.slug, label: input.label, builtIn };
}

export async function updateKnowledgeCategory(
  slug: string,
  label: string,
  actor: KnowledgeActorRef
): Promise<KnowledgeCategoryView> {
  const categories = await listKnowledgeCategories();
  const existing = categories.find((category) => category.slug === slug);
  if (!existing) throw new KnowledgeError("Category not found.", 404);
  const now = Date.now();
  await categoriesCollection().doc(slug).set(
    {
      slug,
      label,
      archived: false,
      updatedAt: now,
      updatedBy: actor,
    },
    { merge: true }
  );
  return { ...existing, label };
}

// Deletion is refused while any article uses the category. That is the
// invariant that keeps category management from orphaning articles; it never
// rewrites article documents or creates publication revisions as a side effect.
export async function deleteKnowledgeCategory(
  slug: string,
  actor: KnowledgeActorRef
): Promise<void> {
  const categories = await listKnowledgeCategories();
  const existing = categories.find((category) => category.slug === slug);
  if (!existing) throw new KnowledgeError("Category not found.", 404);
  const inUse = await collection()
    .where("category", "==", slug)
    .limit(1)
    .get();
  if (!inUse.empty) {
    throw new KnowledgeError(
      `"${existing.label}" is still used by at least one article. Reassign those articles before deleting it.`,
      409
    );
  }
  await categoriesCollection().doc(slug).set(
    {
      slug,
      label: existing.label,
      archived: true,
      updatedAt: Date.now(),
      updatedBy: actor,
    },
    { merge: true }
  );
}

export async function listKnowledgeArticles(): Promise<
  KnowledgeArticleView[]
> {
  const snap = await collection().get();
  const articles = snap.docs.map((d) => serializeKnowledgeArticle(d.data()));
  return articles.sort(
    (a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt)
  );
}

export async function listKnowledgeSummaries(): Promise<
  KnowledgeArticleSummary[]
> {
  return (await listKnowledgeArticles()).map(toKnowledgeSummary);
}

// Bounded search: the corpus is a single collection of internal SOPs —
// expected order of magnitude is tens of documents, so an in-memory weighted
// scan (lib/knowledge-common) is simpler and more reliable than a query
// index. The bound caps worst-case reads.
const SEARCH_SCAN_LIMIT = 500;

export async function searchKnowledge(
  queryText: string
): Promise<KnowledgeSearchHit[]> {
  const snap = await collection().limit(SEARCH_SCAN_LIMIT).get();
  const articles = snap.docs.map((d) => serializeKnowledgeArticle(d.data()));
  const categories = await listKnowledgeCategories();
  return searchKnowledgeArticles(articles, queryText, categories);
}

export async function getKnowledgeArticle(
  slug: string
): Promise<KnowledgeArticleView> {
  const snap = await collection().doc(slug).get();
  if (!snap.exists) throw new KnowledgeNotFoundError(slug);
  return serializeKnowledgeArticle(snap.data() ?? {});
}

export async function createKnowledgeArticle(
  input: KnowledgeArticleInput,
  actor: KnowledgeActorRef
): Promise<KnowledgeArticleView> {
  await requireActiveArticleCategory(input);
  const ref = collection().doc(input.slug);
  const now = Date.now();

  try {
    await ref.create({
      ...input,
      status: "draft",
      version: 0,
      createdAt: now,
      createdBy: actor,
      updatedAt: now,
      updatedBy: actor,
      publishedAt: null,
      publishedBy: null,
      lastReviewedAt: null,
      ownerRole: "",
    } satisfies KnowledgeArticleDoc);
  } catch (error) {
    if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      (error as { code: unknown }).code === 6 // ALREADY_EXISTS
    ) {
      throw new KnowledgeError(
        `An article with slug "${input.slug}" already exists.`,
        409
      );
    }
    throw error;
  }

  return getKnowledgeArticle(input.slug);
}

// Persists edited fields. When the article is already published the save is
// also a republish: a new version snapshot is written so the "published
// content is always versioned" invariant holds and previous published
// revisions are never lost.
export async function updateKnowledgeArticle(
  slug: string,
  input: KnowledgeArticleInput,
  actor: KnowledgeActorRef
): Promise<KnowledgeArticleView> {
  if (input.slug !== slug) {
    throw new KnowledgeError("Slug cannot be changed after creation.", 400);
  }
  await requireActiveArticleCategory(input);
  const ref = collection().doc(slug);
  const now = Date.now();

  await getFirebaseAdminDb().runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) throw new KnowledgeNotFoundError(slug);
    const current = snap.data() as KnowledgeArticleDoc;

    if (current.status === "published") {
      const nextVersion = (current.version ?? 0) + 1;
      tx.set(
        ref.collection(KNOWLEDGE_VERSIONS_SUBCOLLECTION).doc(versionId(nextVersion)),
        {
          version: nextVersion,
          snapshot: snapshotOf(input),
          changedAt: now,
          changedBy: actor,
          changeType: "publish",
        }
      );
      tx.update(ref, {
        ...editableFields(input, actor, now),
        version: nextVersion,
        publishedAt: now,
        publishedBy: actor,
      });
    } else {
      tx.update(ref, editableFields(input, actor, now));
    }
  });

  return getKnowledgeArticle(slug);
}

// Classification-only update for taxonomy maintenance. It deliberately does
// not increment `version`, write a revision snapshot, change publish state, or
// touch the body/history: category and type are navigation metadata. Normal
// content saves and publishes keep the revision semantics above unchanged.
export async function updateKnowledgeClassification(
  slug: string,
  input: KnowledgeClassificationInput,
  actor: KnowledgeActorRef
): Promise<KnowledgeArticleView> {
  if (!isKnowledgeSlug(slug)) throw new KnowledgeNotFoundError(slug);
  await requireActiveKnowledgeCategory(input.category);
  const ref = collection().doc(slug);
  const snap = await ref.get();
  if (!snap.exists) throw new KnowledgeNotFoundError(slug);
  await ref.update({
    category: input.category,
    documentType: input.documentType,
    updatedAt: Date.now(),
    updatedBy: actor,
  });
  return getKnowledgeArticle(slug);
}

// Atomically persists edited content (or uses the stored content for a clean
// editor) and publishes it as exactly one revision. The client-generated
// request id is stored on the revision inside the same transaction: a retry
// of that logical operation is a replay, while a fresh intentional publish
// uses a fresh id and bumps once.
export async function publishKnowledgeArticle(
  slug: string,
  input: KnowledgeArticleInput | null,
  actor: KnowledgeActorRef,
  clientRequestId: string
): Promise<KnowledgeArticleView> {
  if (input && input.slug !== slug) {
    throw new KnowledgeError("Slug cannot be changed after creation.", 400);
  }
  if (input) await requireActiveArticleCategory(input);
  const ref = collection().doc(slug);
  const now = Date.now();

  await getFirebaseAdminDb().runTransaction(async (tx) => {
    const versions = ref.collection(KNOWLEDGE_VERSIONS_SUBCOLLECTION);
    const replayQuery = versions
      .where("clientRequestId", "==", clientRequestId)
      .limit(1);
    const [snap, replaySnap] = await Promise.all([
      tx.get(ref),
      tx.get(replayQuery),
    ]);
    if (!snap.exists) throw new KnowledgeNotFoundError(slug);
    const current = snap.data() as KnowledgeArticleDoc;
    const publishInput = input ?? snapshotOf(current);

    if (!replaySnap.empty) {
      const replay = replaySnap.docs[0].data() as {
        snapshot?: KnowledgeArticleInput;
      };
      if (
        input &&
        (!replay.snapshot || !sameKnowledgeArticleInput(replay.snapshot, input))
      ) {
        throw new KnowledgeError(
          "This publish request id was already used with different article content. Start a new publish instead.",
          409
        );
      }
      // The first attempt already committed. Replays return the current
      // article without touching either the article or its immutable history.
      return;
    }

    const nextVersion = (current.version ?? 0) + 1;
    tx.set(versions.doc(versionId(nextVersion)), {
      version: nextVersion,
      snapshot: snapshotOf(publishInput),
      changedAt: now,
      changedBy: actor,
      changeType: "publish",
      clientRequestId,
    });
    tx.update(ref, {
      ...editableFields(publishInput, actor, now),
      status: "published",
      version: nextVersion,
      publishedAt: now,
      publishedBy: actor,
    });
  });

  return getKnowledgeArticle(slug);
}

export async function archiveKnowledgeArticle(
  slug: string,
  actor: KnowledgeActorRef
): Promise<KnowledgeArticleView> {
  const ref = collection().doc(slug);
  const snap = await ref.get();
  if (!snap.exists) throw new KnowledgeNotFoundError(slug);
  await ref.update({
    status: "archived",
    updatedAt: Date.now(),
    updatedBy: actor,
  });
  return getKnowledgeArticle(slug);
}

export async function listKnowledgeVersions(
  slug: string
): Promise<KnowledgeVersionView[]> {
  const snap = await collection()
    .doc(slug)
    .collection(KNOWLEDGE_VERSIONS_SUBCOLLECTION)
    .get();
  if (!(await collection().doc(slug).get()).exists) {
    throw new KnowledgeNotFoundError(slug);
  }
  return snap.docs
    .map((d) => serializeKnowledgeVersion(d.id, d.data()))
    .sort((a, b) => b.version - a.version);
}

export async function getKnowledgeVersion(
  slug: string,
  versionIdParam: string
): Promise<KnowledgeVersionView> {
  const snap = await collection()
    .doc(slug)
    .collection(KNOWLEDGE_VERSIONS_SUBCOLLECTION)
    .doc(versionIdParam)
    .get();
  if (!snap.exists) {
    throw new KnowledgeNotFoundError(`${slug}#${versionIdParam}`);
  }
  return serializeKnowledgeVersion(snap.id, snap.data() ?? {});
}

// Copies a stored revision's content back onto the article. Published
// articles additionally record a new version (changeType "restore") so the
// republished content is itself preserved; drafts stay unpublished.
export async function restoreKnowledgeVersion(
  slug: string,
  versionIdParam: string,
  actor: KnowledgeActorRef
): Promise<KnowledgeArticleView> {
  const ref = collection().doc(slug);
  const versionRef = ref
    .collection(KNOWLEDGE_VERSIONS_SUBCOLLECTION)
    .doc(versionIdParam);
  const now = Date.now();
  const categories = await listKnowledgeCategories();

  await getFirebaseAdminDb().runTransaction(async (tx) => {
    const [articleSnap, versionSnap] = await Promise.all([
      tx.get(ref),
      tx.get(versionRef),
    ]);
    if (!articleSnap.exists) throw new KnowledgeNotFoundError(slug);
    if (!versionSnap.exists) {
      throw new KnowledgeNotFoundError(`${slug}#${versionIdParam}`);
    }

    const current = articleSnap.data() as KnowledgeArticleDoc;
    const versionData = versionSnap.data() as { snapshot: unknown };
    const parsed = parseKnowledgeInput(versionData.snapshot);
    if (!parsed.ok) {
      throw new KnowledgeError("Stored revision is invalid.", 500);
    }
    const categoryIsActive = categories.some(
      (category) => category.slug === parsed.input.category
    );
    const input = {
      ...parsed.input,
      slug,
      category:
        parsed.input.category === KNOWLEDGE_UNCATEGORIZED || categoryIsActive
          ? parsed.input.category
          : KNOWLEDGE_UNCATEGORIZED,
    };

    if (current.status === "published") {
      const nextVersion = (current.version ?? 0) + 1;
      tx.set(
        ref
          .collection(KNOWLEDGE_VERSIONS_SUBCOLLECTION)
          .doc(versionId(nextVersion)),
        {
          version: nextVersion,
          snapshot: snapshotOf(input),
          changedAt: now,
          changedBy: actor,
          changeType: "restore",
        }
      );
      tx.update(ref, {
        ...editableFields(input, actor, now),
        version: nextVersion,
        publishedAt: now,
        publishedBy: actor,
      });
    } else {
      tx.update(ref, editableFields(input, actor, now));
    }
  });

  return getKnowledgeArticle(slug);
}

/**
 * Attachment objects for one article (#205). Objects live under
 * `knowledge/<slug>/`; uploads use the client SDK while listing and deletion
 * go through the Admin SDK so the reference check below can read the article
 * documents and their version snapshots — `knowledgeArticles` is deny-all
 * to clients.
 *
 * Reference detection scans every body that could still render the file:
 * every article document in the corpus (a `kb:other-slug/file` reference in
 * one article legitimately points at another article's prefix) plus every
 * stored version snapshot across all articles. The scan is corpus-wide
 * because deleting an object that another article's draft or history still
 * references would break that article. Anything still referenced is marked
 * `referenced` and refused by deleteKnowledgeAttachment — removing a
 * Markdown line is only a detach; deleting the object is always an
 * explicit, guarded action.
 *
 * The bounds cap worst-case reads — same tradeoff as the bounded search
 * above; the SOP corpus is tens of documents, not thousands. A full page
 * means the scan was truncated and cannot prove a file is unreferenced, so
 * `truncated` fails closed: deletion is refused and listings mark every
 * file as referenced rather than risk orphaning live references.
 */
const ATTACHMENT_REF_ARTICLE_SCAN_LIMIT = 500;
const ATTACHMENT_REF_VERSION_SCAN_LIMIT = 1000;

async function knowledgeAttachmentReferenceTexts(): Promise<{
  texts: string[];
  truncated: boolean;
}> {
  const texts: string[] = [];
  const db = getFirebaseAdminDb();
  const articlesSnap = await db
    .collection(KNOWLEDGE_COLLECTION)
    .select("bodyMarkdown")
    .limit(ATTACHMENT_REF_ARTICLE_SCAN_LIMIT)
    .get();
  for (const doc of articlesSnap.docs) {
    const body = (doc.data() as { bodyMarkdown?: unknown }).bodyMarkdown;
    if (typeof body === "string") texts.push(body);
  }
  const versionsSnap = await db
    .collectionGroup(KNOWLEDGE_VERSIONS_SUBCOLLECTION)
    .select("snapshot.bodyMarkdown")
    .limit(ATTACHMENT_REF_VERSION_SCAN_LIMIT)
    .get();
  for (const doc of versionsSnap.docs) {
    const body = (doc.data() as { snapshot?: { bodyMarkdown?: unknown } })
      .snapshot?.bodyMarkdown;
    if (typeof body === "string") texts.push(body);
  }
  const truncated =
    articlesSnap.size >= ATTACHMENT_REF_ARTICLE_SCAN_LIMIT ||
    versionsSnap.size >= ATTACHMENT_REF_VERSION_SCAN_LIMIT;
  return { texts, truncated };
}

// The article document is allowed to be absent: uploads can land under a
// slug before the first save, and those orphans must stay listable so they
// can be reattached or deleted.
export async function listKnowledgeAttachments(
  slug: string
): Promise<KnowledgeAttachmentView[]> {
  if (!isKnowledgeSlug(slug)) {
    throw new KnowledgeError("Invalid article slug.", 400);
  }
  const prefix = `${KNOWLEDGE_STORAGE_PREFIX}/${slug}/`;
  const [files] = await getFirebaseAdminBucket().getFiles({ prefix });
  const { texts, truncated } = await knowledgeAttachmentReferenceTexts();

  const attachments: KnowledgeAttachmentView[] = [];
  for (const file of files) {
    const name = file.name.slice(prefix.length);
    // Only direct children of the article prefix are article attachments.
    if (!name || name.includes("/")) continue;
    const meta = file.metadata ?? {};
    const size = Number(meta.size);
    const updated =
      typeof meta.timeCreated === "string"
        ? meta.timeCreated
        : typeof meta.updated === "string"
          ? meta.updated
          : null;
    attachments.push({
      name,
      size: Number.isFinite(size) ? size : 0,
      contentType:
        typeof meta.contentType === "string" ? meta.contentType : "",
      updatedAt: updated,
      referenced:
        truncated ||
        texts.some((text) =>
          knowledgeMarkdownReferencesAttachment(text, slug, name)
        ),
    });
  }
  return attachments.sort((a, b) => a.name.localeCompare(b.name));
}

export async function deleteKnowledgeAttachment(
  slug: string,
  name: string
): Promise<void> {
  if (!isKnowledgeSlug(slug)) {
    throw new KnowledgeError("Invalid article slug.", 400);
  }
  if (!isKnowledgeAttachmentName(name)) {
    throw new KnowledgeError("Invalid attachment name.", 400);
  }

  const { texts, truncated } = await knowledgeAttachmentReferenceTexts();
  if (truncated) {
    throw new KnowledgeError(
      "The reference check hit its scan limit, so deletion is disabled until fewer articles or versions exist.",
      409
    );
  }
  if (
    texts.some((text) =>
      knowledgeMarkdownReferencesAttachment(text, slug, name)
    )
  ) {
    throw new KnowledgeError(
      `"${name}" is still referenced by the article or a saved version. Remove the reference everywhere before deleting.`,
      409
    );
  }

  // Check-then-delete cannot be atomic — a concurrent save can add a
  // reference while the object is being removed, leaving a stale `kb:` link
  // (which renders the "unavailable" fallback rather than crashing). The
  // window is milliseconds on an internal admin tool; serializing saves and
  // deletes would need a corpus-wide lock that Firestore/Storage do not
  // offer.

  const file = getFirebaseAdminBucket().file(
    `${KNOWLEDGE_STORAGE_PREFIX}/${slug}/${name}`
  );
  const [exists] = await file.exists();
  if (!exists) throw new KnowledgeError("Attachment not found.", 404);
  await file.delete();
}
