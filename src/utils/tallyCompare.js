/**
 * tallyCompare.js — compare this app's books with live Tally data.
 *
 *  1. Account level  : every ledger's FY opening / closing, Tally vs App.
 *  2. Voucher level  : one account's vouchers in the FY, Tally vs App
 *                      (match / changed / missing in App / extra in App).
 *  3. Fixes          : push missing+changed, remove extra, take Tally's opening,
 *                      recalculate an account's FY totals from its own vouchers.
 *
 * Firestore reads are kept low: account balances come from the same cached queries
 * as the Accounts / Dashboard tabs; drill-down reads only that account's vouchers.
 * Amounts here are "signed": Debit positive, Credit negative.
 */

import { db } from '../firebase';
import {
    collection, collectionGroup, doc, getDoc, getDocs, query, where, writeBatch
} from 'firebase/firestore';
import { getDocsCached, CACHE_KEYS } from './firestoreCache';
import { fetchLedgerBalancesAsOn, fetchLedgerVouchers, fetchVouchers, toTallyDate } from './tallyService';
import { executeFirestorePush } from './tallyFirestorePush';
import { voucherSignature } from './voucherRecord';
import { accountMatcher, amountsForAccount, entryBelongs } from './accountRefs';
import { showCurrentNames } from './accountNames';

export const BALANCE_TOLERANCE = 0.5; // ₹ — ignore paise rounding

const lower = (s) => (s || '').toLowerCase().trim();
const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const toSigned = (amount, type) => {
    const a = Math.abs(parseFloat(amount) || 0);
    return type === 'Cr' ? -a : a;
};
const fromSigned = (n) => ({
    amount: Math.abs(round2(n)),
    type: n < 0 ? 'Cr' : (n > 0 ? 'Dr' : ''),
});
const differs = (a, b) => Math.abs(round2(a) - round2(b)) > BALANCE_TOLERANCE;

/** Tally works out the P&L ledger's balance itself (profit for the period), so it can't be compared like other ledgers. */
const IGNORED_LEDGERS = new Set(['profit & loss a/c', 'profit and loss a/c']);

function addDays(isoDate, days) {
    const d = new Date(`${isoDate}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() + days);
    return d.toISOString().slice(0, 10);
}

// ─────────────────────────────────────────────────────────
// App accounts
// ─────────────────────────────────────────────────────────

/**
 * Merge account documents that share a name (case-insensitive) into one logical
 * account with `allDocIds`. Same rules the Accounts tab has always used.
 * @param {import('firebase/firestore').QuerySnapshot} snap
 */
export function mergeAccountDocs(snap) {
    const accMap = new Map();
    snap.forEach(d => {
        const data = d.data();
        const name = (data.name || '').trim();
        if (!name) return;
        const key = name.toLowerCase();

        if (!accMap.has(key)) {
            accMap.set(key, { id: d.id, ...data, name, allDocIds: [d.id] });
            return;
        }
        const existing = accMap.get(key);
        const allDocIds = [...new Set([...(existing.allDocIds || [existing.id]), d.id])];
        const preferCurrent = existing.isNewAutoCreated && !data.isNewAutoCreated;
        accMap.set(key, {
            ...(preferCurrent ? data : existing),
            id: preferCurrent ? d.id : existing.id,
            name: existing.name || name,
            group: data.group || existing.group || '',
            openingBalance: (data.openingBalance !== undefined && data.openingBalance !== 0) ? data.openingBalance : (existing.openingBalance || 0),
            openingBalanceType: data.openingBalanceType || existing.openingBalanceType || '',
            address: data.address || existing.address || '',
            contact: data.contact || existing.contact || '',
            verifiedBy: data.verifiedBy || existing.verifiedBy || null,
            verifiedAt: data.verifiedAt || existing.verifiedAt || null,
            isNewAutoCreated: existing.isNewAutoCreated && data.isNewAutoCreated,
            allDocIds,
            previousNames: [...new Set([...(existing.previousNames || []), ...(data.previousNames || [])])],
            tallyGuids: [...new Set([...(existing.tallyGuids || []), ...(data.tallyGuids || [])])],
        });
    });
    return Array.from(accMap.values()).sort((a, b) => a.name.localeCompare(b.name));
}

/** App balance of one account from its FY document (signed). */
export function appBalanceFromFyDoc(fyData) {
    if (!fyData) return { opening: 0, debit: 0, credit: 0, closing: 0, hasFyDoc: false };
    const opening = toSigned(fyData.openingBalance, fyData.openingBalanceType);
    const debit = round2(parseFloat(fyData.totalDebit) || 0);
    const credit = round2(parseFloat(fyData.totalCredit) || 0);
    const closing = fyData.closingBalance !== undefined && fyData.closingBalance !== null
        ? toSigned(fyData.closingBalance, fyData.closingBalanceType)
        : round2(opening + debit - credit);
    return { opening: round2(opening), debit, credit, closing: round2(closing), hasFyDoc: true };
}

/** Pick the FY doc of a merged account: primary doc first, then its duplicates. */
function pickFyDoc(account, fyByAccountId) {
    const ids = [account.id, ...(account.allDocIds || [])];
    for (const id of ids) {
        if (fyByAccountId.has(id)) return fyByAccountId.get(id);
    }
    return null;
}

/**
 * Accounts + their FY balances. Uses the shared cache (usually 0 Firestore reads).
 * @returns {Promise<{ accounts: Array, fyByAccountId: Map<string, object> }>}
 */
export async function loadAppBalances(fy, { force = false } = {}) {
    const accSnap = await getDocsCached(collection(db, 'accounts'), CACHE_KEYS.accounts, { force });
    const fyByAccountId = new Map();
    try {
        const fySnap = await getDocsCached(
            query(collectionGroup(db, 'fiscalYears'), where('fyId', '==', fy.id)),
            CACHE_KEYS.fyBalances(fy.id),
            { force }
        );
        fySnap.forEach(d => {
            const parentId = d.ref.parent?.parent?.id;
            if (parentId) fyByAccountId.set(parentId, d.data());
        });
    } catch (e) {
        // Firestore project without the collection-group index on fiscalYears.fyId:
        // read each account's FY doc instead (same data, one read per account)
        if (e?.code !== 'failed-precondition') throw e;
        console.warn('fiscalYears collection-group index missing — reading FY docs one by one.', e.message);
        const ids = [];
        accSnap.forEach(d => ids.push(d.id));
        for (let i = 0; i < ids.length; i += 50) {
            const chunk = ids.slice(i, i + 50);
            const snaps = await Promise.all(chunk.map(id => getDoc(doc(db, 'accounts', id, 'fiscalYears', fy.id))));
            snaps.forEach((snap, j) => { if (snap.exists()) fyByAccountId.set(chunk[j], snap.data()); });
        }
    }
    return { accounts: mergeAccountDocs(accSnap), fyByAccountId };
}

/** Fresh FY balance for one account (a few reads — used after a fix). */
export async function loadAccountFyBalance(account, fy) {
    const ids = [...new Set([account.id, ...(account.allDocIds || [])])];
    for (const id of ids) {
        const snap = await getDoc(doc(db, 'accounts', id, 'fiscalYears', fy.id));
        if (snap.exists()) return appBalanceFromFyDoc(snap.data());
    }
    return appBalanceFromFyDoc(null);
}

// ─────────────────────────────────────────────────────────
// Tally balances
// ─────────────────────────────────────────────────────────

/**
 * Every Tally ledger's FY opening (= closing on the day before the FY starts) and
 * closing (as on the FY end).
 * @returns {Promise<Map<string, { name, group, opening, closing }>>} keyed by lowercase name
 */
export async function loadTallyBalances(companyName, tallyUrl, fy) {
    // Proxy runs Tally requests one at a time anyway — do them in order.
    const atStart = await fetchLedgerBalancesAsOn(companyName, addDays(fy.startDate, -1), tallyUrl);
    // From the FY start, so income/expense ledgers give the whole FY (not just the last day)
    const atEnd = await fetchLedgerBalancesAsOn(companyName, fy.endDate, tallyUrl, { fromIso: fy.startDate });

    const openingByKey = new Map();
    let anyStartBalance = false;
    atStart.forEach(l => {
        const v = toSigned(l.closingBalance, l.closingBalanceType);
        if (v !== 0) anyStartBalance = true;
        openingByKey.set(lower(l.name), v);
    });
    // If the FY starts on the books' first day, Tally may report nothing for the day
    // before — fall back to the ledger master's opening balance.
    const useMasterOpening = !anyStartBalance;

    const map = new Map();
    atEnd.forEach(l => {
        const key = lower(l.name);
        if (!key || IGNORED_LEDGERS.has(key)) return;
        const opening = useMasterOpening
            ? toSigned(l.openingBalance, l.openingBalanceType)
            : (openingByKey.get(key) || 0);
        map.set(key, {
            name: l.name,
            guid: l.guid || '',
            group: l.group || '',
            address: l.address || '',
            contact: l.contact || '',
            opening: round2(opening),
            closing: round2(toSigned(l.closingBalance, l.closingBalanceType)),
        });
    });
    return map;
}

// ─────────────────────────────────────────────────────────
// Account-level comparison
// ─────────────────────────────────────────────────────────

/**
 * @param {Map} tallyMap from loadTallyBalances
 * @param {Array} accounts merged app accounts
 * @param {Map} fyByAccountId
 * @returns {{ rows: Array, summary: object }}
 */
export function compareBalances(tallyMap, accounts, fyByAccountId) {
    const compared = accounts.filter(a => !IGNORED_LEDGERS.has(lower(a.name)));
    const appByKey = new Map(compared.map(a => [lower(a.name), a]));
    const appByGuid = new Map();
    compared.forEach(a => (a.tallyGuids || []).forEach(g => appByGuid.set(g, a)));

    // Tally ledger ↔ app account: by Tally GUID first (survives renames), then by name
    const pairs = [];
    const used = new Set();
    for (const [key, t] of tallyMap) {
        let account = (t.guid && appByGuid.get(t.guid)) || appByKey.get(key) || null;
        if (account && used.has(account)) account = null;
        if (account) used.add(account);
        pairs.push([key, t, account]);
    }
    compared.forEach(a => { if (!used.has(a)) pairs.push([lower(a.name), null, a]); });
    const rows = [];

    for (const [key, t, account] of pairs) {
        const app = account ? appBalanceFromFyDoc(pickFyDoc(account, fyByAccountId)) : null;

        let status;
        if (!account) status = 'onlyTally';
        else if (!t) status = 'onlyApp';
        else if (differs(t.closing, app.closing) || differs(t.opening, app.opening)) status = 'mismatch';
        else status = 'match';

        const zero = status === 'onlyTally'
            ? t.opening === 0 && t.closing === 0
            : status === 'onlyApp'
                ? app.opening === 0 && app.closing === 0
                : false;

        rows.push({
            key,
            name: t?.name || account?.name || key,
            group: t?.group || account?.group || '',
            account,
            tally: t ? { opening: t.opening, closing: t.closing } : null,
            app,
            openingDiff: round2((t?.opening || 0) - (app?.opening || 0)),
            closingDiff: round2((t?.closing || 0) - (app?.closing || 0)),
            status,
            zero,
        });
    }

    rows.sort((a, b) => Math.abs(b.closingDiff) - Math.abs(a.closingDiff) || a.name.localeCompare(b.name));
    return { rows, summary: summarize(rows, tallyMap.size, compared.length) };
}

export function summarize(rows, tallyCount, appCount) {
    const s = {
        tallyCount, appCount,
        match: 0, mismatch: 0,
        onlyTally: 0, onlyTallyZero: 0,
        onlyApp: 0, onlyAppZero: 0,
        totalAbsDiff: 0,
    };
    rows.forEach(r => {
        if (r.status === 'onlyTally') { if (r.zero) s.onlyTallyZero++; else s.onlyTally++; }
        else if (r.status === 'onlyApp') { if (r.zero) s.onlyAppZero++; else s.onlyApp++; }
        else s[r.status]++;
        if (r.status !== 'match') s.totalAbsDiff += Math.abs(r.closingDiff);
    });
    s.totalAbsDiff = round2(s.totalAbsDiff);
    return s;
}

/** Re-evaluate one row after its app balance changed (e.g. after a fix). */
export function refreshRow(row, app) {
    const t = row.tally;
    let status = row.status;
    if (t && row.account) status = (differs(t.closing, app.closing) || differs(t.opening, app.opening)) ? 'mismatch' : 'match';
    return {
        ...row,
        app,
        openingDiff: round2((t?.opening || 0) - (app?.opening || 0)),
        closingDiff: round2((t?.closing || 0) - (app?.closing || 0)),
        status,
    };
}

// ─────────────────────────────────────────────────────────
// Voucher-level comparison (one account)
// ─────────────────────────────────────────────────────────

/** Ledger entries of a voucher (supports old 2-entry records). */
function entriesOf(t) {
    const debit = (t.allDebitEntries && t.allDebitEntries.length > 0)
        ? t.allDebitEntries
        : (t.debitAccount && t.debitAccount !== '-' ? [{ name: t.debitAccount, amount: t.debitAmount }] : []);
    const credit = (t.allCreditEntries && t.allCreditEntries.length > 0)
        ? t.allCreditEntries
        : (t.creditAccount && t.creditAccount !== '-' ? [{ name: t.creditAccount, amount: t.creditAmount }] : []);
    return { debit, credit };
}

/** Debit/credit of one ledger inside a voucher. */
export function ledgerAmounts(t, ledgerName) {
    const key = lower(ledgerName);
    const { debit, credit } = entriesOf(t);
    const dr = debit.filter(e => lower(e.name) === key).reduce((s, e) => s + (parseFloat(e.amount) || 0), 0);
    const cr = credit.filter(e => lower(e.name) === key).reduce((s, e) => s + (parseFloat(e.amount) || 0), 0);
    return { debit: round2(dr), credit: round2(cr), net: round2(dr - cr) };
}

function involves(t, ledgerName) {
    const key = lower(ledgerName);
    const { debit, credit } = entriesOf(t);
    return [...debit, ...credit].some(e => lower(e.name) === key);
}

const inFY = (t, fy) => t.date && t.date >= fy.startDate && t.date <= fy.endDate;

/**
 * Tally vouchers of one ledger in the FY. Tries Tally's "Ledger Vouchers" collection
 * first; if its total doesn't explain the ledger's movement, fetches the whole FY
 * (slower but always complete) and filters it here.
 * @returns {Promise<{ vouchers: Array, source: 'ledger'|'fy' }>}
 */
export async function fetchTallyAccountVouchers(companyName, tallyUrl, ledgerName, fy, expectedMovement, onProgress = () => {}) {
    const keep = (list) => list.filter(t => inFY(t, fy) && involves(t, ledgerName));
    const movementOf = (list) => round2(list.filter(t => !t.isCancelled).reduce((s, t) => s + ledgerAmounts(t, ledgerName).net, 0));

    try {
        onProgress('Fetching this ledger\'s vouchers from Tally...');
        const list = keep(await fetchLedgerVouchers(companyName, ledgerName, fy.startDate, fy.endDate, tallyUrl, { onProgress }));
        if (!differs(movementOf(list), expectedMovement)) return { vouchers: list, source: 'ledger' };
    } catch (e) {
        console.warn('Ledger Vouchers export failed, using full FY export:', e);
    }

    onProgress('Fetching all FY vouchers from Tally (slower, more complete)...');
    const all = await fetchVouchers(companyName, toTallyDate(fy.startDate), toTallyDate(fy.endDate), tallyUrl, { onProgress });
    return { vouchers: keep(all), source: 'fy' };
}

/** App vouchers of one account in the FY (one read per voucher of this account). */
export async function loadAppAccountVouchers(account, fy) {
    const ids = (account.allDocIds && account.allDocIds.length > 0 ? account.allDocIds : [account.id]).filter(Boolean).slice(0, 10);
    const byId = new Map();
    if (ids.length > 0) {
        const snap = await getDocs(query(collection(db, 'transactions'), where('involvedAccountIds', 'array-contains-any', ids)));
        snap.forEach(d => byId.set(d.id, { id: d.id, ...d.data() }));
    }
    if (byId.size === 0) {
        // Older records may lack involvedAccountIds
        // (current name + names from before a Tally rename)
        const names = [...new Set([account.name, ...(account.previousNames || [])].map(lower).filter(Boolean))].slice(0, 30);
        const snap = await getDocs(query(collection(db, 'transactions'), where('involvedAccountsLower', 'array-contains-any', names)));
        snap.forEach(d => byId.set(d.id, { id: d.id, ...d.data() }));
    }
    const m = accountMatcher(account);
    const mine = [...byId.values()].filter(t => {
        if (!inFY(t, fy)) return false;
        const { debit, credit } = entriesOf(t);
        return [...debit, ...credit].some(e => entryBelongs(e, m)) || involves(t, account.name);
    });
    // Current names, so a ledger renamed in Tally does not make every voucher 'changed'
    return showCurrentNames(mine);
}

/**
 * @returns {{ rows: Array, counts: object, tallyTotals: {debit, credit}, appTotals: {debit, credit} }}
 * row.status: 'match' | 'matchOtherId' | 'changed' | 'missing' | 'extra'
 */
export function compareAccountVouchers(tallyTxns, appTxns, ledgerName, account = null) {
    // App side: by account id first (a saved entry may carry an older name), Tally side: by name
    const m = account ? accountMatcher({ ...account, name: account.name || ledgerName }) : null;
    const appAmounts = (t) => {
        if (!m) return ledgerAmounts(t, ledgerName);
        const x = amountsForAccount(t, m);
        return { debit: round2(x.debit), credit: round2(x.credit), net: round2(x.debit - x.credit) };
    };
    const tallyActive = tallyTxns.filter(t => !t.isCancelled);
    const tallyCancelledIds = new Set(tallyTxns.filter(t => t.isCancelled).map(t => t.id));
    const appById = new Map(appTxns.map(t => [t.id, t]));
    const usedApp = new Set();
    const rows = [];

    const makeRow = (status, tallyTxn, appTxn) => {
        const base = tallyTxn || appTxn;
        const tA = tallyTxn ? ledgerAmounts(tallyTxn, ledgerName) : null;
        const aA = appTxn ? appAmounts(appTxn) : null;
        return {
            id: base.id,
            date: base.date || '',
            type: base.type || '',
            voucherNo: base.voucherNo || base.voucherNumber || '',
            narration: base.narration || '',
            tallyNet: tA ? tA.net : null,
            appNet: aA ? aA.net : null,
            status,
            // 'changed' but this account's amount is the same → only other details differ
            amountDiffers: Boolean(tA && aA && differs(tA.net, aA.net)),
            cancelledInTally: !tallyTxn && tallyCancelledIds.has(base.id),
            tallyTxn,
            appTxn,
        };
    };

    // 1) Same id (GUID)
    const pending = [];
    tallyActive.forEach(t => {
        const a = appById.get(t.id);
        if (!a) { pending.push(t); return; }
        usedApp.add(a.id);
        rows.push(makeRow(voucherSignature(a) === voucherSignature(t) ? 'match' : 'changed', t, a));
    });

    // 2) Older records saved under another id: same date + type + number + amount
    const fallbackKey = (t, amounts) => `${t.date}|${lower(t.type)}|${String(t.voucherNo || t.voucherNumber || '').trim()}|${amounts(t).net}`;
    const tallyAmounts = (t) => ledgerAmounts(t, ledgerName);
    const appByKey = new Map();
    appTxns.forEach(a => {
        if (usedApp.has(a.id)) return;
        const k = fallbackKey(a, appAmounts);
        if (!appByKey.has(k)) appByKey.set(k, []);
        appByKey.get(k).push(a);
    });
    pending.forEach(t => {
        const list = appByKey.get(fallbackKey(t, tallyAmounts));
        const a = list && list.find(x => !usedApp.has(x.id));
        if (a) {
            usedApp.add(a.id);
            rows.push(makeRow('matchOtherId', t, a));
        } else {
            rows.push(makeRow('missing', t, null));
        }
    });

    // 3) In the app but not (or cancelled) in Tally
    appTxns.forEach(a => { if (!usedApp.has(a.id)) rows.push(makeRow('extra', null, a)); });

    rows.sort((a, b) => (a.date || '').localeCompare(b.date || '') || String(a.voucherNo).localeCompare(String(b.voucherNo), undefined, { numeric: true }));

    const counts = { match: 0, matchOtherId: 0, changed: 0, missing: 0, extra: 0 };
    rows.forEach(r => { counts[r.status]++; });

    const totals = (list, amounts) => list.reduce((acc, t) => {
        const x = amounts(t);
        acc.debit = round2(acc.debit + x.debit);
        acc.credit = round2(acc.credit + x.credit);
        return acc;
    }, { debit: 0, credit: 0 });

    return { rows, counts, tallyTotals: totals(tallyActive, tallyAmounts), appTotals: totals(appTxns, appAmounts) };
}

// ─────────────────────────────────────────────────────────
// Fixes
// ─────────────────────────────────────────────────────────

/** Save Tally's version of missing / changed vouchers (balances of every touched account update too). */
export function pushTallyVouchers(tallyTxns, fy, currentUser, onProgress) {
    return executeFirestorePush({ transactions: tallyTxns, activeFY: fy, currentUser, onProgress });
}

/** Delete vouchers that are not in Tally any more (balances of every touched account are reversed). */
export function removeAppVouchers(appTxns, fy, currentUser, onProgress) {
    return executeFirestorePush({
        transactions: appTxns.map(t => ({ ...t, isCancelled: true, cancelReason: 'deleted' })),
        activeFY: fy,
        currentUser,
        onProgress,
    });
}

/**
 * Write new FY values to every document of the account (duplicates included, the
 * same way the push pipeline updates balances).
 * @param {(fyData: object) => object} buildUpdate returns the fields to merge
 */
async function updateAccountFyDocs(account, fy, buildUpdate) {
    const ids = [...new Set([account.id, ...(account.allDocIds || [])])].filter(Boolean);
    const snaps = await Promise.all(ids.map(id => getDoc(doc(db, 'accounts', id, 'fiscalYears', fy.id))));
    const batch = writeBatch(db);
    let wrote = 0;
    snaps.forEach((snap, i) => {
        // Only the primary doc gets a new FY record; duplicates are updated if they have one
        if (!snap.exists() && i > 0) return;
        const current = snap.exists() ? snap.data() : {};
        batch.set(doc(db, 'accounts', ids[i], 'fiscalYears', fy.id), {
            fyId: fy.id,
            fyName: fy.name,
            ...buildUpdate(current),
            verifiedBy: null,
            verifiedAt: null,
        }, { merge: true });
        wrote++;
    });
    if (wrote > 0) await batch.commit();
}

const closingFields = (openingSigned, debit, credit) => {
    const c = fromSigned(round2(openingSigned + debit - credit));
    return { closingBalance: c.amount, closingBalanceType: c.type };
};

/** Take Tally's FY opening balance; keep totals, recompute closing. */
export function setOpeningFromTally(account, fy, openingSigned) {
    const o = fromSigned(openingSigned);
    return updateAccountFyDocs(account, fy, (cur) => {
        const debit = parseFloat(cur.totalDebit) || 0;
        const credit = parseFloat(cur.totalCredit) || 0;
        return {
            openingBalance: o.amount,
            openingBalanceType: o.type,
            ...closingFields(openingSigned, debit, credit),
        };
    });
}

/** Set FY totals from the app's own vouchers of this account (fixes double-counted totals). */
export function recalcAccountFromVouchers(account, fy, appTxns) {
    const totals = appTxns
        .filter(t => inFY(t, fy))
        .reduce((acc, t) => {
            const x = ledgerAmounts(t, account.name);
            acc.debit += x.debit;
            acc.credit += x.credit;
            return acc;
        }, { debit: 0, credit: 0 });
    const debit = round2(totals.debit);
    const credit = round2(totals.credit);
    return updateAccountFyDocs(account, fy, (cur) => {
        const opening = toSigned(cur.openingBalance, cur.openingBalanceType);
        return { totalDebit: debit, totalCredit: credit, ...closingFields(opening, debit, credit) };
    });
}

// ─────────────────────────────────────────────────────────
// Display
// ─────────────────────────────────────────────────────────

const inr = new Intl.NumberFormat('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** Signed amount → "1,234.00 Dr" / "1,234.00 Cr" (plain: no Dr/Cr suffix). */
export function fmtBal(n, { plain = false } = {}) {
    const v = round2(n);
    if (plain || v === 0) return inr.format(Math.abs(v));
    return `${inr.format(Math.abs(v))} ${v > 0 ? 'Dr' : 'Cr'}`;
}
