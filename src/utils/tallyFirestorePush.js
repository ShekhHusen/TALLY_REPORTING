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
    collection, writeBatch, doc, getDocs, query, where, getDoc, setDoc, documentId, arrayUnion
} from 'firebase/firestore';
import { fetchFiscalYears } from './fiscalYear';
import { voucherSignature } from './voucherRecord';
import { getCachedMasters } from './tallyService';
import { withAccountIds, guidsByName, idsByNameFromDocs, docsOf, withCurrentNames } from './accountRefs';
import { loadAccountNames } from './accountNames';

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
export async function fetchAccountIdsByName(names, { withPrevious = true } = {}) {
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
        // Full list: case differences, and names from before a Tally rename
        const docs = docsOf(await getDocs(collection(db, 'accounts')));
        const all = idsByNameFromDocs(withPrevious ? docs : docs.map(d => ({ id: d.id, data: { name: d.data.name } })));
        for (const n of missing) if (all.has(lower(n))) map.set(lower(n), all.get(lower(n)));
    }
    return map;
}

/**
 * lowercase name → [docIds] (primary first), Tally GUID first, then name.
 * An account found by GUID is found even when its ledger was renamed in Tally.
 * @param {string[]} names
 * @param {Map<string,string>|null} nameToGuid  lowercase ledger name → Tally GUID
 * @returns {Promise<{ map: Map<string,string[]>, links: Array<{id, guid}> }>}
 *   links: accounts found by name whose Tally GUID is not saved on them yet
 */
export async function resolveAccountIds(names, nameToGuid = null) {
    const unique = [...new Set(names.map(n => (n || '').trim()).filter(Boolean))];
    const guidOf = (n) => nameToGuid?.get(lower(n)) || '';
    const map = new Map();
    const links = [];

    const guids = [...new Set(unique.map(guidOf).filter(Boolean))];
    const byGuid = new Map();
    await inGroups(chunkArray(guids, IN_LIMIT), 8, async (chunk) => {
        const snap = await getDocs(query(collection(db, 'accounts'), where('tallyGuids', 'array-contains-any', chunk)));
        snap.forEach(d => (d.data().tallyGuids || []).forEach(g => {
            if (!chunk.includes(g)) return;
            if (!byGuid.has(g)) byGuid.set(g, []);
            if (!byGuid.get(g).includes(d.id)) byGuid.get(g).push(d.id);
        }));
    });

    const rest = [];
    for (const n of unique) {
        const ids = byGuid.get(guidOf(n));
        if (ids?.length) map.set(lower(n), ids);
        else rest.push(n);
    }
    if (rest.length > 0) {
        // A ledger Tally knows (has a GUID) matches current names only: a new ledger that
        // reuses a renamed ledger's old name must not land on the renamed account.
        const withGuid = rest.filter(n => guidOf(n));
        const byName = new Map([
            ...(withGuid.length ? await fetchAccountIdsByName(withGuid, { withPrevious: false }) : []),
            ...(withGuid.length < rest.length ? await fetchAccountIdsByName(rest.filter(n => !guidOf(n))) : []),
        ]);
        for (const n of rest) {
            const ids = byName.get(lower(n));
            if (!ids) continue;
            map.set(lower(n), ids);
            const g = guidOf(n);
            if (g) links.push({ id: ids[0], guid: g });
        }
    }
    return { map, links };
}

/** Tally GUIDs of the last ledger list fetched in this browser (Masters / Tally Sync). */
function cachedLedgerGuids() {
    try { return guidsByName(getCachedMasters().data || []); } catch { return new Map(); }
}

/** Group / address / contact of the last ledger list fetched in this browser, by lowercase name. */
function cachedLedgerInfo() {
    try { return new Map((getCachedMasters().data || []).map(l => [lower(l.name), l])); } catch { return new Map(); }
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
async function classify(transactions, activeFY, knownExisting = null) {
    const cancelled = transactions.filter(t => t.isCancelled);
    const active = transactions.filter(t => !t.isCancelled);
    const { valid, skippedCount } = filterTransactionsByFY(active, activeFY);

    // knownExisting: the caller already read these docs (mirror first run) — no re-read
    const existing = knownExisting
        ? new Map([...valid, ...cancelled].filter(t => knownExisting.has(t.id)).map(t => [t.id, knownExisting.get(t.id)]))
        : await fetchExistingTransactions([...valid, ...cancelled].map(t => t.id));

    // Saved vouchers keep the account names they were saved with; compare them under the
    // accounts' current names, so a ledger renamed in Tally does not mark them 'changed'
    const names = existing.size > 0 ? await loadAccountNames().catch(() => null) : null;
    const asNow = (t) => (names ? withCurrentNames(t, names.idToName, names.oldToCurrent) : t);

    const newTxns = [];
    const changedTxns = [];
    let unchangedCount = 0;
    valid.forEach(txn => {
        const old = existing.get(txn.id);
        if (!old) newTxns.push(txn);
        // (an older FY's company may still use the old name — then the saved copy matches as it is)
        else if (![old, asNow(old)].some(o => voucherSignature(o) === voucherSignature(txn))) changedTxns.push({ txn, old });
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

/**
 * @param {(entry) => string[]} targetsOf  account doc ids an entry's amount goes to.
 *   Grouping by these ids (not by name) keeps a new entry (found by name) and an old saved
 *   entry (found by its accountId) of the same account in ONE delta — two deltas for the
 *   same FY doc would overwrite each other.
 */
function buildDeltas({ newTxns, changedTxns, cancelledTxns }, activeFY, fiscalYears, targetsOf) {
    const deltas = new Map(); // `${fyId}§${docIds}` -> { fy, name, targets, debit, credit }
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
            if ((!key || key === '-') && !e.accountId) return;
            const targets = [...new Set(targetsOf(e))].sort();
            const k = `${fy.id}§${targets.length ? targets.join(',') : `name:${key}`}`;
            if (!deltas.has(k)) deltas.set(k, { fy, name: (e.name || '').trim(), targets, debit: 0, credit: 0 });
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
 * @param {Map} [params.existing] - id → stored data, when the caller has already read every
 *   doc that could match (ids missing from it are treated as new)
 * @param {boolean} [params.allowEmpty] - nothing to save is fine (mirror sync), not an error
 * @param {Map<string,string>} [params.ledgerGuids] - lowercase ledger name → Tally GUID, from a
 *   ledger list fetched with these vouchers. Default: the ledger list cached in this browser.
 */
export async function executeFirestorePush({ transactions, activeFY, currentUser, onProgress, existing, allowEmpty = false, ledgerGuids, ledgerInfo }) {
    const progress = onProgress || (() => {});

    progress('Checking which vouchers are already saved...');
    const c = await classify(transactions, activeFY, existing || null);

    if (c.valid.length === 0 && c.cancelledTxns.length === 0) {
        if (allowEmpty) {
            return {
                totalPushed: 0, skippedCount: c.skippedCount, newTransactionCount: 0, updatedTransactionCount: 0,
                unchangedCount: 0, deletedCount: 0, affectedAccountCount: 0, newAccountCount: 0, newAccountNames: [],
                syncedAccountCount: 0, fyName: activeFY.name, touchedAccounts: [],
            };
        }
        throw new Error(
            `No valid transactions found for ${activeFY.name} (${activeFY.startDate} to ${activeFY.endDate}). ` +
            (c.skippedCount > 0 ? `All ${c.skippedCount} were outside the FY range.` : '')
        );
    }

    const toWrite = [...c.newTxns, ...c.changedTxns.map(x => x.txn)];
    const toDelete = c.cancelledTxns.map(x => x.txn.id);

    // Accounts touched by any write/delete (new names + old names being reversed).
    // A saved entry that already has its accountId needs no name lookup — and its
    // name may be an old one, which must not create a new account.
    const names = new Set();
    toWrite.forEach(t => accountNamesOf(t).forEach(n => names.add(n)));
    const oldNames = (t) => { const { debit, credit } = entriesOf(t); return [...debit, ...credit].filter(e => !e.accountId).map(e => (e.name || '').trim()).filter(n => n && n !== '-'); };
    c.changedTxns.forEach(({ old }) => oldNames(old).forEach(n => names.add(n)));
    c.cancelledTxns.forEach(({ old }) => oldNames(old).forEach(n => names.add(n)));

    progress(`Matching ${names.size} accounts...`);
    const nameToGuid = ledgerGuids || cachedLedgerGuids();
    const infoByName = ledgerInfo || cachedLedgerInfo();
    const { map: accountIds, links } = names.size > 0
        ? await resolveAccountIds([...names], nameToGuid)
        : { map: new Map(), links: [] };

    // Auto-create accounts that don't exist yet; save the Tally GUID on accounts found by name
    const createOps = links.map(l => ({ ref: doc(db, 'accounts', l.id), data: { tallyGuids: arrayUnion(l.guid) }, merge: true }));
    let newAccountCount = 0;
    const newAccountNames = [];
    for (const name of names) {
        const key = lower(name);
        if (accountIds.has(key)) continue;
        const newId = crypto.randomUUID();
        newAccountCount++;
        newAccountNames.push(name);
        accountIds.set(key, [newId]);
        const guid = nameToGuid.get(key);
        const info = infoByName.get(key) || {};
        createOps.push({
            ref: doc(db, 'accounts', newId),
            data: {
                id: newId, name, group: info.group || '', openingBalance: 0, openingBalanceType: '',
                address: info.address || '', contact: info.contact || '', isNewAutoCreated: true,
                ...(guid ? { tallyGuids: [guid] } : {}),
            },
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
        if (newAccountCount > 0) progress(`Creating ${newAccountCount} new account(s)...`);
        for (const chunk of chunkArray(createOps, BATCH_LIMIT)) {
            const batch = writeBatch(db);
            chunk.forEach(op => (op.merge ? batch.set(op.ref, op.data, { merge: true }) : batch.set(op.ref, op.data)));
            await batch.commit();
        }
    }

    // Write new/changed vouchers, delete cancelled ones
    const writeOps = toWrite.map(t => {
        const record = toStoredRecord(t);
        // Each entry points at its account by id (names are only for display)
        if (record.allDebitEntries) record.allDebitEntries = withAccountIds(record.allDebitEntries, accountIds);
        if (record.allCreditEntries) record.allCreditEntries = withAccountIds(record.allCreditEntries, accountIds);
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
    const targetsOf = (e) => {
        const byName = accountIds.get(lower(e.name)) || [];
        if (!e.accountId) return byName;
        // Saved entry: its own account (plus that account's duplicate docs, when the name still matches)
        return byName.includes(e.accountId) ? byName : [e.accountId];
    };
    const { deltas } = buildDeltas(c, activeFY, fiscalYears, targetsOf);
    const targets = [];
    for (const d of deltas.values()) {
        d.targets.forEach(accId => targets.push({ accId, d }));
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
        affectedAccountCount: new Set([...deltas.values()].map(d => d.targets.join(',') || lower(d.name))).size,
        touchedAccounts: [...names].map(lower),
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
