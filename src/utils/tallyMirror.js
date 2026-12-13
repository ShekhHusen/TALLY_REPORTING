/**
 * tallyMirror.js — keep Firebase an exact copy of Tally for one fiscal year.
 *
 *   planMirror  : reads only — what is new / changed / gone in Tally since the last run
 *   applyMirror : writes only what changed, then takes every touched account's opening
 *                 and closing from Tally and marks it inSync (or not)
 *
 * Tally is the source of truth. Vouchers typed in this app (source 'manual') are never
 * touched. First run per FY ("bootstrap") reads the FY's Firestore vouchers once to
 * build the index and to recount every account's totals from scratch.
 */
import { db } from '../firebase';
import { doc, getDoc, setDoc, writeBatch, collection } from 'firebase/firestore';
import { fetchVoucherFingerprints, fetchVouchers, toTallyDate } from './tallyService';
import { executeFirestorePush, resolveAccountIds } from './tallyFirestorePush';
import { loadTallyBalances, loadAppBalances, BALANCE_TOLERANCE } from './tallyCompare';
import { invalidateCache, getDocsCached, CACHE_KEYS } from './firestoreCache';
import { fetchFiscalYears, getCurrentFYObject } from './fiscalYear';
import { detectRenames, applyLedgerRenames, renameInMemory } from './ledgerRenames';
import { guidsByName, docsOf, lowerName } from './accountRefs';
import {
    isManualTxn, diffMirror, buildIndexMonths, dateRangesFor,
    totalsByAccount, totalsFor, changedLedgers, balanceSnapshot, ledgerDetailChanges,
} from './mirrorDiff';
import { loadSyncIndex, saveIndexMonths, saveBalanceSnapshot, saveMirrorStatus, readFyTransactions } from './syncIndex';

const BATCH_LIMIT = 450;
const TARGETED_LIMIT = 150; // above this many changed ledgers, read all accounts at once
const IGNORED_LEDGERS = new Set(['profit & loss a/c', 'profit and loss a/c']);

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const lower = (s) => (s || '').toLowerCase().trim();
const toSigned = (amount, type) => {
    const a = Math.abs(parseFloat(amount) || 0);
    return type === 'Cr' ? -a : a;
};
const fromSigned = (n) => ({ amount: Math.abs(round2(n)), type: n < 0 ? 'Cr' : (n > 0 ? 'Dr' : '') });

// ─────────────────────────────────────────────────────────
// Plan (no writes)
// ─────────────────────────────────────────────────────────

/**
 * @returns {Promise<object>} plan — pass it to applyMirror
 *   plan.summary: { tallyCount, toFetch, newCount, changedCount, toRemove, unchanged, bootstrap, manualCount }
 * @param {boolean} [full] ignore the index and re-check every Firebase voucher of the FY
 *   (like the first run) — catches anything changed outside the sync, e.g. deleted in the app
 */
export async function planMirror({ companyName, tallyUrl, fy, full = false, onProgress = () => {} }) {
    onProgress('Reading voucher list from Tally (GUID + AlterID)...');
    const listed = await fetchVoucherFingerprints(companyName, fy.startDate, fy.endDate, tallyUrl, { onProgress });
    // Only the selected FY's dates, whatever period Tally answered with
    const tally = new Map([...listed].filter(([, t]) => !t.date || (t.date >= fy.startDate && t.date <= fy.endDate)));

    onProgress('Reading Firebase index...');
    const index = await loadSyncIndex(fy);

    let known = index.known;
    let bootstrap = null;
    // Also when an earlier first run stopped half-way (index written, status not): the
    // totals recount only happens in this mode
    if (full || index.months.size === 0 || !index.status?.bootstrapped) {
        onProgress("First run: reading this FY's vouchers from Firebase (one time)...");
        const txns = await readFyTransactions(fy);
        const tallyDocs = txns.filter(t => !isManualTxn(t));
        known = new Map(tallyDocs.map(t => [t.id, Number(t.alterId) || 0]));
        bootstrap = { txns, manualCount: txns.length - tallyDocs.length };
    }

    const diff = diffMirror(tally, known);
    return {
        fy, companyName, tallyUrl, tally, index, known, bootstrap, diff,
        plannedAt: Date.now(),
        summary: {
            tallyCount: tally.size,
            // Each year can be its own Tally company: set when this FY was last synced from another one
            previousCompany: index.status?.companyName && index.status.companyName !== companyName ? index.status.companyName : '',
            firebaseCount: bootstrap ? bootstrap.txns.length : null,
            toFetch: diff.fetch.length,
            newCount: diff.newCount,
            changedCount: diff.changedCount,
            toRemove: diff.remove.length,
            // copies without a Tally GUID (old Excel imports) that Tally doesn't have
            toRemoveNoGuid: diff.remove.filter(id => id.startsWith('nogid-')).length,
            unchanged: diff.unchanged,
            bootstrap: Boolean(bootstrap),
            manualCount: bootstrap ? bootstrap.manualCount : null,
        },
    };
}

// ─────────────────────────────────────────────────────────
// Apply
// ─────────────────────────────────────────────────────────

/** Full vouchers for the given GUIDs, read from Tally only for the dates they are on. */
async function fetchFullVouchers(plan, onProgress) {
    const need = new Set(plan.diff.fetch);
    const fetched = new Map();
    if (need.size === 0) return fetched;
    const ranges = dateRangesFor(plan.diff.fetch.map(g => plan.tally.get(g)?.date));
    for (let i = 0; i < ranges.length; i++) {
        const [from, to] = ranges[i];
        onProgress(`Changed vouchers from Tally: ${i + 1}/${ranges.length} (${from} → ${to})...`);
        const list = await fetchVouchers(plan.companyName, toTallyDate(from), toTallyDate(to), plan.tallyUrl, { onProgress });
        list.forEach(r => { if (need.has(r.id)) fetched.set(r.id, { ...r, source: 'tally' }); });
    }
    return fetched;
}

/**
 * @param {object} plan from planMirror (use it soon — Tally may change in between)
 * @returns {Promise<object>} report
 */
export async function applyMirror(plan, { currentUser, onProgress = () => {} } = {}) {
    const { fy, tally, diff, bootstrap } = plan;
    const inFY = (d) => d && d >= fy.startDate && d <= fy.endDate;

    // 0. Ledger list + balances from Tally, and ledgers renamed there since the last sync.
    //    Renames go first so vouchers saved below land on the renamed account, not a new one.
    onProgress('Reading ledger balances from Tally...');
    const tallyMap = await loadTallyBalances(plan.companyName, plan.tallyUrl, fy);
    const { renames: bySnapshot, guids: ledgerGuids } = detectRenames(tallyMap.values(), plan.index.ledgerGuids);
    // Also by the Tally GUID saved on the account — catches renames the last sync's list missed
    const accountDocs = docsOf(await getDocsCached(collection(db, 'accounts'), CACHE_KEYS.accounts));
    // Only the current FY's company decides names and details; an older one just fills blanks
    const currentFY = getCurrentFYObject(await fetchFiscalYears());
    const details = ledgerDetailChanges([...tallyMap.values()], accountDocs, {
        fillOnly: Boolean(currentFY && fy.startDate < currentFY.startDate),
    });
    const seen = new Set(bySnapshot.map(r => lowerName(r.from)));
    const renames = [...bySnapshot, ...details.renames.filter(r => !seen.has(lowerName(r.from)))];
    const renameResult = await applyLedgerRenames(renames, { onProgress });

    // Group / address / contact as in Tally (only what differs; a blank in Tally keeps the app's)
    const detailsUpdated = [];
    if (details.patches.length > 0) {
        onProgress(`Updating details of ${details.patches.length} accounts from Tally...`);
        for (let i = 0; i < details.patches.length; i += BATCH_LIMIT) {
            const batch = writeBatch(db);
            details.patches.slice(i, i + BATCH_LIMIT).forEach(p => {
                batch.set(doc(db, 'accounts', p.id), { ...p.patch, detailsFromTallyAt: new Date().toISOString() }, { merge: true });
                detailsUpdated.push({ name: p.name, fields: Object.keys(p.patch) });
            });
            await batch.commit();
        }
    }
    // Not merged → keep the old name on record, so every sync reports it until it is
    // resolved, and the rename then completes by itself
    renameResult.conflicts.forEach(c => { ledgerGuids[c.guid] = c.from; });
    if (bootstrap && renameResult.renamed.length > 0) {
        bootstrap.txns = renameInMemory(bootstrap.txns, renameResult.renamed);
    }

    // 1. Changed / new vouchers from Tally
    const fetched = await fetchFullVouchers(plan, onProgress);

    // 2. Save them, remove what Tally no longer has (balances of touched accounts follow)
    const removals = diff.remove.map(id => ({ id, isCancelled: true, cancelReason: 'deleted', date: tally.get(id)?.date || '' }));
    const existing = bootstrap ? new Map(bootstrap.txns.map(t => [t.id, t])) : undefined;
    let push = null;
    if (fetched.size > 0 || removals.length > 0) {
        push = await executeFirestorePush({
            transactions: [...fetched.values(), ...removals],
            activeFY: fy,
            currentUser,
            onProgress,
            existing,
            allowEmpty: true,
            ledgerGuids: guidsByName(tallyMap.values()),
            ledgerInfo: tallyMap,
        });
    }

    // 3. Index = what Tally has now, and which of it is saved in Firebase
    const fetchSet = new Set(diff.fetch);
    const saved = new Set();
    for (const [guid, t] of tally) {
        if (t.excluded) continue;
        if (fetched.has(guid)) {
            const r = fetched.get(guid);
            if (!r.isCancelled && inFY(r.date)) saved.add(guid);
        } else if (!fetchSet.has(guid) && (plan.known.get(guid) || 0) > 0) {
            saved.add(guid); // unchanged and saved before
        }
        // fetched but not returned = no ledger lines (e.g. stock journal) → not saved
    }
    onProgress('Saving index...');
    await saveIndexMonths(fy, buildIndexMonths(tally, saved), plan.index.months);

    // 4. First run: recount every account's totals from the final set of vouchers
    let bootstrapTotals = null;
    if (bootstrap) {
        const finalById = new Map(bootstrap.txns.map(t => [t.id, t]));
        removals.forEach(r => finalById.delete(r.id));
        for (const r of fetched.values()) {
            if (r.isCancelled || !inFY(r.date)) finalById.delete(r.id);
            else finalById.set(r.id, r);
        }
        bootstrapTotals = totalsByAccount([...finalById.values()], fy);
    }

    // 5. Opening / closing from Tally + inSync
    const balances = await applyTallyBalances({
        fy,
        tallyMap,
        ledgerGuids,
        savedGuids: plan.index.ledgerGuids,
        snapshot: plan.index.balances,
        touched: push?.touchedAccounts || [],
        bootstrapTotals,
        previousMismatched: plan.index.status?.mismatched || [],
        onProgress,
    });

    // 6. Status
    const report = {
        at: new Date().toISOString(),
        bootstrap: Boolean(bootstrap),
        tallyCount: tally.size,
        newCount: push?.newTransactionCount || 0,
        updatedCount: push?.updatedTransactionCount || 0,
        unchangedCount: diff.unchanged + (push?.unchangedCount || 0),
        removedCount: push?.deletedCount || 0,
        newAccountNames: [...(push?.newAccountNames || []), ...balances.createdAccounts],
        balancesWritten: balances.written,
        mismatched: balances.mismatched,
        renamed: renameResult.renamed,
        renameConflicts: renameResult.conflicts,
        detailsUpdated,
    };
    await saveMirrorStatus(fy, {
        lastRunAt: report.at,
        lastRunBy: currentUser?.name || 'Tally Sync',
        bootstrapped: true,
        companyName: plan.companyName,
        mismatched: balances.mismatched.slice(0, 300),
        lastResult: {
            newCount: report.newCount, updatedCount: report.updatedCount,
            removedCount: report.removedCount, unchangedCount: report.unchangedCount,
            mismatchedCount: balances.mismatched.length,
            renamed: renameResult.renamed.map(r => ({ from: r.from, to: r.to })),
            detailsUpdated: detailsUpdated.slice(0, 50),
        },
        // Renamed in Tally, but the new name is already another account here — needs a person
        renameConflicts: renameResult.conflicts,
    });
    await setDoc(doc(db, 'system', 'metadata'), {
        tallyMirrorAt: report.at,
        tallyMirrorFyId: fy.id,
    }, { merge: true }).catch(() => {});

    invalidateCache(`fyBalances:${fy.id}`);
    if (report.newAccountNames.length > 0 || report.renamed.length > 0 || detailsUpdated.length > 0) invalidateCache('accounts');
    onProgress('Mirror complete!');
    return report;
}

// ─────────────────────────────────────────────────────────
// Balances from Tally
// ─────────────────────────────────────────────────────────

/**
 * Write Tally's FY opening + closing to the accounts whose Tally balance changed since
 * the last run (or whose vouchers this run touched), and mark them inSync when
 * opening + debits − credits of the saved vouchers equals Tally's closing.
 */
const sameGuids = (a, b) => {
    const ka = Object.keys(a || {});
    return ka.length === Object.keys(b || {}).length && ka.every(k => a[k] === b[k]);
};

async function applyTallyBalances({ fy, tallyMap, ledgerGuids, savedGuids, snapshot, touched, bootstrapTotals, previousMismatched, onProgress }) {
    const keys = bootstrapTotals ? new Set(tallyMap.keys()) : changedLedgers(tallyMap, snapshot);
    touched.forEach(k => { if (tallyMap.has(k)) keys.add(k); });
    IGNORED_LEDGERS.forEach(k => keys.delete(k));

    const mismatchedSet = new Set(previousMismatched.map(lower));
    const result = { written: 0, createdAccounts: [], mismatched: [] };
    if (keys.size === 0) {
        // Balances unchanged, but keep the GUID list current (first run, new or renamed ledgers)
        if (!sameGuids(savedGuids, ledgerGuids)) await saveBalanceSnapshot(fy, balanceSnapshot(tallyMap), ledgerGuids);
        result.mismatched = [...mismatchedSet];
        return result;
    }

    // Tally ledger key → { ids: [docIds], names: [lowercase names], fyDocs: Map<id, data> }
    // Matched by Tally GUID first, then by name.
    onProgress(`Checking balances of ${keys.size} accounts...`);
    const accounts = new Map();
    if (bootstrapTotals || keys.size > TARGETED_LIMIT) {
        const { accounts: list, fyByAccountId } = await loadAppBalances(fy, { force: true });
        const byGuid = new Map();
        const byName = new Map();
        for (const a of list) {
            (a.tallyGuids || []).forEach(g => byGuid.set(g, a));
            byName.set(lower(a.name), a);
        }
        for (const k of keys) {
            const g = tallyMap.get(k)?.guid;
            const a = (g && byGuid.get(g)) || byName.get(k);
            if (!a) continue;
            const ids = [...new Set([a.id, ...(a.allDocIds || [])])];
            accounts.set(k, {
                ids,
                names: [k, ...(a.previousNames || []).map(lower)],
                fyDocs: new Map(ids.filter(id => fyByAccountId.has(id)).map(id => [id, fyByAccountId.get(id)])),
            });
        }
    } else {
        const { map: idMap } = await resolveAccountIds([...keys].map(k => tallyMap.get(k).name), guidsByName(tallyMap.values()));
        const pairs = [];
        for (const [k, ids] of idMap) if (keys.has(k)) ids.forEach(id => pairs.push([k, id]));
        const snaps = await Promise.all(pairs.map(([, id]) => getDoc(doc(db, 'accounts', id, 'fiscalYears', fy.id))));
        pairs.forEach(([k, id], i) => {
            if (!accounts.has(k)) accounts.set(k, { ids: [], fyDocs: new Map() });
            const a = accounts.get(k);
            a.ids.push(id);
            if (snaps[i].exists()) a.fyDocs.set(id, snaps[i].data());
        });
    }

    const now = new Date().toISOString();
    const ops = [];
    for (const k of keys) {
        const t = tallyMap.get(k);
        let acc = accounts.get(k);
        if (!acc) {
            if (round2(t.opening) === 0 && round2(t.closing) === 0) { mismatchedSet.delete(k); continue; }
            // Ledger exists only in Tally — create it so its statement can be opened
            const id = crypto.randomUUID();
            ops.push({ ref: doc(db, 'accounts', id), data: {
                id, name: t.name, group: t.group || '', openingBalance: 0, openingBalanceType: '',
                address: t.address || '', contact: t.contact || '', createdFromTally: true,
                ...(t.guid ? { tallyGuids: [t.guid] } : {}),
            } });
            result.createdAccounts.push(t.name);
            acc = { ids: [id], fyDocs: new Map() };
        }

        const primaryId = acc.ids.find(id => acc.fyDocs.has(id)) || acc.ids[0];
        const cur = acc.fyDocs.get(primaryId) || {};
        const totals = bootstrapTotals
            ? totalsFor(bootstrapTotals, acc.ids, acc.names || [k])
            : { debit: round2(parseFloat(cur.totalDebit) || 0), credit: round2(parseFloat(cur.totalCredit) || 0) };
        const closingApp = round2(t.opening + totals.debit - totals.credit);
        const inSync = Math.abs(closingApp - t.closing) <= BALANCE_TOLERANCE;
        if (inSync) mismatchedSet.delete(k); else mismatchedSet.add(k);

        const o = fromSigned(t.opening);
        const c = fromSigned(closingApp);
        const material = {
            openingBalance: o.amount, openingBalanceType: o.type,
            totalDebit: totals.debit, totalCredit: totals.credit,
            closingBalance: c.amount, closingBalanceType: c.type,
            tallyClosing: round2(t.closing), inSync,
        };
        const same = Object.keys(material).every(f => {
            const a = cur[f];
            const b = material[f];
            return typeof b === 'number' ? round2(a) === b : (a ?? '') === b;
        });
        if (same && acc.fyDocs.has(primaryId)) continue;

        const balanceMoved = round2(toSigned(cur.closingBalance, cur.closingBalanceType)) !== closingApp;
        const data = {
            fyId: fy.id, fyName: fy.name, ...material, tallyCheckedAt: now,
            ...(balanceMoved ? { verifiedBy: null, verifiedAt: null } : {}),
        };
        // Same rule as the push pipeline: every doc of the account that has an FY record
        // (duplicates included); the primary gets one if none exists
        const targets = acc.fyDocs.size > 0 ? [...acc.fyDocs.keys()] : [primaryId];
        targets.forEach(id => ops.push({ ref: doc(db, 'accounts', id, 'fiscalYears', fy.id), data, merge: true }));
    }

    for (let i = 0; i < ops.length; i += BATCH_LIMIT) {
        onProgress(`Balance save: ${Math.min(i + BATCH_LIMIT, ops.length)}/${ops.length}...`);
        const batch = writeBatch(db);
        ops.slice(i, i + BATCH_LIMIT).forEach(op => (op.merge ? batch.set(op.ref, op.data, { merge: true }) : batch.set(op.ref, op.data)));
        await batch.commit();
    }
    result.written = ops.length;

    await saveBalanceSnapshot(fy, balanceSnapshot(tallyMap), ledgerGuids);
    result.mismatched = [...mismatchedSet].filter(k => tallyMap.has(k)).map(k => tallyMap.get(k).name);
    return result;
}
