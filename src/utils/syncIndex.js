/**
 * syncIndex.js — Firestore side of the Tally mirror.
 *
 * Collection `syncIndex`, per fiscal year:
 *   {fyId}_{YYYY-MM}   kind 'month'    { vouchers: { guid: indexValue }, count }   (see mirrorDiff.js)
 *   {fyId}_balances    kind 'balances' { ledgers: { lowercaseName: [opening, closing] } }
 *   {fyId}_status      kind 'status'   { lastRunAt, lastResult, bootstrapped }
 *
 * One query reads the whole FY (~14 docs), so a mirror run costs ~14 reads plus
 * whatever actually changed.
 */
import { db } from '../firebase';
import { collection, doc, getDocs, query, where, writeBatch } from 'firebase/firestore';
import { sameIndexMonth } from './mirrorDiff';

const COL = 'syncIndex';
const BATCH_LIMIT = 450;

/**
 * @returns {Promise<{ months: Map<string, object>, balances: object|null, status: object|null, known: Map<string, number> }>}
 *   known = all months merged: guid → index value
 */
export async function loadSyncIndex(fy) {
    const snap = await getDocs(query(collection(db, COL), where('fyId', '==', fy.id)));
    const months = new Map();
    let balances = null;
    let ledgerGuids = null;
    let status = null;
    snap.forEach(d => {
        const data = d.data();
        if (data.kind === 'month') months.set(data.month, data.vouchers || {});
        else if (data.kind === 'balances') { balances = data.ledgers || {}; ledgerGuids = data.ledgerGuids || null; }
        else if (data.kind === 'status') status = data;
    });
    const known = new Map();
    for (const vouchers of months.values()) {
        for (const [guid, v] of Object.entries(vouchers)) known.set(guid, Number(v) || 0);
    }
    return { months, balances, ledgerGuids, status, known };
}

/**
 * Write month docs that changed (and empty out months that no longer have vouchers).
 * @param {Map<string, object>} next  month → vouchers
 * @param {Map<string, object>} prev  month → vouchers (as loaded)
 * @returns {Promise<number>} docs written
 */
export async function saveIndexMonths(fy, next, prev) {
    const ops = [];
    for (const [month, vouchers] of next) {
        if (prev.has(month) && sameIndexMonth(prev.get(month), vouchers)) continue;
        ops.push({ month, vouchers });
    }
    for (const month of prev.keys()) {
        if (!next.has(month)) ops.push({ month, vouchers: {} });
    }
    for (let i = 0; i < ops.length; i += BATCH_LIMIT) {
        const batch = writeBatch(db);
        ops.slice(i, i + BATCH_LIMIT).forEach(({ month, vouchers }) => {
            batch.set(doc(db, COL, `${fy.id}_${month}`), {
                fyId: fy.id,
                kind: 'month',
                month,
                vouchers,
                count: Object.keys(vouchers).length,
                updatedAt: new Date().toISOString(),
            });
        });
        await batch.commit();
    }
    return ops.length;
}

/** ledgerGuids: Tally ledger GUID → name, used to spot ledgers renamed in Tally. */
export function saveBalanceSnapshot(fy, ledgers, ledgerGuids) {
    const batch = writeBatch(db);
    batch.set(doc(db, COL, `${fy.id}_balances`), {
        fyId: fy.id, kind: 'balances', ledgers, updatedAt: new Date().toISOString(),
        ...(ledgerGuids ? { ledgerGuids } : {}),
    });
    return batch.commit();
}

export function saveMirrorStatus(fy, status) {
    const batch = writeBatch(db);
    batch.set(doc(db, COL, `${fy.id}_status`), { fyId: fy.id, kind: 'status', ...status }, { merge: true });
    return batch.commit();
}

/** Every Firestore transaction dated inside the FY (first run only — one read per voucher). */
export async function readFyTransactions(fy) {
    const snap = await getDocs(query(
        collection(db, 'transactions'),
        where('date', '>=', fy.startDate),
        where('date', '<=', fy.endDate),
    ));
    const out = [];
    snap.forEach(d => out.push({ id: d.id, ...d.data() }));
    return out;
}
