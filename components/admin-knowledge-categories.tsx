"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { pressableClasses, cn } from "@/lib/utils";
import {
  KnowledgeApiError,
  type KnowledgeApi,
} from "@/lib/knowledge-client";
import {
  slugifyKnowledgeTitle,
  type KnowledgeCategoryView,
} from "@/lib/knowledge-common";

const inputClass = "w-full rounded-md border border-ink/50 px-3 py-2 text-sm";

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof KnowledgeApiError ? error.message : fallback;
}

function CategoryRow({
  category,
  api,
  onChanged,
  busy,
  setBusy,
  setMessage,
}: {
  category: KnowledgeCategoryView;
  api: KnowledgeApi;
  onChanged: () => Promise<void>;
  busy: string;
  setBusy: (value: string) => void;
  setMessage: (value: string) => void;
}) {
  const [label, setLabel] = useState(category.label);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const rowBusy = busy === category.slug;
  const dirty = label.trim() !== category.label;

  async function save() {
    setBusy(category.slug);
    setMessage("");
    try {
      await api.updateCategory(category.slug, {
        slug: category.slug,
        label: label.trim(),
      });
      try {
        await onChanged();
        setMessage(`Saved ${label.trim()}.`);
      } catch {
        setMessage(`Saved ${label.trim()}, but refreshing the list failed.`);
      }
    } catch (error) {
      setMessage(errorMessage(error, "Failed to save category."));
    } finally {
      setBusy("");
    }
  }

  async function remove() {
    setBusy(category.slug);
    setMessage("");
    try {
      await api.deleteCategory(category.slug);
      try {
        await onChanged();
        setMessage(`Deleted ${category.label}.`);
      } catch {
        setMessage(`Deleted ${category.label}, but refreshing the list failed.`);
      }
    } catch (error) {
      setMessage(errorMessage(error, "Failed to delete category."));
      setConfirmingDelete(false);
    } finally {
      setBusy("");
    }
  }

  return (
    <li className="grid gap-2 rounded-md border border-stone bg-paper p-3 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-center">
      <label className="text-sm">
        <span className="sr-only">Category name for {category.slug}</span>
        <input
          className={inputClass}
          value={label}
          disabled={rowBusy}
          onChange={(event) => {
            setLabel(event.target.value);
            setConfirmingDelete(false);
          }}
        />
      </label>
      <div className="flex flex-wrap gap-2">
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={rowBusy || !dirty || !label.trim()}
          onClick={save}
        >
          Save
        </Button>
        {confirmingDelete ? (
          <>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={rowBusy}
              onClick={remove}
              className="border-ember/50 text-ember hover:bg-ember/10"
            >
              Confirm delete
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={rowBusy}
              onClick={() => setConfirmingDelete(false)}
            >
              Cancel
            </Button>
          </>
        ) : (
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={rowBusy}
            onClick={() => setConfirmingDelete(true)}
          >
            Delete
          </Button>
        )}
      </div>
    </li>
  );
}

export function KnowledgeCategoryManager({
  api,
  categories,
  onChanged,
}: {
  api: KnowledgeApi;
  categories: KnowledgeCategoryView[];
  onChanged: () => Promise<void>;
}) {
  const [newLabel, setNewLabel] = useState("");
  const [busy, setBusy] = useState("");
  const [message, setMessage] = useState("");

  async function addCategory() {
    const label = newLabel.trim();
    const slug = slugifyKnowledgeTitle(label);
    if (!slug) {
      setMessage("Enter a category name using letters or numbers.");
      return;
    }
    setBusy("new");
    setMessage("");
    try {
      await api.createCategory({ slug, label });
      setNewLabel("");
      try {
        await onChanged();
        setMessage(`Added ${label}.`);
      } catch {
        setMessage(`Added ${label}, but refreshing the list failed.`);
      }
    } catch (error) {
      setMessage(errorMessage(error, "Failed to add category."));
    } finally {
      setBusy("");
    }
  }

  return (
    <div className="space-y-3">
      <p className="text-sm text-muted-foreground">
        Add or rename categories, or delete categories that no article uses.
        Articles keep their existing category until an editor intentionally
        changes and saves them.
      </p>
      <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_auto]">
        <label className="text-sm">
          <span className="sr-only">New category name</span>
          <input
            className={inputClass}
            value={newLabel}
            disabled={busy !== ""}
            placeholder="New category name"
            onChange={(event) => setNewLabel(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                void addCategory();
              }
            }}
          />
        </label>
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={busy !== "" || !newLabel.trim()}
          onClick={addCategory}
          className={cn(pressableClasses)}
        >
          Add category
        </Button>
      </div>
      {message && (
        <p role="status" className="text-sm text-ocean">
          {message}
        </p>
      )}
      <ul className="space-y-2">
        {categories.map((category) => (
          <CategoryRow
            key={`${category.slug}:${category.label}`}
            category={category}
            api={api}
            onChanged={onChanged}
            busy={busy}
            setBusy={setBusy}
            setMessage={setMessage}
          />
        ))}
      </ul>
    </div>
  );
}
