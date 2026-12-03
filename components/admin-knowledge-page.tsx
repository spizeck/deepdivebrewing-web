"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { Plus, Search, Settings2 } from "lucide-react";
import { AdminAuthGate } from "@/components/admin-auth-gate";
import { KnowledgeCategoryManager } from "@/components/admin-knowledge-categories";
import { Button } from "@/components/ui/button";
import { cn, pressableClasses } from "@/lib/utils";
import { formatAdminDateTime } from "@/lib/admin-format";
import {
  createKnowledgeApi,
  type KnowledgeApi,
  type KnowledgeApiUser,
} from "@/lib/knowledge-client";
import {
  builtInKnowledgeCategories,
  KNOWLEDGE_DOCUMENT_TYPES,
  KNOWLEDGE_UNCATEGORIZED,
  knowledgeCategoryLabel,
  knowledgeDocumentTypeLabel,
  knowledgeStatusLabel,
  sortKnowledgeCategories,
  type KnowledgeArticleSummary,
  type KnowledgeCategoryView,
  type KnowledgeDocumentType,
  type KnowledgeSearchHit,
} from "@/lib/knowledge-common";

export function AdminKnowledgePage() {
  return (
    <AdminAuthGate
      heading="Knowledge Base"
      description="Sign in with an authorized Google account to read and manage internal SOPs."
    >
      {(user) => <KnowledgeLandingWithApi user={user} />}
    </AdminAuthGate>
  );
}

function KnowledgeLandingWithApi({ user }: { user: KnowledgeApiUser }) {
  const api = useMemo(() => createKnowledgeApi(user), [user]);
  return <KnowledgeLanding api={api} />;
}

const STATUS_BADGE_CLASSES: Record<string, string> = {
  published: "border-moss/40 bg-moss/10 text-moss",
  draft: "border-sand/50 bg-sand/15 text-ink",
  archived: "border-ink/20 bg-stone/40 text-muted-foreground",
};

export function KnowledgeStatusBadge({ status }: { status: string }) {
  return (
    <span
      className={cn(
        "inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-semibold uppercase tracking-wide",
        STATUS_BADGE_CLASSES[status] ?? "border-ink/20 text-muted-foreground"
      )}
    >
      {knowledgeStatusLabel(status)}
    </span>
  );
}

function ArticleRow({
  article,
  categories,
  snippet,
}: {
  article: KnowledgeArticleSummary;
  categories: KnowledgeCategoryView[];
  snippet?: string;
}) {
  return (
    <li>
      <Link
        href={`/admin/knowledge/${article.slug}`}
        className={cn(
          "block rounded-lg border border-stone bg-paper px-4 py-3 hover:border-ink/30 hover:bg-stone/10",
          pressableClasses
        )}
      >
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span className="font-medium text-ink">{article.title}</span>
          <KnowledgeStatusBadge status={article.status} />
          <span className="rounded-full border border-ink/15 px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground">
            {knowledgeDocumentTypeLabel(article.documentType)}
          </span>
          <span className="text-xs text-muted-foreground">
            {knowledgeCategoryLabel(article.category, categories)}
            {article.version > 0 && ` · v${article.version}`}
          </span>
        </div>
        {(snippet || article.summary) && (
          <p className="mt-1 line-clamp-2 text-sm text-muted-foreground">
            {snippet || article.summary}
          </p>
        )}
        <p className="mt-1 text-xs text-muted-foreground">
          Updated {formatAdminDateTime(article.updatedAt)} by{" "}
          {article.updatedBy.name}
        </p>
      </Link>
    </li>
  );
}

type SortMode = "alpha" | "updated";
type ViewMode = "grouped" | "all";

interface DisplayItem {
  article: KnowledgeArticleSummary;
  snippet?: string;
}

const FALLBACK_CATEGORIES: KnowledgeCategoryView[] = builtInKnowledgeCategories();

function compareArticles(
  a: KnowledgeArticleSummary,
  b: KnowledgeArticleSummary,
  sortMode: SortMode
): number {
  if (sortMode === "updated") {
    return Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
  }
  return a.title.localeCompare(b.title);
}

// `api` is injected so the fixture page can render this component without
// Firebase (lib/knowledge-fixture.ts).
export function KnowledgeLanding({ api }: { api: KnowledgeApi }) {
  const [articles, setArticles] = useState<KnowledgeArticleSummary[]>([]);
  const [categories, setCategories] = useState<KnowledgeCategoryView[]>(
    FALLBACK_CATEGORIES
  );
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [queryText, setQueryText] = useState("");
  const [categoryFilter, setCategoryFilter] = useState("all");
  const [typeFilter, setTypeFilter] = useState<
    "all" | KnowledgeDocumentType
  >("all");
  const [sortMode, setSortMode] = useState<SortMode>("alpha");
  const [viewMode, setViewMode] = useState<ViewMode>("grouped");
  const [results, setResults] = useState<KnowledgeSearchHit[] | null>(null);
  const [searchError, setSearchError] = useState(false);
  const searchSeq = useRef(0);
  const categorySeq = useRef(0);

  const refreshCategories = useCallback(async () => {
    const seq = ++categorySeq.current;
    const next = await api.listCategories();
    if (seq === categorySeq.current) {
      setCategories(sortKnowledgeCategories(next));
    }
  }, [api]);

  useEffect(() => {
    let cancelled = false;
    api
      .listArticles()
      .then((list) => {
        if (!cancelled) setArticles(list);
      })
      .catch((error) => {
        console.error(error);
        if (!cancelled) setLoadError("Failed to load articles.");
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    const categoryRequest = ++categorySeq.current;
    api
      .listCategories()
      .then((nextCategories) => {
        if (!cancelled && categoryRequest === categorySeq.current) {
          setCategories(sortKnowledgeCategories(nextCategories));
        }
      })
      .catch((error) => {
        console.error(error);
      });
    return () => {
      cancelled = true;
    };
  }, [api]);

  useEffect(() => {
    const trimmed = queryText.trim();
    const seq = ++searchSeq.current;
    const timer = window.setTimeout(
      () => {
        if (!trimmed) {
          setResults(null);
          setSearchError(false);
          return;
        }
        api
          .searchArticles(trimmed)
          .then((hits) => {
            if (searchSeq.current === seq) {
              setResults(hits);
              setSearchError(false);
            }
          })
          .catch((error) => {
            console.error(error);
            if (searchSeq.current === seq) {
              setResults(null);
              setSearchError(true);
            }
          });
      },
      trimmed ? 250 : 0
    );
    return () => window.clearTimeout(timer);
  }, [queryText, api]);

  const categoryOptions = useMemo(() => {
    const map = new Map<string, KnowledgeCategoryView>();
    for (const category of categories) map.set(category.slug, category);
    for (const article of articles) {
      if (
        article.category !== KNOWLEDGE_UNCATEGORIZED &&
        !map.has(article.category)
      ) {
        map.set(article.category, {
          slug: article.category,
          label: knowledgeCategoryLabel(article.category),
          builtIn: false,
        });
      }
    }
    return sortKnowledgeCategories([...map.values()]);
  }, [articles, categories]);

  const items = useMemo(() => {
    if (searchError) return [];
    const base: DisplayItem[] = results
      ? results.map((hit) => ({
          article: hit.article,
          snippet: hit.snippet,
        }))
      : articles.map((article) => ({ article }));

    return base
      .filter(({ article }) => {
        if (
          categoryFilter !== "all" &&
          article.category !== categoryFilter.slice(1)
        ) {
          return false;
        }
        if (typeFilter !== "all" && article.documentType !== typeFilter) {
          return false;
        }
        return true;
      })
      .sort((a, b) => compareArticles(a.article, b.article, sortMode));
  }, [articles, results, searchError, categoryFilter, typeFilter, sortMode]);

  const groupedItems = useMemo(() => {
    const groups = new Map<string, DisplayItem[]>();
    for (const item of items) {
      const list = groups.get(item.article.category) ?? [];
      list.push(item);
      groups.set(item.article.category, list);
    }
    return [...groups.entries()].sort(([a], [b]) =>
      knowledgeCategoryLabel(a, categories).localeCompare(
        knowledgeCategoryLabel(b, categories)
      )
    );
  }, [items, categories]);

  const searching = queryText.trim().length > 0;
  const showGrouped = !searching && viewMode === "grouped";
  const selectClass =
    "w-full rounded-md border border-ink/50 bg-paper px-3 py-2 text-sm hover:bg-stone/20";

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold tracking-tight">Knowledge Base</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Internal SOPs, checklists, quick references, and reference docs —
            visible to authorized admins only.
          </p>
        </div>
        <Button asChild className="bg-ink/85 text-paper hover:bg-ink/75">
          <Link href="/admin/knowledge/new">
            <Plus aria-hidden="true" className="mr-1 h-4 w-4" />
            New article
          </Link>
        </Button>
      </div>

      <div className="grid grid-cols-2 gap-2 lg:grid-cols-[minmax(16rem,1fr)_11rem_11rem_11rem_12rem]">
        <div className="col-span-2 lg:col-span-1">
          <label htmlFor="kb-search" className="sr-only">
            Search the Knowledge Base
          </label>
          <div className="relative">
            <Search
              aria-hidden="true"
              className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground"
            />
            <input
              id="kb-search"
              type="search"
              value={queryText}
              onChange={(e) => setQueryText(e.target.value)}
              placeholder="Search titles, tags, and article text…"
              className="w-full rounded-md border border-ink/50 bg-paper py-2 pl-9 pr-3 text-sm"
            />
          </div>
        </div>
        <select
          id="kb-category-filter"
          aria-label="Filter by category"
          className={selectClass}
          value={categoryFilter}
          onChange={(event) => setCategoryFilter(event.target.value)}
        >
          <option value="all">All categories</option>
          <option value={`$${KNOWLEDGE_UNCATEGORIZED}`}>Uncategorized</option>
          {categoryOptions.map((category) => (
            <option key={category.slug} value={`$${category.slug}`}>
              {category.label}
            </option>
          ))}
        </select>
        <select
          id="kb-type-filter"
          aria-label="Filter by article type"
          className={selectClass}
          value={typeFilter}
          onChange={(event) =>
            setTypeFilter(event.target.value as "all" | KnowledgeDocumentType)
          }
        >
          <option value="all">All types</option>
          {KNOWLEDGE_DOCUMENT_TYPES.map((docType) => (
            <option key={docType} value={docType}>
              {knowledgeDocumentTypeLabel(docType)}
            </option>
          ))}
        </select>
        <select
          id="kb-sort"
          aria-label="Sort articles"
          className={selectClass}
          value={sortMode}
          onChange={(event) => setSortMode(event.target.value as SortMode)}
        >
          <option value="alpha">A to Z</option>
          <option value="updated">Recently updated</option>
        </select>
        <select
          id="kb-view"
          aria-label="Article view"
          className={selectClass}
          value={viewMode}
          onChange={(event) => setViewMode(event.target.value as ViewMode)}
        >
          <option value="grouped">Grouped by category</option>
          <option value="all">All articles</option>
        </select>
      </div>

      <details className="rounded-lg border border-stone bg-paper">
        <summary
          className={cn(
            "flex cursor-pointer items-center gap-2 px-4 py-2.5 text-sm font-medium hover:bg-stone/20",
            pressableClasses
          )}
        >
          <Settings2 aria-hidden="true" className="h-4 w-4" />
          Manage categories
        </summary>
        <div className="border-t border-stone p-3">
          <KnowledgeCategoryManager
            api={api}
            categories={categories}
            onChanged={refreshCategories}
          />
        </div>
      </details>

      {loadError && (
        <p role="alert" className="text-sm text-ember">
          {loadError}
        </p>
      )}

      {searchError && (
        <p role="alert" className="text-sm text-ember">
          Search failed. Check the connection and try again.
        </p>
      )}

      {loading ? (
        <p role="status" className="text-sm text-muted-foreground">
          Loading articles…
        </p>
      ) : articles.length === 0 ? (
        <div className="rounded-lg border border-stone bg-paper p-5 text-sm text-muted-foreground">
          <p>No articles yet.</p>
          <p className="mt-1">
            Create the first SOP to start building the internal handbook.
          </p>
        </div>
      ) : items.length === 0 ? (
        <div className="rounded-lg border border-stone bg-paper p-5 text-sm text-muted-foreground">
          <p>No articles match the current search and filters.</p>
          <p className="mt-1">Try a different term, category, or type.</p>
        </div>
      ) : searching || !showGrouped ? (
        <section aria-label={searching ? "Search results" : "All articles"}>
          <h2 className="text-sm font-semibold uppercase tracking-wide text-muted-foreground">
            {searching
              ? `${items.length} result${items.length === 1 ? "" : "s"}`
              : `All articles (${items.length})`}
          </h2>
          <ul className="mt-2 space-y-2">
            {items.map((item) => (
              <ArticleRow
                key={item.article.slug}
                article={item.article}
                categories={categories}
                snippet={item.snippet}
              />
            ))}
          </ul>
        </section>
      ) : (
        groupedItems.map(([category, categoryItems]) => (
          <section
            key={category}
            aria-label={knowledgeCategoryLabel(category, categories)}
          >
            <h2 className="text-sm font-semibold uppercase tracking-wide text-muted-foreground">
              {knowledgeCategoryLabel(category, categories)}
            </h2>
            <ul className="mt-2 space-y-2">
              {categoryItems.map((item) => (
                <ArticleRow
                  key={item.article.slug}
                  article={item.article}
                  categories={categories}
                />
              ))}
            </ul>
          </section>
        ))
      )}
    </div>
  );
}
