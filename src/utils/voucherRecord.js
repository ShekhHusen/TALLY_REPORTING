/**
 * voucherRecord.js — one place that turns a Tally voucher into the transaction
 * record we store in Firestore. Used by BOTH sources:
 *   - Tally Sync tab (live XML from Tally)   → tallyService.parseVouchersFromXML
 *   - Import tab (Transactions.json upload)  → parser.processTransactions
 *
 * Debit / Credit rule: Tally amounts are signed — negative = Debit, positive = Credit.
 * (ISDEEMEDPOSITIVE is NOT reliable: a discount line inside a Sales invoice is
 * "deemed negative" but its amount is negative, i.e. it is a Debit.)
 */

const BALANCE_TOLERANCE = 0.05; // paise rounding

const round2 = (n) => Math.round(n * 100) / 100;

/** 'YYYYMMDD' | 'YYYY-MM-DD' → 'YYYY-MM-DD' */
export function normalizeTallyDate(raw) {
    const s = String(raw || '').trim();
    if (/^\d{8}$/.test(s)) return `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;
    return s.slice(0, 10);
}

/** Parse a Tally amount string like "-1,200.00" or "1200.00 Dr" into a signed number. */
export function parseTallyAmount(raw) {
    if (typeof raw === 'number') return raw;
    const s = String(raw || '').trim();
    if (!s) return 0;
    let n = parseFloat(s.replace(/[^0-9.\-]/g, '')) || 0;
    // Rare textual form "1200.00 Dr" / "1200.00 Cr"
    if (/\bDr\b/i.test(s) && n > 0) n = -n;
    return n;
}

/**
 * Split lines into debit / credit.
 *  mode 'sign'   : negative amount = Debit (Tally's own convention, works for discounts)
 *  mode 'deemed' : ISDEEMEDPOSITIVE = Yes → Debit (fallback for exports with unsigned amounts)
 */
const toEntries = (lines, mode) => {
    const debit = [];
    const credit = [];
    for (const l of lines) {
        const name = (l.name || '').trim();
        const amt = round2(l.amount || 0);
        if (!name || amt === 0) continue;
        const isDebit = mode === 'deemed' && typeof l.deemedPositive === 'boolean' ? l.deemedPositive : amt < 0;
        if (isDebit) debit.push({ name, amount: Math.abs(amt) });
        else credit.push({ name, amount: Math.abs(amt) });
    }
    return { debit, credit };
};

const sum = (arr) => round2(arr.reduce((a, e) => a + e.amount, 0));
const isBalanced = ({ debit, credit }) =>
    (debit.length > 0 || credit.length > 0) && Math.abs(sum(debit) - sum(credit)) <= BALANCE_TOLERANCE;

/**
 * Pick ledger lines for a voucher. Invoice vouchers keep the sales/purchase ledger in
 * the inventory ACCOUNTINGALLOCATIONS and the party/tax/discount in LEDGERENTRIES, so
 * normally both are needed. If that double counts (some exports repeat the allocations
 * in ALLLEDGERENTRIES), use whichever set balances. Sign mode is preferred.
 */
function chooseEntries(ledgerLines, allocationLines) {
    const candidates = allocationLines.length > 0
        ? [[...ledgerLines, ...allocationLines], ledgerLines]
        : [ledgerLines];
    for (const mode of ['sign', 'deemed']) {
        for (const lines of candidates) {
            const e = toEntries(lines, mode);
            if (isBalanced(e)) return e;
        }
    }
    return toEntries(candidates[0], 'sign');
}

const byAmountDesc = (a, b) => b.amount - a.amount;

/** Short deterministic id for vouchers without a GUID (so a re-import doesn't duplicate). */
function fallbackId(parts) {
    const str = parts.join('|');
    let h1 = 0x811c9dc5;
    let h2 = 0x01000193;
    for (let i = 0; i < str.length; i++) {
        const c = str.charCodeAt(i);
        h1 = Math.imul(h1 ^ c, 16777619) >>> 0;
        h2 = Math.imul(h2 ^ c, 2246822519) >>> 0;
    }
    return `nogid-${h1.toString(16)}${h2.toString(16)}`;
}

/**
 * Build the stored transaction record.
 *
 * @param {object} v
 * @param {string} v.guid
 * @param {string} v.date            'YYYYMMDD' or 'YYYY-MM-DD'
 * @param {string} v.type            voucher type name
 * @param {string} v.voucherNo
 * @param {string} [v.narration]
 * @param {string} [v.enteredBy]
 * @param {string} [v.partyLedger]
 * @param {number} [v.alterId]
 * @param {number} [v.masterId]
 * @param {boolean} [v.isCancelled]
 * @param {boolean} [v.isOptional]
 * @param {boolean} [v.isDeleted]
 * @param {{name:string, amount:number, deemedPositive?:boolean}[]} v.ledgerLines      signed amounts
 * @param {{name:string, amount:number, deemedPositive?:boolean}[]} [v.allocationLines] inventory accounting allocations
 * @param {{itemName,qty,rate,amount}[]} [v.inventory]
 * @returns {object|null} record, or null for non-accounting vouchers with no ledger lines
 */
export function buildVoucherRecord(v) {
    const date = normalizeTallyDate(v.date);
    const type = v.type || '';
    const voucherNo = v.voucherNo || '';

    const { debit, credit } = chooseEntries(v.ledgerLines || [], v.allocationLines || []);
    debit.sort(byAmountDesc);
    credit.sort(byAmountDesc);

    // Cancelled / optional / deleted vouchers are not part of the books. They are kept
    // (flagged) so the push can remove a copy that was saved earlier.
    const excluded = Boolean(v.isCancelled || v.isOptional || v.isDeleted);
    if (!excluded && debit.length === 0 && credit.length === 0) return null; // e.g. Attendance

    const totalDebit = sum(debit);
    const totalCredit = sum(credit);
    const allDebitAccounts = [...new Set(debit.map(e => e.name))];
    const allCreditAccounts = [...new Set(credit.map(e => e.name))];

    const id = (v.guid || '').trim() || fallbackId([date, type, voucherNo, v.partyLedger || '', String(totalDebit)]);

    const record = {
        id,
        guid: (v.guid || '').trim() || id,
        date,
        type,
        voucherNo,
        debitAccount: debit[0]?.name || v.partyLedger || '-',
        debitAmount: totalDebit,
        creditAccount: credit[0]?.name || '-',
        creditAmount: totalCredit,
        amount: totalDebit || totalCredit,
        allDebitEntries: debit,
        allCreditEntries: credit,
        allDebitAccounts,
        allCreditAccounts,
        involvedAccountsLower: [...new Set([...allDebitAccounts, ...allCreditAccounts].map(n => n.toLowerCase().trim()))],
        inventory: v.inventory || [],
        narration: v.narration || '',
        enteredBy: v.enteredBy || '',
        partyLedger: v.partyLedger || '',
        alterId: Number(v.alterId) || 0,
        masterId: Number(v.masterId) || 0,
    };
    if (excluded) {
        record.isCancelled = true;
        record.cancelReason = v.isDeleted ? 'deleted' : (v.isCancelled ? 'cancelled' : 'optional');
    }
    return record;
}

/** Fields that matter for the books; used to skip re-writing unchanged vouchers. */
export function voucherSignature(t) {
    const entries = (list) => (list || []).map(e => `${(e.name || '').toLowerCase().trim()}:${round2(parseFloat(e.amount || 0))}`).sort().join(',');
    // Field by field, not JSON.stringify: Firestore returns map keys in its own order,
    // so a saved copy would never stringify the same as a fresh Tally record.
    const str = (v) => String(v ?? '').trim();
    const inventory = (list) => (list || [])
        .map(i => `${str(i.itemName).toLowerCase()}|${str(i.qty)}|${str(i.rate)}|${round2(parseFloat(i.amount || 0))}`)
        .sort().join(',');
    return [
        t.date || '',
        t.type || '',
        t.voucherNo || '',
        t.narration || '',
        entries(t.allDebitEntries),
        entries(t.allCreditEntries),
        inventory(t.inventory),
    ].join('§');
}
