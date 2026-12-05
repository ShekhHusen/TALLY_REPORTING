/**
 * tallyFirestorePush.js — the ONE pipeline that saves vouchers to Firestore.
 *
 * Used by both:
 *   - Tally Sync tab  (vouchers fetched live from Tally)
 *   - Import tab      (vouchers from an uploaded Transactions.json)
 *
 * Both sources build identical records via utils/voucherRecord.js.
 *
 * What a push does:
 *  1. Keep vouchers inside the selected fiscal year (cancelled ones are always kept
 *     so an earlier saved copy can be removed).
 *  2. Look up only the vouchers being pushed (by id) — never the whole collection.
 *  3. Classify: new / changed / unchanged / cancelled-and-saved-before.
 *  4. Balance deltas per account & FY:
 *        new        → + its entries
 *        changed    → − old entries + new entries   (edits in Tally fix balances)
 *        cancelled  → − old entries, document deleted
 *        unchanged  → nothing (not re-written either)
 *  5. Auto-create accounts that don't exist yet; write vouchers; update FY balances.
 */

import { db } from '../firebase';
import {
    collection, writeBatch, doc, getDocs, query, where, getDoc, setDoc, documentId
} from 'firebase/firestore';
import { fetchFiscalYears } from './fiscalYear';
import { voucherSignature } from './voucherRecord';

// ─────────────────────────────────────────────────────────
// Utilities
// ─────────────────────────────────────────────────────────

const IN_LIMIT = 30;       // Firestore 'in' query limit
const BATCH_LIMIT = 450;   // stay under the 500-op batch limit

function chunkArray(arr, size) {
    const chunked = [];
    for (let i = 0; i < arr.length; i += size) chunked.push(arr.slice(i, i + size));
    return chunked;
}

const lower = (name) => (name || '').toLowerCase().trim();
const round2 = (n) => Math.round(n * 100) / 100;

/** Run async jobs a few at a time. */
async function inGroups(items, size, fn) {
    const out = [];
    for (const group of chunkArray(items, size)) {
        out.push(...await Promise.all(group.map(fn)));
    }
    return out;
}

/** Ledger entries of a stored/parsed voucher (supports old 2-entry records). */
function entriesOf(t) {
    const debit = (t.allDebitEntries && t.allDebitEntries.length > 0)
        ? t.allDebitEntries
        : (t.debitAccount && t.debitAccount !== '-' ? [{ name: t.debitAccount, amount: t.debitAmount }] : []);
    const credit = (t.allCreditEntries && t.allCreditEntries.length > 0)
        ? t.allCreditEntries
        : (t.creditAccount && t.creditAccount !== '-' ? [{ name: t.creditAccount, amount: t.creditAmount }] : []);
    return { debit, credit };
}

function accountNamesOf(t) {
    const { debit, credit } = entriesOf(t);
    return [...debit, ...credit].map(e => (e.name || '').trim()).filter(n => n && n !== '-');
}

/** Remove UI-only fields (e.g. _syncAction) before saving. */
function toStoredRecord(t) {
    const out = {};
    for (const [k, v] of Object.entries(t)) {
        if (k.startsWith('_') || v === undefined) continue;
        out[k] = v;
    }
    delete out.isCancelled;
    delete out.cancelReason;
    return out;
}

// ─────────────────────────────────────────────────────────
// Step 1: Fiscal year filter
// ─────────────────────────────────────────────────────────

export function filterTransactionsByFY(transactions, activeFY) {
    if (!activeFY || !activeFY.startDate || !activeFY.endDate) {
        return { valid: transactions, skippedCount: 0 };
    }
    const valid = transactions.filter(txn =>
        txn.date && txn.date >= activeFY.startDate && txn.date <= activeFY.endDate
    );
    return { valid, skippedCount: transactions.length - valid.length };
}

// ─────────────────────────────────────────────────────────
// Step 2: Targeted lookups (only the docs we need)
// ─────────────────────────────────────────────────────────

/** id → stored data, for the given voucher ids only. */
export async function fetchExistingTransactions(ids) {
    const unique = [...new Set(ids.filter(Boolean))];
    const existing = new Map();
    await inGroups(chunkArray(unique, IN_LIMIT), 8, async (chunk) => {
        const snap = await getDocs(query(collection(db, 'transactions'), where(documentId(), 'in', chunk)));
        snap.forEach(d => existing.set(d.id, d.data()));
    });
    return existing;
}

/**
 * lowercase account name → [docIds], for the given names.
 * Exact-name queries first (cheap). Only if some names are not found exactly
 * (brand-new account, or different letter case) is the full list read once.
 */
export async function fetchAccountIdsByName(names) {
    const unique = [...new Set(names.map(n => (n || '').trim()).filter(Boolean))];
    const map = new Map();
    const add = (data, id) => {
        const key = lower(data.name);
        if (!key) return;
        if (!map.has(key)) map.set(key, []);
        if (!map.get(key).includes(id)) map.get(key).push(id);
    };

    await inGroups(chunkArray(unique, IN_LIMIT), 8, async (chunk) => {
        const snap = await getDocs(query(collection(db, 'accounts'), where('name', 'in', chunk)));
        snap.forEach(d => add(d.data(), d.id));
    });

    const missing = unique.filter(n => !map.has(lower(n)));
    if (missing.length > 0) {
        const snap = await getDocs(collection(db, 'accounts'));
        snap.forEach(d => add(d.data(), d.id));
    }
    return map;
}

// ─────────────────────────────────────────────────────────
// Step 3: Classify vouchers
// ─────────────────────────────────────────────────────────

/**
 * @returns {{
 *   valid: Array, skippedCount: number,
 *   newTxns: Array, changedTxns: Array<{ txn, old }>, unchangedCount: number,
 *   cancelledTxns: Array<{ txn, old }>, cancelledNotSaved: number, existing: Map
 * }}
 */
async function classify(transactions, activeFY) {
    const cancelled = transactions.filter(t => t.isCancelled);
    const active = transactions.filter(t => !t.isCancelled);
    const { valid, skippedCount } = filterTransactionsByFY(active, activeFY);

    const existing = await fetchExistingTransactions([...valid, ...cancelled].map(t => t.id));

    const newTxns = [];
    const changedTxns = [];
    let unchangedCount = 0;
    valid.forEach(txn => {
        const old = existing.get(txn.id);
        if (!old) newTxns.push(txn);
        else if (voucherSignature(old) !== voucherSignature(txn)) changedTxns.push({ txn, old });
        else unchangedCount++;
    });

    const cancelledTxns = [];
    let cancelledNotSaved = 0;
    cancelled.forEach(txn => {
        const old = existing.get(txn.id);
        if (old) cancelledTxns.push({ txn, old });
        else cancelledNotSaved++;
    });

    return { valid, skippedCount, newTxns, changedTxns, unchangedCount, cancelledTxns, cancelledNotSaved, existing };
}

// ─────────────────────────────────────────────────────────
// Step 4: Balance deltas
// ─────────────────────────────────────────────────────────

function buildDeltas({ newTxns, changedTxns, cancelledTxns }, activeFY, fiscalYears) {
    const deltas = new Map(); // `${fyId}§${lowerName}` -> { fy, name, debit, credit }
    let unplaced = 0;

    const fyForDate = (date) => {
        if (activeFY && date >= activeFY.startDate && date <= activeFY.endDate) return activeFY;
        return fiscalYears.find(f => f.startDate && f.endDate && date >= f.startDate && date <= f.endDate) || null;
    };

    const apply = (t, sign) => {
        const fy = fyForDate(t.date || '');
        if (!fy) { unplaced++; return; }
        const { debit, credit } = entriesOf(t);
        const add = (e, side) => {
            const key = lower(e.name);
            if (!key || key === '-') return;
            const k = `${fy.id}§${key}`;
            if (!deltas.has(k)) deltas.set(k, { fy, name: e.name.trim(), debit: 0, credit: 0 });
            deltas.get(k)[side] += sign * (parseFloat(e.amount) || 0);
        };
        debit.forEach(e => add(e, 'debit'));
        credit.forEach(e => add(e, 'credit'));
    };

    newTxns.forEach(t => apply(t, +1));
    changedTxns.forEach(({ txn, old }) => { apply(old, -1); apply(txn, +1); });
    cancelledTxns.forEach(({ old }) => apply(old, -1));

    // Drop deltas that cancel out (e.g. a narration-only edit)
    for (const [k, d] of deltas) {
        d.debit = round2(d.debit);
        d.credit = round2(d.credit);
        if (d.debit === 0 && d.credit === 0) deltas.delete(k);
    }
    return { deltas, unplaced };
}

// ─────────────────────────────────────────────────────────
// Main: push
// ─────────────────────────────────────────────────────────

/**
 * @param {Object} params
 * @param {Array}  params.transactions - records from voucherRecord.buildVoucherRecord
 * @param {Object} params.activeFY - { id, name, startDate, endDate }
 * @param {Object} params.currentUser
 * @param {Function} params.onProgress - callback(statusText)
 */
export async function executeFirestorePush({ transactions, activeFY, currentUser, onProgress }) {
    const progress = onProgress || (() => {});

    progress('Checking which vouchers are already saved...');
    const c = await classify(transactions, activeFY);

    if (c.valid.length === 0 && c.cancelledTxns.length === 0) {
        throw new Error(
            `No valid transactions found for ${activeFY.name} (${activeFY.startDate} to ${activeFY.endDate}). ` +
            (c.skippedCount > 0 ? `All ${c.skippedCount} were outside the FY range.` : '')
        );
    }

    const toWrite = [...c.newTxns, ...c.changedTxns.map(x => x.txn)];
    const toDelete = c.cancelledTxns.map(x => x.txn.id);

    // Accounts touched by any write/delete (new names + old names being reversed)
    const names = new Set();
    toWrite.forEach(t => accountNamesOf(t).forEach(n => names.add(n)));
    c.changedTxns.forEach(({ old }) => accountNamesOf(old).forEach(n => names.add(n)));
    c.cancelledTxns.forEach(({ old }) => accountNamesOf(old).forEach(n => names.add(n)));

    progress(`Matching ${names.size} accounts...`);
    const accountIds = names.size > 0 ? await fetchAccountIdsByName([...names]) : new Map();

    // Auto-create accounts that don't exist yet
    const createOps = [];
    let newAccountCount = 0;
    const newAccountNames = [];
    for (const name of names) {
        const key = lower(name);
        if (accountIds.has(key)) continue;
        const newId = crypto.randomUUID();
        newAccountCount++;
        newAccountNames.push(name);
        accountIds.set(key, [newId]);
        createOps.push({
            ref: doc(db, 'accounts', newId),
            data: { id: newId, name, group: '', openingBalance: 0, openingBalanceType: '', address: '', contact: '', isNewAutoCreated: true },
        });
        createOps.push({
            ref: doc(db, 'accounts', newId, 'fiscalYears', activeFY.id),
            data: {
                fyId: activeFY.id, fyName: activeFY.name,
                openingBalance: 0, openingBalanceType: '',
                totalDebit: 0, totalCredit: 0, closingBalance: 0, closingBalanceType: '',
                verifiedBy: null, verifiedAt: null,
            },
        });
    }
    if (createOps.length > 0) {
        progress(`Creating ${newAccountCount} new account(s)...`);
        for (const chunk of chunkArray(createOps, BATCH_LIMIT)) {
            const batch = writeBatch(db);
            chunk.forEach(op => batch.set(op.ref, op.data));
            await batch.commit();
        }
    }

    // Write new/changed vouchers, delete cancelled ones
    const writeOps = toWrite.map(t => {
        const record = toStoredRecord(t);
        const ids = new Set();
        accountNamesOf(t).forEach(n => (accountIds.get(lower(n)) || []).forEach(id => ids.add(id)));
        record.involvedAccountIds = [...ids];
        if (!record.involvedAccountsLower) {
            record.involvedAccountsLower = [...new Set(accountNamesOf(t).map(lower))];
        }
        return { type: 'set', ref: doc(db, 'transactions', t.id), data: record };
    });
    const deleteOps = toDelete.map(id => ({ type: 'delete', ref: doc(db, 'transactions', id) }));
    const txnOps = [...writeOps, ...deleteOps];
    const txnChunks = chunkArray(txnOps, BATCH_LIMIT);
    for (let i = 0; i < txnChunks.length; i++) {
        progress(`Saving vouchers: batch ${i + 1} of ${txnChunks.length}...`);
        const batch = writeBatch(db);
        txnChunks[i].forEach(op => (op.type === 'delete' ? batch.delete(op.ref) : batch.set(op.ref, op.data)));
        await batch.commit();
    }

    // Balances: apply deltas to each account's FY document
    progress('Updating account balances...');
    const fiscalYears = await fetchFiscalYears();
    const { deltas } = buildDeltas(c, activeFY, fiscalYears);
    const targets = [];
    for (const d of deltas.values()) {
        (accountIds.get(lower(d.name)) || []).forEach(accId => targets.push({ accId, d }));
    }
    const fySnaps = await inGroups(targets, 20, ({ accId, d }) => getDoc(doc(db, 'accounts', accId, 'fiscalYears', d.fy.id)));
    const fyOps = targets.map(({ accId, d }, i) => {
        const snap = fySnaps[i];
        const fyData = snap.exists() ? snap.data() : { openingBalance: 0, openingBalanceType: '' };
        const totalDebit = round2((parseFloat(fyData.totalDebit) || 0) + d.debit);
        const totalCredit = round2((parseFloat(fyData.totalCredit) || 0) + d.credit);
        const ob = parseFloat(fyData.openingBalance || 0);
        const closingSigned = round2((fyData.openingBalanceType === 'Cr' ? -ob : ob) + totalDebit - totalCredit);
        return {
            ref: doc(db, 'accounts', accId, 'fiscalYears', d.fy.id),
            data: {
                fyId: d.fy.id,
                fyName: d.fy.name,
                totalDebit,
                totalCredit,
                closingBalance: Math.abs(closingSigned),
                closingBalanceType: closingSigned < 0 ? 'Cr' : (closingSigned > 0 ? 'Dr' : ''),
                // Balance changed → needs re-verification
                verifiedBy: null,
                verifiedAt: null,
            },
        };
    });
    for (const chunk of chunkArray(fyOps, BATCH_LIMIT)) {
        const batch = writeBatch(db);
        chunk.forEach(op => batch.set(op.ref, op.data, { merge: true }));
        await batch.commit();
    }

    if (toWrite.length > 0 || toDelete.length > 0) {
        progress('Updating system metadata...');
        await updateSystemMetadata(toWrite.length > 0 ? toWrite : c.cancelledTxns.map(x => x.old), currentUser);
    }

    progress('Push complete!');

    return {
        totalPushed: c.valid.length,
        skippedCount: c.skippedCount,
        newTransactionCount: c.newTxns.length,
        updatedTransactionCount: c.changedTxns.length,
        unchangedCount: c.unchangedCount,
        deletedCount: toDelete.length,
        affectedAccountCount: new Set([...deltas.values()].map(d => lower(d.name))).size,
        newAccountCount,
        newAccountNames,
        syncedAccountCount: fyOps.length,
        fyName: activeFY.name,
    };
}

// ─────────────────────────────────────────────────────────
// System metadata
// ─────────────────────────────────────────────────────────

export async function updateSystemMetadata(transactions, currentUser) {
    try {
        const txnDates = transactions.map(t => t.date).filter(Boolean).sort();
        const latestDate = txnDates[txnDates.length - 1] || new Date().toISOString().split('T')[0];
        await setDoc(doc(db, 'system', 'metadata'), {
            lastUpdatedDate: latestDate,
            updatedAt: new Date().toISOString(),
            updatedBy: currentUser?.name || 'Tally Sync'
        }, { merge: true });
    } catch (e) {
        console.warn('Could not update system metadata:', e);
    }
}

// ─────────────────────────────────────────────────────────
// Preview (no writes)
// ─────────────────────────────────────────────────────────

/**
 * Summary for the confirmation screen. Reads only the vouchers and accounts involved.
 */
export async function analyzePushPreview(transactions, activeFY) {
    const c = await classify(transactions, activeFY);

    const voucherTypes = {};
    c.valid.forEach(t => {
        const type = t.type || 'Unknown';
        voucherTypes[type] = (voucherTypes[type] || 0) + 1;
    });

    const names = new Set();
    [...c.newTxns, ...c.changedTxns.map(x => x.txn)].forEach(t => accountNamesOf(t).forEach(n => names.add(n)));
    const accountIds = names.size > 0 ? await fetchAccountIdsByName([...names]) : new Map();
    const newAccountNames = [...names].filter(n => !accountIds.has(lower(n)));

    return {
        validCount: c.valid.length,
        skippedCount: c.skippedCount,
        newAccountNames,
        newTxnCount: c.newTxns.length,
        changedTxnCount: c.changedTxns.length,
        unchangedTxnCount: c.unchangedCount,
        // kept for older callers: everything already in Firestore
        existingTxnCount: c.changedTxns.length + c.unchangedCount,
        cancelledToDeleteCount: c.cancelledTxns.length,
        voucherTypes,
    };
}
