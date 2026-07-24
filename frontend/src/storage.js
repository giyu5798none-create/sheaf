// Browser-storage keys — "sheaf-*", with a one-time migration off the legacy
// "grainflow-*" names (review prompt E3: the product is Sheaf; these keys
// predate the rebrand). Renaming them without a shim would silently log every
// existing user out and drop their desk, watchlist, and alerts.
//
// migrateKey() is a READ-MISS shim: when the new key is absent and the legacy
// one exists, the value moves across (copy first, then delete) and the caller
// gets back the new key either way. Callers use it in place of a literal:
//
//   const KEY = migrateKey(localStorage, "session");   // -> "sheaf-session"
//
// Static keys migrate once at module init, before any read or write in that
// module. Per-symbol keys (draw-<sym>, view-<sym>) migrate when their chart
// mounts, so only the symbols a user actually opens are touched.
//
// REMOVE AFTER 2026-10-23 (~90 days from the 2026-07-25 rename): delete
// migrateKey and its call sites, and inline the "sheaf-" literals. Sessions
// expire well inside that window, and anything not migrated by then belongs
// to a browser that has not opened Sheaf in three months.
//
// Named single-declaration exports only — the share bundler requires it.

const PREFIX = "sheaf-";
const LEGACY_PREFIX = "grainflow-";

export function migrateKey(store, name) {
  const key = PREFIX + name;
  try {
    if (store.getItem(key) === null) {
      const legacy = store.getItem(LEGACY_PREFIX + name);
      // Copy before delete: if setItem throws (quota), the legacy value is
      // still there for the next attempt rather than lost between the two.
      if (legacy !== null) {
        store.setItem(key, legacy);
        store.removeItem(LEGACY_PREFIX + name);
      }
    }
  } catch { /* private mode / file:// — every caller already tolerates a dead store */ }
  return key;
}
