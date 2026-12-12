/**
 * mirrorDiff.js — pure helpers for the Tally → Firebase mirror (no Firebase imports,
 * so they can be tested in plain Node).
 *
 * Index value per voucher GUID (stored in syncIndex month docs):
 *    alterId  (> 0)  → saved in Firestore at this AlterID
 *   -alterId  (< 0)  → seen in Tally but not saved (cancelled / optional / no ledger lines)
 *    0               → saved, AlterID unknown (old records) — always re-checked
 */

const DAY_MS = 86400000;
const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const lower = (s) => (s || '').toLowerCase().trim();

/** Firestore addDoc ids (20 chars, no dash) are entries typed in the app, not Tally vouchers. */
export function isManualTxn(t) {
    if (!t) return false;
    if (t.source === 'manual') return true;
    if (t.source === 'tally') return false;
    return /^[A-Za-z0-9]{20}$/.test(String(t.id || ''));
}

export const monthOf = (isoDate) => String(isoDate || '').slice(0, 7);

/**
 * @param {Map<string, {alterId:number, date:string, excluded:boolean}>} tally  fingerprints
 * @param {Map<string, number>} known  index values (see top), or bootstrap values from Firestore docs
 * @returns {{ fetch: string[], remove: string[], unchanged: number, newCount: number, changedCount: number }}
 *   fetch  — GUIDs whose full voucher must be read from Tally (new or changed)
 *   remove — GUIDs saved in Firestore that must go (deleted / cancelled / optional in Tally)
 */
export function diffMirror(tally, known) {
    const fetch = [];
    const remove = [];
    let unchanged = 0;
    let newCount = 0;
    let changedCount = 0;

    for (const [guid, t] of tally) {
        const i = known.get(guid);
        if (t.excluded) {
            if (i !== undefined && i >= 0) remove.push(guid); // a saved copy must go
            else unchanged++;
            continue;
        }
        if (i !== undefined && i !== 0 && Math.abs(i) === t.alterId) { unchanged++; continue; }
        fetch.push(guid);
        if (i === undefined) newCount++; else changedCount++;
    }
    for (const [guid, i] of known) {
        if (!tally.has(guid) && i >= 0) remove.push(guid); // deleted in Tally
    }
    return { fetch, remove, unchanged, newCount, changedCount };
}

/**
 * Index after a mirror: every Tally voucher, grouped by month.
 * @param {Map} tally fingerprints
 * @param {Set<string>} saved GUIDs that are in Firestore now
 * @returns {Map<string, Object<string, number>>} month → { guid: value }
 */
export function buildIndexMonths(tally, saved) {
    const months = new Map();
    for (const [guid, t] of tally) {
        const m = monthOf(t.date);
        if (!m) continue;
        if (!months.has(m)) months.set(m, {});
        const a = t.alterId || 1;
        months.get(m)[guid] = saved.has(guid) ? a : -a;
    }
    return months;
}

/** Same keys and values? */
export function sameIndexMonth(a, b) {
    const ka = Object.keys(a || {});
    const kb = Object.keys(b || {});
    if (ka.length !== kb.length) return false;
    return ka.every(k => b[k] === a[k]);
}

/**
 * Group dates into fetch ranges: dates closer than `gapDays` share one range.
 * @param {string[]} dates YYYY-MM-DD
 * @returns {Array<[string, string]>}
 */
export function dateRangesFor(dates, gapDays = 3) {
    const sorted = [...new Set(dates.filter(Boolean))].sort();
    const ranges = [];
    for (const d of sorted) {
        const last = ranges[ranges.length - 1];
        if (last && (Date.parse(`${d}T00:00:00Z`) - Date.parse(`${last[1]}T00:00:00Z`)) / DAY_MS <= gapDays) last[1] = d;
        else ranges.push([d, d]);
    }
    return ranges;
}

/** Ledger entries of a stored voucher (supports old 2-entry records). */
function entriesOf(t) {
    const debit = (t.allDebitEntries && t.allDebitEntries.length > 0)
        ? t.allDebitEntries
        : (t.debitAccount && t.debitAccount !== '-' ? [{ name: t.debitAccount, amount: t.debitAmount }] : []);
    const credit = (t.allCreditEntries && t.allCreditEntries.length > 0)
        ? t.allCreditEntries
        : (t.creditAccount && t.creditAccount !== '-' ? [{ name: t.creditAccount, amount: t.creditAmount }] : []);
    return { debit, credit };
}

/**
 * FY debit / credit totals per account from a set of vouchers.
 * @returns {Map<string, {debit:number, credit:number}>} keyed by the entry's accountId
 *   when it has one, else by lowercase account name (older data). Each entry counts
 *   under one key only — see totalsFor().
 */
export function totalsByAccount(txns, fy) {
    const totals = new Map();
    const add = (e, side) => {
        const key = e.accountId || lower(e.name);
        if (!key || key === '-') return;
        if (!totals.has(key)) totals.set(key, { debit: 0, credit: 0 });
        totals.get(key)[side] += parseFloat(e.amount) || 0;
    };
    for (const t of txns) {
        if (!t || t.isCancelled) continue;
        if (fy && (!t.date || t.date < fy.startDate || t.date > fy.endDate)) continue;
        const { debit, credit } = entriesOf(t);
        debit.forEach(e => add(e, 'debit'));
        credit.forEach(e => add(e, 'credit'));
    }
    for (const v of totals.values()) {
        v.debit = round2(v.debit);
        v.credit = round2(v.credit);
    }
    return totals;
}

/**
 * One account's totals from totalsByAccount(): its doc ids + its name(s).
 * @param {Map} totals
 * @param {string[]} ids account doc ids (duplicates included)
 * @param {string[]} names lowercase names (current + earlier)
 */
export function totalsFor(totals, ids, names) {
    let debit = 0;
    let credit = 0;
    for (const key of new Set([...(ids || []), ...(names || []).map(lower)])) {
        const v = totals.get(key);
        if (v) { debit += v.debit; credit += v.credit; }
    }
    return { debit: round2(debit), credit: round2(credit) };
}

/**
 * Ledgers whose Tally balance changed since the last snapshot.
 * @param {Map<string, {opening:number, closing:number}>} tallyMap
 * @param {Object<string, [number, number]>|null} snapshot  lowercase name → [opening, closing]
 * @returns {Set<string>} lowercase names
 */
export function changedLedgers(tallyMap, snapshot) {
    const out = new Set();
    for (const [key, t] of tallyMap) {
        const s = snapshot?.[key];
        if (!s || round2(s[0]) !== round2(t.opening) || round2(s[1]) !== round2(t.closing)) out.add(key);
    }
    return out;
}

export function balanceSnapshot(tallyMap) {
    const out = {};
    for (const [key, t] of tallyMap) out[key] = [round2(t.opening), round2(t.closing)];
    return out;
}

// ─────────────────────────────────────────────────────────
// Ledger renames in Tally (GUID stays, name changes)
// ─────────────────────────────────────────────────────────

/**
 * @param {Iterable<{name:string, guid?:string}>} ledgers  Tally ledgers now
 * @param {Object<string,string>|null} savedGuids  GUID → name from the last sync
 * @returns {{ renames: Array<{guid, from, to}>, guids: Object<string,string> }}
 *   renames: name changed (ignoring letter case); guids: the map to save now
 */
export function detectRenames(ledgers, savedGuids) {
    const guids = {};
    const renames = [];
    const taken = new Set();
    for (const l of ledgers) if (l?.name) taken.add(lower(l.name));
    for (const l of ledgers) {
        const guid = (l?.guid || '').trim();
        if (!guid || !l.name) continue;
        guids[guid] = l.name;
        const prev = savedGuids?.[guid];
        // Skip if the old name is still a ledger in Tally (two ledgers swapped names etc.)
        if (prev && lower(prev) !== lower(l.name) && !taken.has(lower(prev))) {
            renames.push({ guid, from: prev, to: l.name });
        }
    }
    return { renames, guids };
}

/** Address / contact / group fields copied from Tally to the account doc. */
export const LEDGER_DETAIL_FIELDS = ['group', 'address', 'contact'];

/**
 * Compare Tally ledgers with the app's account docs.
 * - renames: an account whose saved Tally GUID now has another name in Tally (works even
 *   when no earlier sync remembered the GUID → name);
 * - patches: group / address / contact that differ. A blank in Tally never clears what
 *   was typed in the app.
 * An account found by name that is linked to a different Tally ledger is left alone.
 * fillOnly: for an older FY's Tally company, whose names and details may be out of date —
 * no renames, and only fields that are still blank in the app are filled.
 * @param {Array<{name, guid, group, address, contact}>} ledgers
 * @param {Array<{id, data}>} docs account docs
 * @returns {{ renames: Array<{guid, from, to}>, patches: Array<{id, name, patch}> }}
 */
export function ledgerDetailChanges(ledgers, docs, { fillOnly = false } = {}) {
    const byGuid = new Map();
    const byName = new Map();
    for (const d of docs) {
        for (const g of d.data?.tallyGuids || []) {
            if (!byGuid.has(g)) byGuid.set(g, []);
            byGuid.get(g).push(d);
        }
        const k = lower(d.data?.name);
        if (!k) continue;
        if (!byName.has(k)) byName.set(k, []);
        byName.get(k).push(d);
    }
    const tallyNames = new Set([...ledgers].map(l => lower(l?.name)).filter(Boolean));
    const renames = [];
    const patches = [];
    for (const l of ledgers) {
        if (!l?.name) continue;
        const guid = (l.guid || '').trim();
        const key = lower(l.name);
        let targets = (guid && byGuid.get(guid)) || [];
        if (targets.length > 0) {
            const from = targets[0].data.name || '';
            const sameName = targets.some(d => lower(d.data.name) === key);
            // Old name still a Tally ledger (names swapped) or taken here → not a plain rename
            if (!fillOnly && !sameName && from && !tallyNames.has(lower(from)) && !(byName.get(key) || []).some(d => !targets.includes(d))) {
                renames.push({ guid, from, to: l.name });
            }
        } else {
            targets = (byName.get(key) || []).filter(d => !guid || !(d.data.tallyGuids || []).length || d.data.tallyGuids.includes(guid));
        }
        for (const d of targets) {
            const patch = {};
            for (const f of LEDGER_DETAIL_FIELDS) {
                const v = String(l[f] ?? '').trim();
                const cur = String(d.data[f] ?? '').trim();
                if (v && v !== cur && !(fillOnly && cur)) patch[f] = v;
            }
            if (Object.keys(patch).length) patches.push({ id: d.id, name: l.name, patch });
        }
    }
    return { renames, patches };
}

/**
 * Fields of a voucher that change when ledger `from` is renamed to `to`.
 * @returns {object|null} patch, or null when the voucher does not use that name
 */
export function renamePatch(t, from, to) {
    const f = lower(from);
    const patch = {};
    const swapName = (n) => (lower(n) === f ? to : n);

    for (const key of ['allDebitEntries', 'allCreditEntries']) {
        const list = t[key];
        if (!Array.isArray(list) || !list.some(e => lower(e?.name) === f)) continue;
        patch[key] = list.map(e => (lower(e?.name) === f ? { ...e, name: to } : e));
    }
    for (const key of ['debitAccount', 'creditAccount', 'partyLedger']) {
        if (typeof t[key] === 'string' && lower(t[key]) === f) patch[key] = to;
    }
    for (const key of ['allDebitAccounts', 'allCreditAccounts']) {
        const list = t[key];
        if (!Array.isArray(list) || !list.some(n => lower(n) === f)) continue;
        patch[key] = [...new Set(list.map(swapName))];
    }
    if (Array.isArray(t.involvedAccountsLower) && t.involvedAccountsLower.includes(f)) {
        patch.involvedAccountsLower = [...new Set(t.involvedAccountsLower.map(n => (n === f ? lower(to) : n)))];
    }
    return Object.keys(patch).length > 0 ? patch : null;
}

/** Apply every rename to an in-memory voucher list (the mirror's first-run copy). */
export function renameInMemory(txns, renames) {
    if (!renames.length) return txns;
    return txns.map(t => {
        let cur = t;
        for (const r of renames) {
            const p = renamePatch(cur, r.from, r.to);
            if (p) cur = { ...cur, ...p };
        }
        return cur;
    });
}
