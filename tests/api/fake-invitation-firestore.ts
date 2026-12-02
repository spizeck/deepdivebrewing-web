import { FieldValue } from "firebase-admin/firestore";

// Minimal in-memory Admin Firestore covering what the invitation routes
// use: doc get/update/set/delete, equality where() queries, and
// runTransaction with buffered writes. `beforeTransaction` runs just before
// the transaction body so tests can simulate a concurrent change between
// the route's pre-checks and its transactional re-read.

type Doc = Record<string, unknown>;

export const store = new Map<string, Map<string, Doc>>();
export const hooks: { beforeTransaction: (() => void) | null } = {
  beforeTransaction: null,
};

export function resetFakeFirestore() {
  store.clear();
  hooks.beforeTransaction = null;
}

export function collectionData(name: string): Map<string, Doc> {
  let docs = store.get(name);
  if (!docs) {
    docs = new Map();
    store.set(name, docs);
  }
  return docs;
}

const deleteSentinel = FieldValue.delete();

function applyUpdate(name: string, id: string, data: Doc) {
  const docs = collectionData(name);
  const current = docs.get(id);
  if (!current) throw new Error(`NOT_FOUND: ${name}/${id}`);
  const next = { ...current };
  for (const [key, value] of Object.entries(data)) {
    if (value instanceof FieldValue && value.isEqual(deleteSentinel)) {
      delete next[key];
    } else {
      next[key] = value;
    }
  }
  docs.set(id, next);
}

interface FakeRef {
  id: string;
  collectionName: string;
}

function snapshot(ref: FakeRef) {
  const data = collectionData(ref.collectionName).get(ref.id);
  return { id: ref.id, exists: !!data, data: () => (data ? { ...data } : undefined) };
}

let autoId = 0;

function docRef(collectionName: string, id?: string) {
  const ref: FakeRef = { id: id ?? `auto-${++autoId}`, collectionName };
  return {
    ...ref,
    get: async () => snapshot(ref),
    set: async (data: Doc) => {
      collectionData(collectionName).set(ref.id, { ...data });
    },
    update: async (data: Doc) => applyUpdate(collectionName, ref.id, data),
    delete: async () => {
      collectionData(collectionName).delete(ref.id);
    },
  };
}

function query(collectionName: string, filters: Array<[string, unknown]>) {
  return {
    where: (field: string, _op: string, value: unknown) =>
      query(collectionName, [...filters, [field, value]]),
    orderBy: () => query(collectionName, filters),
    limit: () => query(collectionName, filters),
    get: async () => {
      const docs = [...collectionData(collectionName).entries()]
        .filter(([, data]) => filters.every(([f, v]) => data[f] === v))
        .map(([id, data]) => ({ id, data: () => ({ ...data }) }));
      return { empty: docs.length === 0, docs, size: docs.length };
    },
  };
}

export const fakeDb = {
  collection: (name: string) => ({
    doc: (id?: string) => docRef(name, id),
    where: (field: string, op: string, value: unknown) =>
      query(name, []).where(field, op, value),
    add: async (data: Doc) => {
      const ref = docRef(name);
      await ref.set(data);
      return ref;
    },
  }),
  runTransaction: async <T>(
    fn: (tx: {
      get: (ref: FakeRef) => Promise<ReturnType<typeof snapshot>>;
      set: (ref: FakeRef, data: Doc) => void;
      update: (ref: FakeRef, data: Doc) => void;
      delete: (ref: FakeRef) => void;
    }) => Promise<T>
  ): Promise<T> => {
    hooks.beforeTransaction?.();
    const writes: Array<() => void> = [];
    const result = await fn({
      get: async (ref) => snapshot(ref),
      set: (ref, data) =>
        writes.push(() => collectionData(ref.collectionName).set(ref.id, { ...data })),
      update: (ref, data) =>
        writes.push(() => applyUpdate(ref.collectionName, ref.id, data)),
      delete: (ref) =>
        writes.push(() => collectionData(ref.collectionName).delete(ref.id)),
    });
    for (const write of writes) write();
    return result;
  },
};
