const COLD_LIST_ATTEMPTS = 10;
const COLD_LIST_RETRY_MS = 300;
const CATALOG_SETTLE_RETRY_MS = 250;
const CATALOG_STABLE_READS = 3;
// Leave room for one changing snapshot to reset the stable count.
const CATALOG_SETTLE_READS = CATALOG_STABLE_READS + 1;

/**
 * Load a list, retrying while it is empty. Since OpenCode 2.2.7, a cold
 * location answers list reads before its plugins finish loading.
 */
export async function coldList<T>(
  load: () => Promise<T[]>,
  attempts = COLD_LIST_ATTEMPTS,
): Promise<T[]> {
  let items: T[] = [];
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (attempt > 0)
      await new Promise((resolve) => setTimeout(resolve, COLD_LIST_RETRY_MS));
    items = await load();
    if (items.length > 0) break;
  }
  return items;
}

/**
 * Load a list and wait until consecutive reads agree. A booting OpenCode
 * location can answer with its pre-config global catalog first, then replace
 * it with the workspace catalog once the config loads; returning the first
 * snapshot exposes providers the workspace does not actually have. Reports
 * `settled: false` when the list stays empty or the read cap is reached, so
 * the caller can try again later.
 */
export async function settledList<T>(
  load: () => Promise<T[]>,
): Promise<{ items: T[]; settled: boolean }> {
  const fingerprint = (value: T[]) =>
    value
      .map((item) => JSON.stringify(item))
      .sort()
      .join("\n");
  let items = await coldList(load);
  if (items.length === 0) return { items, settled: false };
  let key = fingerprint(items);
  let stable = 1;
  for (let attempt = 0; attempt < CATALOG_SETTLE_READS; attempt++) {
    await new Promise((resolve) =>
      setTimeout(resolve, CATALOG_SETTLE_RETRY_MS),
    );
    const next = await load();
    if (next.length === 0) continue;
    const nextKey = fingerprint(next);
    if (nextKey !== key) {
      items = next;
      key = nextKey;
      stable = 1;
      continue;
    }
    items = next;
    stable += 1;
    if (stable >= CATALOG_STABLE_READS) return { items, settled: true };
  }
  return { items, settled: false };
}
