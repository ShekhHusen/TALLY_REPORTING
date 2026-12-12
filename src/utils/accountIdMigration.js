/**
 * One-time upgrade of saved data to account ids (ACCOUNT_ID_PLAN.md, Phase 3).
 *
 * 1. linkTallyGuids: save each Tally ledger's GUID on its app account (by name).
 * 2. runVoucherUpgrade: give every saved voucher entry its accountId.
 * 3. findDuplicateAccounts / mergeDuplicateAccounts: one account doc per name (Phase 5).
 *    - pages through the whole transactions collection in document-id order;
 *    - after every page the position is saved in system/accountIdMigration, so it can
 *      stop (daily write limit, closed tab, error) and continue later from there;
 *    - one write per voucher that needs it, only once; already-upgraded vouchers are skipped.
 */
import { db } from '../firebase';
import {
    collection, doc, getDoc, getDocs, query, orderBy, startAfter, limit, documentId,
    writeBatch, setDoc, arrayUnion, getCountFromServer, where,
} from 'firebase/firestore';
import { invalidateCache, CACHE_KEYS } from './firestoreCache';
import { mergeAccountDocs } from './tallyCompare';
import { upgradePatch, lowerName, planDuplicateMerge, remapAccountIds, docsOf } from './accountRefs';

const STATE_REF = () => doc(db, 'system', 'accountIdMigration');
const PAGE = 300;
const BATCH_LIMIT = 450;
export const DEFAULT_DAILY_WRITES = 15000; // free plan: 20,000 writes/day — leave room for normal work

let running = false;
/** True while an upgrade runs in this browser (Mirror auto-sync waits for it). */
export const isAccountMigrationRunning = () => running;

const today = () => {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

export async function loadMigrationState() {
    const snap = await getDoc(STATE_REF());
    return snap.exists() ? snap.data() : null;
}

/**
 * Database started empty with account ids already in place: nothing to upgrade.
 * Saved so the card stays hidden after vouchers arrive.
 */
export async function markFreshStart() {
    const state = { done: true, freshStart: true, scanned: 0, updated: 0, legacy: 0, unresolved: {}, doneAt: new Date().toISOString() };
    await setDoc(STATE_REF(), state, { merge: true });
    return state;
}

/** Vouchers in Firestore (1 read per 1,000) — for the estimate before starting. */
export async function countVouchers() {
    const res = await getCountFromServer(collection(db, 'transactions'));
    return res.data().count;
}

/** lowercase name → [primary doc id, ...duplicate doc ids], plus the merged account list. */
async function loadAccountIndex() {
    const snap = await getDocs(collection(db, 'accounts'));
    const accounts = mergeAccountDocs(snap);
    const idsByName = new Map();
    for (const a of accounts) {
        const ids = [a.id, ...(a.allDocIds || []).filter(id => id !== a.id)];
        idsByName.set(lowerName(a.name), ids);
    }
    return { accounts, idsByName };
}

// ─────────────────────────────────────────────────────────
// 1. Accounts ↔ Tally GUIDs
// ─────────────────────────────────────────────────────────

/**
 * @param {Array<{name, guid}>} ledgers Tally ledger list (Masters)
 * @returns {Promise<{ linked:number, already:number, notInApp:string[] }>}
 */
export async function linkTallyGuids(ledgers, { onProgress = () => {} } = {}) {
    onProgress('Reading accounts...');
    const { accounts } = await loadAccountIndex();
    const byName = new Map(accounts.map(a => [lowerName(a.name), a]));
    const ops = [];
    const result = { linked: 0, already: 0, notInApp: [] };
    for (const l of ledgers || []) {
        const guid = (l?.guid || '').trim();
        if (!guid || !l.name) continue;
        const a = byName.get(lowerName(l.name));
        if (!a) { result.notInApp.push(l.name); continue; }
        if ((a.tallyGuids || []).includes(guid)) { result.already++; continue; }
        a.tallyGuids = [...(a.tallyGuids || []), guid];
        ops.push({ ref: doc(db, 'accounts', a.id), guid });
    }
    for (let i = 0; i < ops.length; i += BATCH_LIMIT) {
        onProgress(`Linking accounts to Tally: ${Math.min(i + BATCH_LIMIT, ops.length)}/${ops.length}...`);
        const batch = writeBatch(db);
        ops.slice(i, i + BATCH_LIMIT).forEach(op => batch.set(op.ref, { tallyGuids: arrayUnion(op.guid) }, { merge: true }));
        await batch.commit();
    }
    result.linked = ops.length;
    await setDoc(STATE_REF(), { guidsLinkedAt: new Date().toISOString(), guidsLinked: result.linked + result.already }, { merge: true });
    return result;
}

// ─────────────────────────────────────────────────────────
// 2. Vouchers
// ─────────────────────────────────────────────────────────

/**
 * Continue (or start) the voucher upgrade.
 * @param {{ dailyWrites?:number, onProgress?:Function, shouldStop?:() => boolean }} opts
 * @returns {Promise<object>} the saved state ({ done, scanned, updated, legacy, unresolved, ... })
 */
export async function runVoucherUpgrade({ dailyWrites = DEFAULT_DAILY_WRITES, onProgress = () => {}, shouldStop = () => false } = {}) {
    if (running) throw new Error('The upgrade is already running in this browser.');
    running = true;
    try {
        const prev = (await loadMigrationState()) || {};
        if (prev.done) return prev;

        onProgress('Reading accounts...');
        const { idsByName } = await loadAccountIndex();

        const day = today();
        const state = {
            cursor: prev.cursor || null,
            scanned: prev.scanned || 0,
            updated: prev.updated || 0,
            legacy: prev.legacy || 0,
            unresolved: prev.unresolved || {},
            startedAt: prev.startedAt || new Date().toISOString(),
            writesDay: day,
            writesToday: prev.writesDay === day ? (prev.writesToday || 0) : 0,
            done: false,
        };
        let stoppedFor = '';

        for (;;) {
            if (shouldStop()) { stoppedFor = 'stopped'; break; }
            if (state.writesToday + PAGE + 1 > dailyWrites) { stoppedFor = 'limit'; break; }

            const parts = [collection(db, 'transactions'), orderBy(documentId()), limit(PAGE)];
            if (state.cursor) parts.splice(2, 0, startAfter(state.cursor));
            const snap = await getDocs(query(...parts));
            if (snap.empty) { state.done = true; break; }

            const updates = [];
            snap.forEach(d => {
                const r = upgradePatch(d.data(), idsByName);
                if (r.legacy) state.legacy++;
                r.unresolved.forEach(n => {
                    const k = n.trim();
                    if (k in state.unresolved || Object.keys(state.unresolved).length < 50) state.unresolved[k] = (state.unresolved[k] || 0) + 1;
                });
                if (r.patch) updates.push({ ref: d.ref, patch: r.patch });
            });
            for (let i = 0; i < updates.length; i += BATCH_LIMIT) {
                const batch = writeBatch(db);
                updates.slice(i, i + BATCH_LIMIT).forEach(u => batch.update(u.ref, u.patch));
                await batch.commit();
            }

            state.scanned += snap.size;
            state.updated += updates.length;
            state.writesToday += updates.length + 1; // + the state save below
            state.cursor = snap.docs[snap.docs.length - 1].id;
            state.lastRunAt = new Date().toISOString();
            await setDoc(STATE_REF(), state, { merge: true });
            onProgress(`Upgrading vouchers: ${state.scanned} checked, ${state.updated} updated...`);
            if (snap.size < PAGE) { state.done = true; break; }
        }

        state.lastRunAt = new Date().toISOString();
        if (state.done) state.doneAt = state.lastRunAt;
        state.stoppedFor = state.done ? '' : stoppedFor;
        await setDoc(STATE_REF(), state, { merge: true });
        return state;
    } finally {
        running = false;
    }
}

// ─────────────────────────────────────────────────────────
// 3. Duplicate account docs (Phase 5)
// ─────────────────────────────────────────────────────────

const signedClosing = (fy) => {
    const v = Math.round((parseFloat(fy?.closingBalance) || 0) * 100) / 100;
    return fy?.closingBalanceType === 'Cr' ? -v : v;
};

/**
 * Account names saved as more than one doc, with what merging would do.
 * Reads: all accounts + the FY docs of the duplicate groups only.
 * @returns {Promise<Array<{ key, name, primaryId, dupIds, patch, fys: Array<{fyId, fyName, closings: number[], differs: boolean, copyFrom: string|null}> }>>}
 */
export async function findDuplicateAccounts() {
    const groups = planDuplicateMerge(docsOf(await getDocs(collection(db, 'accounts'))));
    for (const g of groups) {
        const byFy = new Map(); // fyId → [{docId, data}]
        for (const id of [g.primaryId, ...g.dupIds]) {
            const snap = await getDocs(collection(db, 'accounts', id, 'fiscalYears'));
            snap.forEach(d => {
                if (!byFy.has(d.id)) byFy.set(d.id, []);
                byFy.get(d.id).push({ docId: id, data: d.data() });
            });
        }
        g.fys = [...byFy.entries()].map(([fyId, list]) => {
            const closings = list.map(x => signedClosing(x.data));
            return {
                fyId,
                fyName: list[0].data.fyName || fyId,
                closings,
                differs: closings.some(c => Math.abs(c - closings[0]) > 0.5),
                // the primary keeps its own FY doc; one only on a duplicate is copied over
                copyFrom: list.some(x => x.docId === g.primaryId) ? null : list[0].docId,
                data: list.find(x => x.docId === g.primaryId)?.data || list[0].data,
            };
        });
    }
    return groups;
}

async function commitOps(ops) {
    for (let i = 0; i < ops.length; i += BATCH_LIMIT) {
        const batch = writeBatch(db);
        ops.slice(i, i + BATCH_LIMIT).forEach(op => {
            if (op.del) batch.delete(op.ref);
            else if (op.merge) batch.set(op.ref, op.data, { merge: true });
            else batch.update(op.ref, op.data);
        });
        await batch.commit();
    }
}

/**
 * Merge every duplicate into its primary doc, then delete the duplicates.
 * Safe to run again if it stops: the groups are found again from what is left.
 * @param {Array} groups from findDuplicateAccounts
 * @returns {Promise<{ merged:number, deletedDocs:number, vouchers:number, followUps:number, users:number }>}
 */
export async function mergeDuplicateAccounts(groups, { onProgress = () => {} } = {}) {
    const result = { merged: 0, deletedDocs: 0, vouchers: 0, followUps: 0, users: 0 };
    if (!groups.length) return result;
    const idMap = new Map(groups.flatMap(g => g.dupIds.map(id => [id, g.primaryId])));
    const dupIds = [...idMap.keys()];

    // 1. Primary docs: merged fields + FY docs that only a duplicate had
    onProgress('Updating the kept accounts...');
    const ops = [];
    for (const g of groups) {
        ops.push({ ref: doc(db, 'accounts', g.primaryId), merge: true, data: { ...g.patch, mergedDocIds: arrayUnion(...g.dupIds) } });
        for (const fy of g.fys || []) {
            if (fy.copyFrom) ops.push({ ref: doc(db, 'accounts', g.primaryId, 'fiscalYears', fy.fyId), merge: true, data: fy.data });
        }
    }
    await commitOps(ops);

    // 2. Vouchers that point at a duplicate
    const vOps = new Map();
    for (let i = 0; i < dupIds.length; i += 30) {
        onProgress(`Finding vouchers of merged accounts... (${Math.min(i + 30, dupIds.length)}/${dupIds.length})`);
        const snap = await getDocs(query(collection(db, 'transactions'), where('involvedAccountIds', 'array-contains-any', dupIds.slice(i, i + 30))));
        snap.forEach(d => {
            const patch = remapAccountIds(d.data(), idMap);
            if (patch) vOps.set(d.id, { ref: d.ref, data: patch });
        });
    }
    onProgress(`Pointing ${vOps.size} vouchers at the kept accounts...`);
    await commitOps([...vOps.values()]);
    result.vouchers = vOps.size;

    // 3. Follow-ups
    const fOps = [];
    for (let i = 0; i < dupIds.length; i += 30) {
        const snap = await getDocs(query(collection(db, 'followUps'), where('accountId', 'in', dupIds.slice(i, i + 30))));
        snap.forEach(d => fOps.push({ ref: d.ref, data: { accountId: idMap.get(d.data().accountId) } }));
    }
    await commitOps(fOps);
    result.followUps = fOps.length;

    // 4. Users' hidden-account lists
    const uOps = [];
    (await getDocs(collection(db, 'users'))).forEach(d => {
        const list = d.data().ignoredAccounts || [];
        if (!list.some(id => idMap.has(id))) return;
        uOps.push({ ref: d.ref, data: { ignoredAccounts: [...new Set(list.map(id => idMap.get(id) || id))] } });
    });
    await commitOps(uOps);
    result.users = uOps.length;

    // 5. Delete the duplicates (their FY docs first) — last, so a stop before here loses nothing
    onProgress('Deleting the duplicate account docs...');
    const dOps = [];
    for (const id of dupIds) {
        (await getDocs(collection(db, 'accounts', id, 'fiscalYears'))).forEach(d => dOps.push({ ref: d.ref, del: true }));
        dOps.push({ ref: doc(db, 'accounts', id), del: true });
    }
    await commitOps(dOps);
    result.deletedDocs = dupIds.length;
    result.merged = groups.length;

    invalidateCache(CACHE_KEYS.accounts);
    invalidateCache('fyBalances:');
    return result;
}
