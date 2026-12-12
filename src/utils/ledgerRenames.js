/**
 * Ledger renames in Tally.
 *
 * A Tally ledger keeps its GUID when it is renamed. Every mirror sync remembers
 * GUID → name; when a GUID comes back with another name, only the app account (and its
 * follow-ups) is renamed — its vouchers are NOT rewritten (ACCOUNT_ID_PLAN.md, Phase 4):
 * - entries with an accountId find the account by id and are shown with its current name;
 * - older entries without one find it by the old name, kept in previousNames.
 */
import { db } from '../firebase';
import { collection, query, where, getDocs, writeBatch, doc, arrayUnion } from 'firebase/firestore';
import { fetchAccountIdsByName } from './tallyFirestorePush';
import { invalidateCache, CACHE_KEYS } from './firestoreCache';

export { detectRenames, renameInMemory } from './mirrorDiff';

const lower = (s) => (s || '').toString().trim().toLowerCase();
const BATCH_LIMIT = 450;

// ─────────────────────────────────────────────────────────
// Firestore
// ─────────────────────────────────────────────────────────

async function commitInBatches(ops, onProgress, label) {
    for (let i = 0; i < ops.length; i += BATCH_LIMIT) {
        if (label) onProgress(`${label}: ${Math.min(i + BATCH_LIMIT, ops.length)}/${ops.length}...`);
        const batch = writeBatch(db);
        ops.slice(i, i + BATCH_LIMIT).forEach(op => batch.update(op.ref, op.data));
        await batch.commit();
    }
}

/**
 * Rename app accounts to follow Tally.
 * @param {Array<{from, to}>} renames from detectRenames
 * @returns {Promise<{ renamed: Array<{from, to}>, conflicts: Array<{from, to}> }>}
 *   conflicts: the new name is already a separate account in the app — left for the user
 */
export async function applyLedgerRenames(renames, { onProgress = () => {} } = {}) {
    const result = { renamed: [], conflicts: [] };
    if (!renames.length) return result;

    const idMap = await fetchAccountIdsByName(renames.flatMap(r => [r.from, r.to]), { withPrevious: false });
    const now = new Date().toISOString();

    for (const r of renames) {
        const fromIds = idMap.get(lower(r.from)) || [];
        const toIds = (idMap.get(lower(r.to)) || []).filter(id => !fromIds.includes(id));
        if (fromIds.length === 0) continue;               // never saved in the app — nothing to rename
        if (toIds.length > 0) { result.conflicts.push({ guid: r.guid, from: r.from, to: r.to }); continue; }

        onProgress(`Tally rename: "${r.from}" → "${r.to}"...`);

        // 1. Follow-ups that show the account name
        const followOps = [];
        for (let i = 0; i < fromIds.length; i += 10) {
            const snap = await getDocs(query(collection(db, 'followUps'), where('accountId', 'in', fromIds.slice(i, i + 10))));
            snap.forEach(d => { if (lower(d.data().accountName) === lower(r.from)) followOps.push({ ref: d.ref, data: { accountName: r.to } }); });
        }
        await commitInBatches(followOps, onProgress);

        // 2. The account itself (every duplicate doc of it) — the old name goes to previousNames
        await commitInBatches(fromIds.map(id => ({
            ref: doc(db, 'accounts', id),
            data: { name: r.to, previousNames: arrayUnion(r.from), renamedInTallyAt: now },
        })), onProgress);

        result.renamed.push({ from: r.from, to: r.to });
    }
    // Screens and the voucher comparison read account names through the cache
    if (result.renamed.length > 0) invalidateCache(CACHE_KEYS.accounts);
    return result;
}
