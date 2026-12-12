/**
 * Current account names for display and search (ACCOUNT_ID_PLAN.md, Phase 4).
 * Reads the accounts list through the shared cache (usually 0 server reads).
 */
import { db } from '../firebase';
import { collection } from 'firebase/firestore';
import { getDocsCached, CACHE_KEYS } from './firestoreCache';
import { lowerName, withCurrentNames } from './accountRefs';

/**
 * @returns {Promise<{ idToName: Map<string,string>, namesByLower: Map<string,string[]>, oldToCurrent: Map<string,string> }>}
 *   namesByLower: lowercase current name → [current, ...earlier names] (lowercase)
 *   oldToCurrent: lowercase earlier name → current name (only when that is clear: one
 *   account had it, and no account has it as its current name)
 */
export async function loadAccountNames() {
    const snap = await getDocsCached(collection(db, 'accounts'), CACHE_KEYS.accounts);
    const idToName = new Map();
    const namesByLower = new Map();
    const earlier = new Map(); // lowercase earlier name → Set(current names)
    snap.forEach(d => {
        const data = d.data();
        const name = (data.name || '').trim();
        if (!name) return;
        idToName.set(d.id, name);
        const key = lowerName(name);
        const all = new Set([...(namesByLower.get(key) || [key]), ...(data.previousNames || []).map(lowerName)]);
        namesByLower.set(key, [...all].filter(Boolean));
        for (const p of data.previousNames || []) {
            const k = lowerName(p);
            if (!k || k === key) continue;
            if (!earlier.has(k)) earlier.set(k, new Set());
            earlier.get(k).add(name);
        }
    });
    const oldToCurrent = new Map();
    for (const [k, set] of earlier) if (set.size === 1 && !namesByLower.has(k)) oldToCurrent.set(k, [...set][0]);
    return { idToName, namesByLower, oldToCurrent };
}

/** Vouchers with current account names (for showing). Falls back to the saved names on error. */
export async function showCurrentNames(txns) {
    if (!Array.isArray(txns) || txns.length === 0) return txns;
    try {
        const { idToName, oldToCurrent } = await loadAccountNames();
        return txns.map(t => withCurrentNames(t, idToName, oldToCurrent));
    } catch {
        return txns;
    }
}

/**
 * Lowercase names to search vouchers by: the current name and the account's earlier
 * names (vouchers saved before a Tally rename keep the old name). At most 30 (Firestore).
 */
export async function searchNamesFor(name) {
    const key = lowerName(name);
    if (!key) return [key]; // never an empty list (array-contains-any rejects it)
    try {
        const { namesByLower } = await loadAccountNames();
        return (namesByLower.get(key) || [key]).slice(0, 30);
    } catch {
        return [key];
    }
}
