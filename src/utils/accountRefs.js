/**
 * Account references inside vouchers (see ACCOUNT_ID_PLAN.md).
 *
 * Every ledger entry carries `accountId` — the app account doc it belongs to — next to
 * its `name`. The name is only for display; matching by id means a rename in Tally
 * needs one write (the account doc) instead of one per voucher.
 * Pure helpers: no Firebase, safe to test in Node.
 */
import { renamePatch } from './mirrorDiff.js';

export const lowerName = (s) => (s || '').toString().trim().toLowerCase();

/**
 * Entries with `accountId` filled from a name → [docIds] map (first id = primary).
 * An entry whose name is not in the map loses any old `accountId`, so an edited
 * entry never keeps pointing at the account it had before.
 * @param {Array<{name:string, amount:number}>} entries
 * @param {Map<string, string[]>} idsByLowerName
 */
export function withAccountIds(entries, idsByLowerName) {
    if (!Array.isArray(entries)) return entries;
    return entries.map(e => {
        if (!e) return e;
        const { accountId: _old, ...rest } = e;
        const id = idsByLowerName?.get(lowerName(e.name))?.[0];
        return id ? { ...rest, accountId: id } : rest;
    });
}

// ─────────────────────────────────────────────────────────
// Reading: does an entry belong to an account?
// ─────────────────────────────────────────────────────────

/**
 * Matcher for one account: its doc ids (duplicates included) and its names
 * (current + earlier names from Tally renames).
 * @param {{id?, allDocIds?, name?, previousNames?}} account
 */
export function accountMatcher(account) {
    const ids = new Set([account?.id, ...(account?.allDocIds || [])].filter(Boolean));
    const names = new Set([account?.name, ...(account?.previousNames || [])].map(lowerName).filter(Boolean));
    return { ids, names };
}

/**
 * An entry with `accountId` belongs to the account only by id (its saved name may be
 * an old one). An entry without it (older data) is matched by name.
 */
export function entryBelongs(e, m) {
    if (!e) return false;
    if (e.accountId && m.ids.size > 0) return m.ids.has(e.accountId);
    return m.names.has(lowerName(e.name));
}

/**
 * This account's debit and credit in one voucher.
 * @param {object} t voucher
 * @param {{ids:Set, names:Set}} m from accountMatcher
 */
export function amountsForAccount(t, m) {
    const side = (entries, single, amount) => {
        if (Array.isArray(entries) && entries.length > 0) {
            return entries.reduce((s, e) => (entryBelongs(e, m) ? s + (parseFloat(e.amount) || 0) : s), 0);
        }
        // Old two-line records: name only
        return m.names.has(lowerName(t[single])) ? (parseFloat(t[amount]) || 0) : 0;
    };
    return {
        debit: side(t.allDebitEntries, 'debitAccount', 'debitAmount'),
        credit: side(t.allCreditEntries, 'creditAccount', 'creditAmount'),
    };
}

/**
 * Key that groups an entry with its account: its account id when it has one,
 * else `name:<lowercase name>`.
 */
export const entryKey = (e) => (e?.accountId ? e.accountId : `name:${lowerName(e?.name)}`);

/**
 * Account doc ids an entry's amount belongs to.
 * With `accountId`: that account (and its duplicate docs when the name still matches them).
 * Without: every doc with that name (older data).
 */
export function docIdsForEntry(e, idsByLowerName) {
    const byName = idsByLowerName?.get(lowerName(e?.name)) || [];
    if (!e?.accountId) return byName;
    return byName.includes(e.accountId) ? byName : [e.accountId];
}

/**
 * Debit/credit per account for a voucher's entries, grouped by account doc ids,
 * so entries of the same account (found by id or by name) are added together.
 * @returns {Map<string, {name, docIds:string[], debit:number, credit:number}>}
 */
export function groupEntriesByAccount(debitEntries, creditEntries, idsByLowerName) {
    const groups = new Map();
    const add = (e, side) => {
        if (!e || (!e.name && !e.accountId)) return;
        const docIds = [...new Set(docIdsForEntry(e, idsByLowerName))].sort();
        const key = docIds.length ? docIds.join(',') : `name:${lowerName(e.name)}`;
        if (!groups.has(key)) groups.set(key, { name: e.name || '', docIds, debit: 0, credit: 0 });
        groups.get(key)[side] += parseFloat(e.amount || 0) || 0;
    };
    (debitEntries || []).forEach(e => add(e, 'debit'));
    (creditEntries || []).forEach(e => add(e, 'credit'));
    return groups;
}

/**
 * lowercase name → [doc ids] from account docs ({id, data}). Current names first; an
 * earlier name (previousNames, from a Tally rename) is added only when no account has it
 * as its current name — so vouchers saved under the old name still find their account.
 */
export function idsByNameFromDocs(docs) {
    const map = new Map();
    const add = (key, id) => {
        if (!key) return;
        if (!map.has(key)) map.set(key, []);
        if (!map.get(key).includes(id)) map.get(key).push(id);
    };
    for (const d of docs) add(lowerName(d.data?.name), d.id);
    const current = new Set(map.keys());
    for (const d of docs) for (const p of d.data?.previousNames || []) if (!current.has(lowerName(p))) add(lowerName(p), d.id);
    return map;
}

/** Account docs from a Firestore snapshot as {id, data}. */
export const docsOf = (snap) => { const out = []; snap.forEach(d => out.push({ id: d.id, data: d.data() })); return out; };

// ─────────────────────────────────────────────────────────
// Display: current account names (Phase 4)
// ─────────────────────────────────────────────────────────

/**
 * A voucher as it should be SHOWN: every entry with an accountId carries its account's
 * current name, and the text fields (debitAccount, creditAccount, partyLedger, account
 * lists) follow. Nothing is written — a Tally rename only renames the account doc.
 * @param {object} t voucher
 * @param {Map<string,string>} idToName account doc id → current name
 * @returns {object} the same object when nothing differs
 */
export function withCurrentNames(t, idToName, oldToCurrent = null) {
    if (!t || ((!idToName || idToName.size === 0) && (!oldToCurrent || oldToCurrent.size === 0))) return t;
    const pairs = new Map(); // old lowercase name → current name
    for (const e of [...(t.allDebitEntries || []), ...(t.allCreditEntries || [])]) {
        if (!e) continue;
        // by id; an entry saved before ids existed: by an earlier name of exactly one account
        const current = e.accountId ? idToName?.get(e.accountId) : oldToCurrent?.get(lowerName(e.name));
        if (current && lowerName(current) !== lowerName(e.name)) pairs.set(lowerName(e.name), current);
    }
    if (pairs.size === 0) return t;
    let out = t;
    for (const [from, to] of pairs) {
        const p = renamePatch(out, from, to);
        if (p) out = { ...out, ...p };
    }
    return out;
}

// ─────────────────────────────────────────────────────────
// One-time upgrade of saved vouchers (Phase 3)
// ─────────────────────────────────────────────────────────

/**
 * What an old saved voucher needs so every entry has its accountId.
 * - an entry that already has an accountId is kept as it is;
 * - an entry without one gets it from its name (no account with that name → left as is);
 * - involvedAccountIds gains any id that was missing.
 * Old two-line records (no entry lists) are not changed: they still match by name.
 * @returns {{ patch: object|null, legacy: boolean, unresolved: string[] }}
 */
export function upgradePatch(t, idsByLowerName) {
    const hasLists = (Array.isArray(t.allDebitEntries) && t.allDebitEntries.length > 0)
        || (Array.isArray(t.allCreditEntries) && t.allCreditEntries.length > 0);
    if (!hasLists) return { patch: null, legacy: true, unresolved: [] };

    const unresolved = [];
    let changed = false;
    const fill = (list) => (Array.isArray(list) ? list.map(e => {
        if (!e || e.accountId) return e;
        const id = idsByLowerName.get(lowerName(e.name))?.[0];
        if (!id) { if (e.name) unresolved.push(e.name); return e; }
        changed = true;
        return { ...e, accountId: id };
    }) : list);

    const debit = fill(t.allDebitEntries);
    const credit = fill(t.allCreditEntries);
    const ids = new Set(t.involvedAccountIds || []);
    const before = ids.size;
    [...(debit || []), ...(credit || [])].forEach(e => { if (e?.accountId) ids.add(e.accountId); });

    const patch = {};
    if (changed) {
        if (Array.isArray(debit)) patch.allDebitEntries = debit;
        if (Array.isArray(credit)) patch.allCreditEntries = credit;
    }
    if (ids.size !== before) patch.involvedAccountIds = [...ids];
    return { patch: Object.keys(patch).length ? patch : null, legacy: false, unresolved };
}

/** Map lowercase ledger name → Tally GUID, from a ledger list ({name, guid}). */
export function guidsByName(ledgers) {
    const map = new Map();
    for (const l of ledgers || []) {
        const guid = (l?.guid || '').trim();
        if (guid && l.name) map.set(lowerName(l.name), guid);
    }
    return map;
}

// ─────────────────────────────────────────────────────────
// Duplicate account cleanup (Phase 5)
// ─────────────────────────────────────────────────────────

/**
 * Groups of account docs with the same name (case and spaces ignored). The primary doc is
 * the one the app already treats as the account (same rule as mergeAccountDocs: the first,
 * unless it was auto-created and another was not).
 * @param {Array<{id, data}>} docs
 * @returns {Array<{ key, name, primaryId, dupIds: string[], patch: object }>}
 *   patch: fields to merge into the primary doc
 */
export function planDuplicateMerge(docs) {
    const groups = new Map();
    for (const d of docs) {
        const key = lowerName(d.data?.name);
        if (!key) continue;
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(d);
    }
    const out = [];
    for (const [key, list] of groups) {
        if (list.length < 2) continue;
        let primary = list[0];
        for (const d of list.slice(1)) if (primary.data.isNewAutoCreated && !d.data.isNewAutoCreated) primary = d;
        const dups = list.filter(d => d !== primary);
        const union = (field) => [...new Set(list.flatMap(d => d.data[field] || []))];
        const patch = {};
        const guids = union('tallyGuids');
        if (guids.length > (primary.data.tallyGuids || []).length) patch.tallyGuids = guids;
        const prev = union('previousNames').filter(n => lowerName(n) !== key);
        if (prev.length > (primary.data.previousNames || []).length) patch.previousNames = prev;
        for (const f of ['group', 'address', 'contact']) {
            if (!primary.data[f]) { const v = dups.map(d => d.data[f]).find(Boolean); if (v) patch[f] = v; }
        }
        if (primary.data.isNewAutoCreated && dups.some(d => !d.data.isNewAutoCreated)) patch.isNewAutoCreated = false;
        out.push({ key, name: (primary.data.name || '').trim(), primaryId: primary.id, dupIds: dups.map(d => d.id), patch });
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * A voucher's ids after duplicate docs were merged (idMap: duplicate id → primary id).
 * @returns {object|null} patch, or null when the voucher has none of the duplicate ids
 */
export function remapAccountIds(t, idMap) {
    let changed = false;
    const fix = (list) => (Array.isArray(list) ? list.map(e => {
        if (e?.accountId && idMap.has(e.accountId)) { changed = true; return { ...e, accountId: idMap.get(e.accountId) }; }
        return e;
    }) : list);
    const debit = fix(t.allDebitEntries);
    const credit = fix(t.allCreditEntries);
    const ids = t.involvedAccountIds || [];
    const newIds = [...new Set(ids.map(id => idMap.get(id) || id))];
    const idsChanged = ids.some(id => idMap.has(id));
    if (!changed && !idsChanged) return null;
    const patch = {};
    if (changed) {
        if (Array.isArray(debit)) patch.allDebitEntries = debit;
        if (Array.isArray(credit)) patch.allCreditEntries = credit;
    }
    if (idsChanged) patch.involvedAccountIds = newIds;
    return patch;
}
