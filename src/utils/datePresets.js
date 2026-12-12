/**
 * Date range presets for account statements (Today / Yesterday / This Week /
 * Last 1 Month / This Month / Previous Month / All). Dates are local 'YYYY-MM-DD' strings, the same format
 * transactions store in `date`.
 */

export const DATE_PRESETS = [
    { id: 'today', label: 'Today' },
    { id: 'yesterday', label: 'Yesterday' },
    { id: 'thisWeek', label: 'This Week' },
    { id: 'last1Month', label: 'Last 1 Month' },
    { id: 'thisMonth', label: 'This Month' },
    { id: 'prevMonth', label: 'Previous Month' },
    { id: 'all', label: 'All' },
];

export const DEFAULT_DATE_PRESET = 'last1Month';

export const toISODate = (d) =>
    `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

/** { start, end } for a preset, or null for 'all' (no date filter). Weeks run Monday–Sunday. */
export function getPresetRange(preset, now = new Date()) {
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const shift = (days) => new Date(today.getFullYear(), today.getMonth(), today.getDate() + days);
    switch (preset) {
        case 'today':
            return { start: toISODate(today), end: toISODate(today) };
        case 'yesterday': {
            const y = shift(-1);
            return { start: toISODate(y), end: toISODate(y) };
        }
        case 'thisWeek': {
            const sinceMonday = (today.getDay() + 6) % 7;
            return { start: toISODate(shift(-sinceMonday)), end: toISODate(shift(6 - sinceMonday)) };
        }
        case 'thisMonth':
            return {
                start: toISODate(new Date(today.getFullYear(), today.getMonth(), 1)),
                end: toISODate(new Date(today.getFullYear(), today.getMonth() + 1, 0)),
            };
        case 'last1Month': {
            // Same day last month → today (31 Mar → 28/29 Feb, not 3 Mar)
            const lastDayPrev = new Date(today.getFullYear(), today.getMonth(), 0).getDate();
            const start = new Date(today.getFullYear(), today.getMonth() - 1, Math.min(today.getDate(), lastDayPrev));
            return { start: toISODate(start), end: toISODate(today) };
        }
        case 'prevMonth':
            return {
                start: toISODate(new Date(today.getFullYear(), today.getMonth() - 1, 1)),
                end: toISODate(new Date(today.getFullYear(), today.getMonth(), 0)),
            };
        default:
            return null;
    }
}

export const getPresetLabel = (preset) => DATE_PRESETS.find(p => p.id === preset)?.label || 'All';

export function formatShortDate(iso) {
    if (!iso) return '';
    const [y, m, d] = iso.split('-').map(Number);
    return new Date(y, m - 1, d).toLocaleDateString('en-IN', { day: '2-digit', month: 'short' });
}

export function formatRangeLabel(range) {
    if (!range) return '';
    return range.start === range.end
        ? formatShortDate(range.start)
        : `${formatShortDate(range.start)} – ${formatShortDate(range.end)}`;
}

export const isMobileViewport = () =>
    typeof window !== 'undefined' && window.matchMedia('(max-width: 767px)').matches;

/**
 * Cut a processed statement (ascending, with runningBalance/runningBalanceType
 * computed over the whole FY) down to a date range.
 * openingSigned = balance just before range.start (Dr positive, Cr negative).
 */
export function sliceStatementByRange(processedTxns, fyOpeningBalance, fyOpeningType, range) {
    const ob = parseFloat(fyOpeningBalance || 0);
    let openingSigned = fyOpeningType === 'Cr' ? -ob : ob;
    const rows = [];
    for (const t of processedTxns) {
        const d = (t.date || '').slice(0, 10);
        if (d < range.start) {
            openingSigned = t.runningBalanceType === 'Cr' ? -t.runningBalance : t.runningBalance;
        } else if (d <= range.end) {
            rows.push(t);
        }
    }
    const totals = rows.reduce(
        (acc, t) => ({ totalDebit: acc.totalDebit + (t.accountDebitAmt || 0), totalCredit: acc.totalCredit + (t.accountCreditAmt || 0) }),
        { totalDebit: 0, totalCredit: 0 }
    );
    const last = rows[rows.length - 1];
    const toBal = (signed) => ({ amount: Math.abs(signed), type: signed < 0 ? 'Cr' : (signed > 0 ? 'Dr' : '') });
    return {
        rows,
        openingSigned,
        opening: toBal(openingSigned),
        closing: last ? { amount: last.runningBalance, type: last.runningBalanceType } : toBal(openingSigned),
        totals,
    };
}

/** Table row showing the balance brought forward at the start of a range (null if zero). */
export function makeRangeOpeningRow(openingSigned, range) {
    if (!openingSigned || !range) return null;
    return {
        id: 'ob_row',
        isOpeningRow: true,
        date: range.start,
        type: 'Opening Balance',
        voucherNo: '-',
        debitAccount: '',
        creditAccount: '',
        accountDebitAmt: openingSigned > 0 ? openingSigned : 0,
        accountCreditAmt: openingSigned < 0 ? -openingSigned : 0,
        runningBalance: Math.abs(openingSigned),
        runningBalanceType: openingSigned < 0 ? 'Cr' : 'Dr',
        particulars: `As on ${formatShortDate(range.start)}`,
        narration: '',
        enteredBy: '-',
    };
}

// --- Voucher type filter ---

/** Sorted unique voucher types (t.type) in a statement, e.g. ['Payment', 'Receipt', 'Sales']. */
export function getVoucherTypes(rows) {
    const set = new Set();
    for (const t of rows) {
        if (t.type && !t.isOpeningRow) set.add(t.type);
    }
    return [...set].sort((a, b) => a.localeCompare(b));
}

/** Keep only rows of one voucher type; 'all' keeps everything. */
export const filterByVoucherType = (rows, voucherType) =>
    !voucherType || voucherType === 'all' ? rows : rows.filter(t => t.type === voucherType);

/** Debit/credit totals of the account's own amounts. */
export const sumStatementTotals = (rows) =>
    rows.reduce(
        (acc, t) => ({ totalDebit: acc.totalDebit + (t.accountDebitAmt || 0), totalCredit: acc.totalCredit + (t.accountCreditAmt || 0) }),
        { totalDebit: 0, totalCredit: 0 }
    );
