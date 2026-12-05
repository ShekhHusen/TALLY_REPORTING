/**
 * firestoreCache.js — cut Firestore reads on the free (Spark) plan.
 *
 * Firestore bills one read per document returned by the server. Screens like the
 * Dashboard and Accounts tab re-read the whole `accounts` collection plus every
 * account's fiscal-year balance (~2,000 docs) every time they mount.
 *
 * getDocsCached() serves a query from the device's persistent Firestore cache
 * (IndexedDB, enabled in src/firebase.js — cache reads are free) when the same
 * query was fetched from the server less than `ttlMs` ago. Writes made on this
 * device update that cache immediately, so this device always sees its own
 * changes; changes made on *other* devices show up after the TTL (or on force).
 *
 * Use it only for read-only views. Code that reads before it writes (imports,
 * pushes, saving transactions) should keep calling getDocs() so it never acts on
 * stale data.
 */
import { getDocs, getDocsFromCache } from 'firebase/firestore';

export const DEFAULT_TTL_MS = 15 * 60 * 1000;
const STORAGE_PREFIX = 'fscache:';

// Per-tab memory: last server fetch per key, plus in-flight de-duplication
const memoryMeta = new Map(); // key -> { ts, count }
const inflight = new Map();   // key -> Promise<QuerySnapshot>

function readMeta(key) {
    const mem = memoryMeta.get(key);
    if (mem) return mem;
    try {
        const raw = localStorage.getItem(STORAGE_PREFIX + key);
        return raw ? JSON.parse(raw) : null;
    } catch {
        return null;
    }
}

function writeMeta(key, meta) {
    memoryMeta.set(key, meta);
    try { localStorage.setItem(STORAGE_PREFIX + key, JSON.stringify(meta)); } catch { /* ignore */ }
}

/**
 * The cached result is trusted only if it has about as many docs as the last
 * server result. This guards against a cache that was cleared or never persisted
 * (private window, IndexedDB blocked), which would otherwise return an empty or
 * partial list. Small differences are this device's own adds/deletes.
 */
function cacheLooksComplete(snap, meta) {
    const expected = meta.count || 0;
    if (expected === 0) return snap.size === 0;
    return Math.abs(snap.size - expected) <= Math.max(3, Math.ceil(expected * 0.02));
}

/**
 * Drop-in replacement for getDocs(query) for read-only screens.
 * @param {import('firebase/firestore').Query} q
 * @param {string} key   Stable name for this query, e.g. 'accounts' or `fyBalances:${fyId}`
 * @param {{ ttlMs?: number, force?: boolean }} [opts]  force: skip the cache (manual refresh)
 * @returns {Promise<import('firebase/firestore').QuerySnapshot>}
 */
export async function getDocsCached(q, key, { ttlMs = DEFAULT_TTL_MS, force = false } = {}) {
    if (!force) {
        const meta = readMeta(key);
        if (meta && Date.now() - meta.ts < ttlMs) {
            try {
                const snap = await getDocsFromCache(q);
                if (cacheLooksComplete(snap, meta)) return snap;
            } catch {
                // Not in cache — fall through to the server
            }
        }
    }

    if (inflight.has(key)) return inflight.get(key);
    const promise = getDocs(q)
        .then((snap) => {
            writeMeta(key, { ts: Date.now(), count: snap.size });
            return snap;
        })
        .finally(() => inflight.delete(key));
    inflight.set(key, promise);
    return promise;
}

/** Forget cached timestamps so the next read goes to the server. No arg = everything. */
export function invalidateCache(keyPrefix = '') {
    for (const key of [...memoryMeta.keys()]) {
        if (key.startsWith(keyPrefix)) memoryMeta.delete(key);
    }
    try {
        for (let i = localStorage.length - 1; i >= 0; i--) {
            const k = localStorage.key(i);
            if (k && k.startsWith(STORAGE_PREFIX + keyPrefix)) localStorage.removeItem(k);
        }
    } catch { /* ignore */ }
}

/** Shared cache keys so different screens reuse the same cached query. */
export const CACHE_KEYS = {
    accounts: 'accounts',
    fiscalYears: 'fiscalYears',
    fyBalances: (fyId) => `fyBalances:${fyId}`,
};
