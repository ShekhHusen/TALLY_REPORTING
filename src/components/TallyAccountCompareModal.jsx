import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
    X, Loader2, AlertTriangle, CheckCircle2, UploadCloud, Trash2,
    Scale, Calculator, RefreshCw
} from 'lucide-react';
import {
    fetchTallyAccountVouchers, loadAppAccountVouchers, compareAccountVouchers,
    pushTallyVouchers, removeAppVouchers, setOpeningFromTally, recalcAccountFromVouchers,
    loadAccountFyBalance, refreshRow, BALANCE_TOLERANCE, fmtBal
} from '../utils/tallyCompare';

const STATUS_META = {
    match: { label: 'Match', cls: 'bg-emerald-50 text-emerald-700 border-emerald-200' },
    matchOtherId: { label: 'Match', cls: 'bg-emerald-50 text-emerald-700 border-emerald-200' },
    changed: { label: 'Changed', cls: 'bg-amber-50 text-amber-800 border-amber-200' },
    missing: { label: 'Missing in App', cls: 'bg-rose-50 text-rose-700 border-rose-200' },
    extra: { label: 'Extra in App', cls: 'bg-violet-50 text-violet-700 border-violet-200' },
};
const PROBLEM = new Set(['changed', 'missing', 'extra']);
const PAGE = 200;

const differs = (a, b) => Math.abs((Number(a) || 0) - (Number(b) || 0)) > BALANCE_TOLERANCE;

/**
 * One account: Tally vs App balances and vouchers for the FY, with fix buttons.
 */
export default function TallyAccountCompareModal({
    row, fy, companyName, tallyUrl, currentUser, onClose, onRowUpdated, onDataChanged
}) {
    const [phase, setPhase] = useState('loading'); // loading | done | error
    const [progress, setProgress] = useState('');
    const [error, setError] = useState('');
    const [data, setData] = useState(null); // { source, appTxns, cmp }
    const [filter, setFilter] = useState('problems');
    const [visible, setVisible] = useState(PAGE);
    const [busy, setBusy] = useState('');
    const [message, setMessage] = useState('');

    const load = useCallback(async (targetRow) => {
        setPhase('loading');
        setError('');
        try {
            const expected = targetRow.tally ? targetRow.tally.closing - targetRow.tally.opening : 0;
            const [tallyRes, appTxns] = await Promise.all([
                targetRow.tally
                    ? fetchTallyAccountVouchers(companyName, tallyUrl, targetRow.name, fy, expected, setProgress)
                    : Promise.resolve({ vouchers: [], source: 'none' }),
                targetRow.account ? loadAppAccountVouchers(targetRow.account, fy) : Promise.resolve([]),
            ]);
            const cmp = compareAccountVouchers(tallyRes.vouchers, appTxns, targetRow.name, targetRow.account);
            setData({ source: tallyRes.source, appTxns, cmp });
            setPhase('done');
        } catch (e) {
            setError(e.message || String(e));
            setPhase('error');
        }
    }, [companyName, tallyUrl, fy]);

    useEffect(() => { load(row); }, [load]); // eslint-disable-line react-hooks/exhaustive-deps

    useEffect(() => {
        const onKey = (e) => { if (e.key === 'Escape' && !busy) onClose(); };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
    }, [busy, onClose]);

    const cmp = data?.cmp;
    const toPush = useMemo(() => (cmp ? cmp.rows.filter(r => r.status === 'missing' || r.status === 'changed').map(r => r.tallyTxn) : []), [cmp]);
    const toRemove = useMemo(() => (cmp ? cmp.rows.filter(r => r.status === 'extra').map(r => r.appTxn) : []), [cmp]);
    const shownRows = useMemo(() => {
        if (!cmp) return [];
        return filter === 'problems' ? cmp.rows.filter(r => PROBLEM.has(r.status)) : cmp.rows;
    }, [cmp, filter]);

    const app = row.app;
    const openingDiffers = row.tally && row.account && differs(row.tally.opening, app?.opening);
    const totalsDiffer = row.account && cmp && (differs(app?.debit, cmp.appTotals.debit) || differs(app?.credit, cmp.appTotals.credit));

    /** Run a fix, then refresh this account's row and vouchers. */
    const runFix = async (key, fn, doneText) => {
        setBusy(key);
        setMessage('');
        setError('');
        try {
            await fn();
            let updated = row;
            if (row.account) {
                const fresh = await loadAccountFyBalance(row.account, fy);
                updated = refreshRow(row, fresh);
            }
            onRowUpdated?.(updated);
            onDataChanged?.();
            setMessage(doneText);
            await load(updated);
        } catch (e) {
            setError(e.message || String(e));
        } finally {
            setBusy('');
            setProgress('');
        }
    };

    const handlePush = () => {
        if (!window.confirm(`${toPush.length} voucher(s) will be saved from Tally to the app (missing + changed).\nBalances of every account in these vouchers will update.\n\nContinue?`)) return;
        runFix('push', () => pushTallyVouchers(toPush, fy, currentUser, setProgress), `${toPush.length} voucher(s) saved from Tally.`);
    };
    const handleRemove = () => {
        if (!window.confirm(`${toRemove.length} voucher(s) are in the app but not in Tally (deleted or cancelled there).\n\nRemove them from the app? Balances of every account in these vouchers will be reversed. This cannot be undone.`)) return;
        runFix('remove', () => removeAppVouchers(toRemove, fy, currentUser, setProgress), `${toRemove.length} extra voucher(s) removed.`);
    };
    const handleOpening = () => {
        if (!window.confirm(`Set ${row.name}'s ${fy.name} opening balance to Tally's ${fmtBal(row.tally.opening)} (app has ${fmtBal(app.opening)})?`)) return;
        runFix('opening', () => setOpeningFromTally(row.account, fy, row.tally.opening), 'Opening balance updated from Tally.');
    };
    const handleRecalc = () => {
        if (!window.confirm(`Recalculate ${row.name}'s ${fy.name} totals from its ${data.appTxns.length} voucher(s) in the app?\n\nDebit ${fmtBal(cmp.appTotals.debit, { plain: true })} · Credit ${fmtBal(cmp.appTotals.credit, { plain: true })}`)) return;
        runFix('recalc', () => recalcAccountFromVouchers(row.account, fy, data.appTxns), 'Totals recalculated from vouchers.');
    };

    const balanceRows = [
        { label: 'Opening', tally: row.tally?.opening, app: app?.opening, signed: true },
        { label: 'Debit', tally: cmp?.tallyTotals.debit, app: app?.debit, signed: false },
        { label: 'Credit', tally: cmp?.tallyTotals.credit, app: app?.credit, signed: false },
        { label: 'Closing', tally: row.tally?.closing, app: app?.closing, signed: true },
    ];
    const fmtCell = (v, signed) => (v === undefined || v === null ? '—' : signed ? fmtBal(v) : fmtBal(v, { plain: true }));

    return (
        <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/50 backdrop-blur-sm sm:p-4" onClick={() => !busy && onClose()}>
            <div className="bg-white w-full sm:max-w-4xl max-h-[92vh] rounded-t-2xl sm:rounded-2xl shadow-2xl flex flex-col overflow-hidden" onClick={(e) => e.stopPropagation()}>
                {/* Header */}
                <div className="flex items-start justify-between gap-3 px-4 sm:px-5 py-3.5 border-b border-slate-100 bg-gradient-to-r from-blue-50 to-indigo-50">
                    <div className="min-w-0">
                        <h2 className="text-base font-extrabold text-slate-900 truncate">{row.name}</h2>
                        <p className="text-[11px] text-slate-500 font-semibold">
                            {row.group || 'No group'} · {fy.name} ({fy.startDate} → {fy.endDate})
                        </p>
                    </div>
                    <div className="flex items-center gap-1">
                        <button type="button" onClick={() => load(row)} disabled={phase === 'loading' || !!busy} title="Reload" className="p-2 hover:bg-white/70 rounded-xl disabled:opacity-40 cursor-pointer">
                            <RefreshCw className={`w-4 h-4 text-slate-500 ${phase === 'loading' ? 'animate-spin' : ''}`} />
                        </button>
                        <button type="button" onClick={onClose} disabled={!!busy} className="p-2 hover:bg-white/70 rounded-xl disabled:opacity-40 cursor-pointer">
                            <X className="w-5 h-5 text-slate-500" />
                        </button>
                    </div>
                </div>

                <div className="flex-1 overflow-y-auto p-4 sm:p-5 space-y-4">
                    {/* Balances */}
                    <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                        {balanceRows.map(b => {
                            const bad = b.tally !== undefined && b.tally !== null && b.app !== undefined && b.app !== null && differs(b.tally, b.app);
                            return (
                                <div key={b.label} className={`rounded-xl border p-2.5 ${bad ? 'border-rose-200 bg-rose-50/60' : 'border-slate-200 bg-white'}`}>
                                    <div className="text-[10px] font-extrabold uppercase tracking-wide text-slate-500">{b.label}</div>
                                    <div className="mt-1 text-[11px] font-semibold text-slate-500">Tally <span className="font-mono font-bold text-slate-900">{fmtCell(b.tally, b.signed)}</span></div>
                                    <div className="text-[11px] font-semibold text-slate-500">App <span className={`font-mono font-bold ${bad ? 'text-rose-700' : 'text-slate-900'}`}>{fmtCell(b.app, b.signed)}</span></div>
                                </div>
                            );
                        })}
                    </div>
                    {!row.account && (
                        <p className="text-xs font-semibold text-amber-800 bg-amber-50 border border-amber-200 rounded-xl px-3 py-2">
                            This ledger is not in the app yet. Pushing its vouchers creates the account automatically.
                        </p>
                    )}
                    {!row.tally && (
                        <p className="text-xs font-semibold text-violet-800 bg-violet-50 border border-violet-200 rounded-xl px-3 py-2">
                            No ledger with this name in Tally (renamed or deleted there?). Its app vouchers are listed as "Extra in App".
                        </p>
                    )}

                    {phase === 'loading' && (
                        <div className="flex flex-col items-center gap-2 py-10 text-sm font-semibold text-slate-500">
                            <Loader2 className="w-7 h-7 text-blue-600 animate-spin" />
                            {progress || 'Loading vouchers...'}
                        </div>
                    )}

                    {phase === 'error' && (
                        <div className="flex items-start gap-2 text-sm font-semibold text-rose-700 bg-rose-50 border border-rose-200 rounded-xl px-3 py-2.5">
                            <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" /> {error}
                        </div>
                    )}

                    {phase === 'done' && cmp && (
                        <>
                            {/* Counts + fixes */}
                            <div className="flex flex-wrap items-center gap-1.5 text-[11px] font-bold">
                                <span className="px-2 py-1 rounded-lg bg-emerald-50 text-emerald-700 border border-emerald-200">{cmp.counts.match + cmp.counts.matchOtherId} match</span>
                                <span className="px-2 py-1 rounded-lg bg-amber-50 text-amber-800 border border-amber-200">{cmp.counts.changed} changed</span>
                                <span className="px-2 py-1 rounded-lg bg-rose-50 text-rose-700 border border-rose-200">{cmp.counts.missing} missing in app</span>
                                <span className="px-2 py-1 rounded-lg bg-violet-50 text-violet-700 border border-violet-200">{cmp.counts.extra} extra in app</span>
                                {data.source === 'fy' && <span className="text-slate-400 font-semibold">· checked against the full FY export</span>}
                            </div>

                            {(toPush.length > 0 || toRemove.length > 0 || openingDiffers || totalsDiffer) ? (
                                <div className="flex flex-wrap gap-2">
                                    {toPush.length > 0 && (
                                        <FixButton busy={busy === 'push'} disabled={!!busy} onClick={handlePush} icon={UploadCloud} cls="bg-blue-600 hover:bg-blue-700 text-white">
                                            Push {toPush.length} from Tally
                                        </FixButton>
                                    )}
                                    {toRemove.length > 0 && (
                                        <FixButton busy={busy === 'remove'} disabled={!!busy} onClick={handleRemove} icon={Trash2} cls="bg-violet-600 hover:bg-violet-700 text-white">
                                            Remove {toRemove.length} extra
                                        </FixButton>
                                    )}
                                    {openingDiffers && (
                                        <FixButton busy={busy === 'opening'} disabled={!!busy} onClick={handleOpening} icon={Scale} cls="bg-white hover:bg-slate-50 text-slate-800 border border-slate-300">
                                            Use Tally opening
                                        </FixButton>
                                    )}
                                    {totalsDiffer && (
                                        <FixButton busy={busy === 'recalc'} disabled={!!busy} onClick={handleRecalc} icon={Calculator} cls="bg-white hover:bg-slate-50 text-slate-800 border border-slate-300">
                                            Recalculate from vouchers
                                        </FixButton>
                                    )}
                                </div>
                            ) : (
                                <div className="flex items-center gap-2 text-sm font-bold text-emerald-700 bg-emerald-50 border border-emerald-200 rounded-xl px-3 py-2">
                                    <CheckCircle2 className="w-4 h-4" /> Everything matches for this account.
                                </div>
                            )}
                            {totalsDiffer && (
                                <p className="text-[11px] font-semibold text-slate-500">
                                    Saved totals (Dr {fmtBal(app.debit, { plain: true })} / Cr {fmtBal(app.credit, { plain: true })}) don't add up to this account's vouchers in the app (Dr {fmtBal(cmp.appTotals.debit, { plain: true })} / Cr {fmtBal(cmp.appTotals.credit, { plain: true })}) — usually from an earlier double import.
                                </p>
                            )}
                            {busy && progress && <p className="text-xs font-semibold text-blue-700 flex items-center gap-1.5"><Loader2 className="w-3.5 h-3.5 animate-spin" />{progress}</p>}
                            {message && <p className="text-xs font-bold text-emerald-700 flex items-center gap-1.5"><CheckCircle2 className="w-3.5 h-3.5" />{message}</p>}
                            {error && <p className="text-xs font-bold text-rose-700 flex items-center gap-1.5"><AlertTriangle className="w-3.5 h-3.5" />{error}</p>}

                            {/* Voucher list */}
                            <div className="flex items-center gap-1.5">
                                {[['problems', `Differences (${cmp.counts.changed + cmp.counts.missing + cmp.counts.extra})`], ['all', `All vouchers (${cmp.rows.length})`]].map(([k, label]) => (
                                    <button key={k} type="button" onClick={() => { setFilter(k); setVisible(PAGE); }}
                                        className={`px-2.5 py-1 rounded-lg text-[11px] font-extrabold cursor-pointer ${filter === k ? 'bg-slate-900 text-white' : 'bg-slate-100 text-slate-600 hover:bg-slate-200'}`}>
                                        {label}
                                    </button>
                                ))}
                            </div>

                            {shownRows.length === 0 ? (
                                <p className="text-xs font-semibold text-slate-400 py-4 text-center">No vouchers to show.</p>
                            ) : (
                                <div className="border border-slate-200 rounded-xl overflow-hidden">
                                    <div className="hidden sm:grid grid-cols-[88px_1fr_120px_120px_118px] gap-2 px-3 py-2 bg-slate-50 text-[10px] font-extrabold uppercase tracking-wide text-slate-500">
                                        <span>Date</span><span>Voucher</span><span className="text-right">Tally</span><span className="text-right">App</span><span className="text-right">Status</span>
                                    </div>
                                    <div className="divide-y divide-slate-100">
                                        {shownRows.slice(0, visible).map(r => {
                                            const meta = STATUS_META[r.status];
                                            const statusLabel = r.status === 'changed' && !r.amountDiffers ? 'Changed (details)'
                                                : r.status === 'extra' && r.cancelledInTally ? 'Cancelled in Tally'
                                                : meta.label;
                                            return (
                                                <div key={`${r.status}-${r.id}`} className="grid grid-cols-2 sm:grid-cols-[88px_1fr_120px_120px_118px] gap-x-2 gap-y-0.5 px-3 py-2 text-xs">
                                                    <span className="font-mono text-slate-600">{r.date}</span>
                                                    <span className="text-right sm:text-left font-semibold text-slate-800 truncate" title={r.narration}>
                                                        {r.type} {r.voucherNo ? `#${r.voucherNo}` : ''}
                                                    </span>
                                                    <span className="sm:text-right font-mono text-slate-700"><span className="sm:hidden text-slate-400">Tally </span>{r.tallyNet === null ? '—' : fmtBal(r.tallyNet)}</span>
                                                    <span className={`text-right font-mono ${r.amountDiffers ? 'text-rose-700 font-bold' : 'text-slate-700'}`}><span className="sm:hidden text-slate-400">App </span>{r.appNet === null ? '—' : fmtBal(r.appNet)}</span>
                                                    <span className="col-span-2 sm:col-span-1 sm:text-right">
                                                        <span className={`inline-block px-1.5 py-0.5 rounded-md border text-[10px] font-extrabold ${meta.cls}`}>{statusLabel}</span>
                                                    </span>
                                                </div>
                                            );
                                        })}
                                    </div>
                                    {shownRows.length > visible && (
                                        <button type="button" onClick={() => setVisible(v => v + PAGE)} className="w-full py-2 text-xs font-bold text-blue-700 bg-slate-50 hover:bg-slate-100 cursor-pointer">
                                            Show more ({shownRows.length - visible} left)
                                        </button>
                                    )}
                                </div>
                            )}
                        </>
                    )}
                </div>
            </div>
        </div>
    );
}

function FixButton({ busy, disabled, onClick, icon: Icon, cls, children }) {
    return (
        <button type="button" onClick={onClick} disabled={disabled}
            className={`flex items-center gap-1.5 px-3 py-2 rounded-xl text-xs font-extrabold shadow-2xs transition-colors disabled:opacity-50 cursor-pointer ${cls}`}>
            {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Icon className="w-3.5 h-3.5" />}
            {children}
        </button>
    );
}
