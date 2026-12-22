// Three-way merge for Looper projects.
//
// `base` is the last version both sides agreed on, `local` is this tab's version and
// `remote` is the server's newer version. Changes made on only one side are kept.
// When both sides changed the same field of the same item, `prefer` decides the winner.
// Items in id-keyed lists (scenes, loops, ...) are merged one by one, so edits to
// different scenes or loops never overwrite each other.

export type Prefer = 'local' | 'remote';
type Merger = (base: unknown, local: unknown, remote: unknown, prefer: Prefer) => unknown;
type Rec = Record<string, unknown>;
type Identified = { id: string };

const same = (left: unknown, right: unknown) => left === right || JSON.stringify(left) === JSON.stringify(right);

const pick: Merger = (base, local, remote, prefer) => {
  if (same(local, base)) return remote;
  if (same(remote, base)) return local;
  return prefer === 'local' ? local : remote;
};

function mergeRecord(base: Rec | undefined, local: Rec, remote: Rec, prefer: Prefer, nested: Record<string, Merger> = {}): Rec {
  const result: Rec = {};
  const keys = new Set([...Object.keys(remote), ...Object.keys(local), ...Object.keys(base ?? {})]);
  keys.forEach((key) => {
    const merge = nested[key] ?? pick;
    const value = merge(base?.[key], local[key], remote[key], prefer);
    if (value !== undefined) result[key] = value;
  });
  return result;
}

const mergeFlatRecord: Merger = (base, local, remote, prefer) =>
  mergeRecord((base ?? {}) as Rec, (local ?? {}) as Rec, (remote ?? {}) as Rec, prefer);

const mergeById: Merger = (baseValue, localValue, remoteValue, prefer) => {
  const base = (baseValue ?? []) as Identified[];
  const local = (localValue ?? []) as Identified[];
  const remote = (remoteValue ?? []) as Identified[];
  const byId = (items: Identified[]) => new Map(items.map((item) => [item.id, item]));
  const baseItems = byId(base);
  const localItems = byId(local);
  const remoteItems = byId(remote);
  // Remote order first, then anything this tab added that the server hasn't seen.
  const order = [...remote.map((item) => item.id), ...local.map((item) => item.id).filter((id) => !remoteItems.has(id))];
  const result: Identified[] = [];
  for (const id of order) {
    const baseItem = baseItems.get(id);
    const localItem = localItems.get(id);
    const remoteItem = remoteItems.get(id);
    if (localItem && remoteItem) {
      result.push(same(localItem, remoteItem) ? remoteItem : mergeRecord(baseItem as Rec | undefined, localItem as Rec, remoteItem as Rec, prefer) as Identified);
    } else if (localItem) {
      // Missing remotely: either new here, or deleted remotely. A deletion loses to an edit, so no work is dropped.
      if (!baseItem || !same(localItem, baseItem)) result.push(localItem);
    } else if (remoteItem) {
      // Missing locally: either new remotely, or deleted here. Same rule.
      if (!baseItem || !same(remoteItem, baseItem)) result.push(remoteItem);
    }
  }
  return result;
};

const projectFields: Record<string, Merger> = {
  scenes: mergeById,
  loops: mergeById,
  categories: mergeById,
  people: mergeById,
  assets: mergeById,
  tagColors: mergeFlatRecord,
};

const withoutTimestamp = (project: Rec) => JSON.stringify({ ...project, updatedAt: '' });

export function mergeProjects<T extends Identified>(base: T | null, local: T, remote: T, prefer: Prefer): T {
  if (!base || local === base) return remote;
  if (remote === base) return local;
  // A different project id means one side opened or created a whole new project: take it as a whole.
  if (local.id !== base.id) return local;
  if (remote.id !== base.id) return remote;
  const merged = mergeRecord(base as unknown as Rec, local as unknown as Rec, remote as unknown as Rec, prefer, projectFields);
  // Return the remote object itself when nothing local survived, so the caller can tell there is nothing to save.
  return (withoutTimestamp(merged) === withoutTimestamp(remote as unknown as Rec) ? remote : merged) as unknown as T;
}
