import React, { useMemo, useState } from 'react';
import {
    GitCompareArrows, Loader2, AlertTriangle, CheckCircle2, Search,
    ChevronRight, CloudDownload
} from 'lucide-react';
import { loadTallyBalances, loadAppBalances, compareBalances, summarize, fmtBal } from '../utils/tallyCompare';
import TallyAccountCompareModal from './TallyAccountCompareModal';

const STATUS_META = {
    match: { label: 'Match', cls: 'bg-emerald-50 text-emerald-700 border-emerald-200' },
    mismatch: { label: 'Mismatch', cls: 'bg-rose-50 text-rose-700 border-rose-200' },
    onlyTally: { label: 'Only in Tally', cls: 'bg-amber-50 text-amber-800 border-amber-200' },
    onlyApp: { label: 'Only in App', cls: 'bg-violet-50 text-violet-700 border-violet-200' },
};
const PAGE = 100;

const FILTERS = [
    { id: 'problems', label: 'Differences' },
    { id: 'mismatch', label: 'Mismatch' },
    { id: 'onlyTally', label: 'Only Tally' },
    { id: 'onlyApp', label: 'Only App' },
    { id: 'match', label: 'Match' },
    { id: 'all', label: 'All' },
];

const isProblem = (r) => r.status === 'mismatch' || ((r.status === 'onlyTally' || r.status === 'onlyApp') && !r.zero);

/**
 * "Compare" sub-tab of Tally Sync: one click → every account's FY balance in Tally vs the app.
 */
export default function TallyCompareView({
    connected, companyName, tallyUrl, fyOptions = [], selectedFYId, onSelectFY, currentUser, onDataChanged
}) {
    const fy = useMemo(() => fyOptions.find(f => f.id === selectedFYId) || null, [fyOptions, selectedFYId]);
    const [phase, setPhase] = useState('idle'); // idle | loading | done | error
    const [progress, setProgress] = useState('');
    const [error, setError] = useState('');
    const [result, setResult] = useState(null); // { rows, summary, fy, company, comparedAt }
    const [filter, setFilter] = useState('problems');
    const [search, setSearch] = useState('');
    const [visible, setVisible] = useState(PAGE);
    const [selectedKey, setSelectedKey] = useState(null);

    const canCompare = connected && !!companyName && !!fy && phase !== 'loading';

    const runCompare = async ({ force = false } = {}) => {
        if (!fy) return;
        setPhase('loading');
        setError('');
        setSelectedKey(null);
        try {
            setProgress('Reading account balances from Tally...');
            const tallyMap = await loadTallyBalances(companyName, tallyUrl, fy);
            setProgress(force ? 'Reading app balances from the server...' : 'Reading app balances...');
            const { accounts, fyByAccountId } = await loadAppBalances(fy, { force });
            const cmp = compareBalances(tallyMap, accounts, fyByAccountId);
            setResult({ ...cmp, fy, company: companyName, comparedAt: new Date() });
            setVisible(PAGE);
            setPhase('done');
        } catch (e) {
            setError(e.message || String(e));
            setPhase('error');
        } finally {
            setProgress('');
        }
    };

    const rows = useMemo(() => {
        if (!result) return [];
        const q = search.trim().toLowerCase();
        return result.rows.filter(r => {
            if (filter === 'problems' && !isProblem(r)) return false;
            if (filter !== 'problems' && filter !== 'all' && r.status !== filter) return false;
            if (q && !r.name.toLowerCase().includes(q) && !(r.group || '').toLowerCase().includes(q)) return false;
            return true;
        });
    }, [result, filter, search]);

    const counts = useMemo(() => {
        if (!result) return {};
        const s = result.summary;
        return {
            problems: s.mismatch + s.onlyTally + s.onlyApp,
            mismatch: s.mismatch,
            onlyTally: s.onlyTally + s.onlyTallyZero,
            onlyApp: s.onlyApp + s.onlyAppZero,
            match: s.match,
            all: result.rows.length,
        };
    }, [result]);

    const selectedRow = result && selectedKey ? result.rows.find(r => r.key === selectedKey) : null;

    const handleRowUpdated = (updated) => {
        setResult(prev => {
            if (!prev) return prev;
            const nextRows = prev.rows.map(r => (r.key === updated.key ? updated : r));
            const tallyCount = nextRows.filter(r => r.tally).length;
            const appCount = nextRows.filter(r => r.account).length;
            return { ...prev, rows: nextRows, summary: summarize(nextRows, tallyCount, appCount) };
        });
    };

    const s = result?.summary;
    const cards = s ? [
        { label: 'Tally accounts', value: s.tallyCount, cls: 'text-slate-900' },
        { label: 'App accounts', value: s.appCount, cls: 'text-slate-900' },
        { label: 'Balance match', value: s.match, cls: 'text-emerald-700', filter: 'match' },
        { label: 'Mismatch', value: s.mismatch, cls: 'text-rose-700', filter: 'mismatch' },
        { label: 'Only in Tally', value: s.onlyTally, sub: s.onlyTallyZero ? `+${s.onlyTallyZero} with zero balance` : '', cls: 'text-amber-700', filter: 'onlyTally' },
        { label: 'Only in App', value: s.onlyApp, sub: s.onlyAppZero ? `+${s.onlyAppZero} with zero balance` : '', cls: 'text-violet-700', filter: 'onlyApp' },
    ] : [];

    return (
        <div className="p-4 sm:p-6 space-y-4 max-w-7xl mx-auto">
            {/* Action bar */}
            <div className="bg-white rounded-2xl border border-slate-200/80 shadow-2xs p-4 flex flex-col sm:flex-row sm:items-center gap-3">
                <div className="flex items-center gap-3 flex-1 min-w-0">
                    <div className="p-2.5 bg-blue-50 rounded-xl shrink-0"><GitCompareArrows className="w-5 h-5 text-blue-700" /></div>
                    <div className="min-w-0">
                        <h3 className="text-sm font-extrabold text-slate-900">Compare with Tally</h3>
                        <p className="text-[11px] font-semibold text-slate-500">
                            Every account's opening & closing balance for the FY — Tally vs this app.
                        </p>
                    </div>
                </div>
                <div className="flex items-center gap-2 flex-wrap">
                    <select
                        value={selectedFYId || ''}
                        onChange={(e) => onSelectFY?.(e.target.value)}
                        disabled={phase === 'loading'}
                        className="text-xs font-bold bg-white border border-slate-200 rounded-xl px-2.5 py-2 text-slate-800 shadow-2xs focus:outline-none focus:ring-1 focus:ring-blue-500"
                    >
                        {fyOptions.length === 0 && <option value="">No FY</option>}
                        {fyOptions.map(f => <option key={f.id} value={f.id}>{f.name}</option>)}
                    </select>
                    <button
                        type="button"
                        onClick={() => runCompare()}
                        disabled={!canCompare}
                        className="flex items-center gap-1.5 px-4 py-2 bg-blue-600 hover:bg-blue-700 text-white rounded-xl text-xs font-extrabold shadow-xs disabled:opacity-50 cursor-pointer"
                    >
                        {phase === 'loading' ? <Loader2 className="w-4 h-4 animate-spin" /> : <GitCompareArrows className="w-4 h-4" />}
                        {result ? 'Compare Again' : 'Compare Now'}
                    </button>
                    {result && (
                        <button
                            type="button"
                            onClick={() => runCompare({ force: true })}
                            disabled={!canCompare}
                            title="Re-read app balances from the server (picks up changes made on other devices; uses Firestore reads)"
                            className="flex items-center gap-1.5 px-3 py-2 bg-white hover:bg-slate-50 text-slate-700 border border-slate-200 rounded-xl text-xs font-bold disabled:opacity-50 cursor-pointer"
                        >
                            <CloudDownload className="w-4 h-4" />
                            <span className="hidden sm:inline">Fresh from server</span>
                        </button>
                    )}
                </div>
            </div>

            {!connected && (
                <Notice tone="amber">Tally is not connected. Open TallyPrime — the app connects by itself — then press Compare Now.</Notice>
            )}
            {connected && !companyName && <Notice tone="amber">Open a company in Tally to compare.</Notice>}
            {!fy && <Notice tone="amber">Select a fiscal year to compare.</Notice>}

            {phase === 'loading' && (
                <div className="bg-white rounded-2xl border border-slate-200/80 p-10 flex flex-col items-center gap-2 text-sm font-semibold text-slate-500">
                    <Loader2 className="w-8 h-8 text-blue-600 animate-spin" />
                    {progress}
                </div>
            )}
            {phase === 'error' && <Notice tone="rose">{error}</Notice>}

            {phase !== 'loading' && result && (
                <>
                    <p className="text-[11px] font-semibold text-slate-500">
                        {result.company} · {result.fy.name} ({result.fy.startDate} → {result.fy.endDate}) · compared at {result.comparedAt.toLocaleTimeString()}
                    </p>

                    {/* Summary cards */}
                    <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2.5">
                        {cards.map(c => (
                            <button
                                key={c.label}
                                type="button"
                                disabled={!c.filter}
                                onClick={() => { if (c.filter) { setFilter(c.filter); setVisible(PAGE); } }}
                                className={`text-left bg-white rounded-2xl border p-3 shadow-2xs ${c.filter ? 'cursor-pointer hover:border-blue-300' : 'cursor-default'} ${c.filter && filter === c.filter ? 'border-blue-400 ring-1 ring-blue-200' : 'border-slate-200/80'}`}
                            >
                                <div className="text-[10px] font-extrabold uppercase tracking-wide text-slate-500">{c.label}</div>
                                <div className={`text-2xl font-black mt-0.5 ${c.cls}`}>{c.value}</div>
                                {c.sub && <div className="text-[10px] font-semibold text-slate-400">{c.sub}</div>}
                            </button>
                        ))}
                    </div>

                    {counts.problems === 0 ? (
                        <Notice tone="emerald" icon={CheckCircle2}>All account balances match Tally for {result.fy.name}.</Notice>
                    ) : (
                        <p className="text-xs font-semibold text-slate-600">
                            {counts.problems} account(s) differ · total difference {fmtBal(s.totalAbsDiff, { plain: true })}. Tap an account to see which vouchers differ and fix it.
                        </p>
                    )}

                    {/* Filters + search */}
                    <div className="flex flex-col sm:flex-row sm:items-center gap-2">
                        <div className="flex items-center gap-1.5 overflow-x-auto pb-0.5">
                            {FILTERS.map(f => (
                                <button key={f.id} type="button" onClick={() => { setFilter(f.id); setVisible(PAGE); }}
                                    className={`shrink-0 px-2.5 py-1.5 rounded-lg text-[11px] font-extrabold cursor-pointer ${filter === f.id ? 'bg-slate-900 text-white' : 'bg-white border border-slate-200 text-slate-600 hover:bg-slate-100'}`}>
                                    {f.label} <span className="opacity-60">{counts[f.id] ?? 0}</span>
                                </button>
                            ))}
                        </div>
                        <div className="relative sm:ml-auto sm:w-64">
                            <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
                            <input
                                value={search}
                                onChange={(e) => { setSearch(e.target.value); setVisible(PAGE); }}
                                placeholder="Search account or group"
                                className="w-full pl-8 pr-3 py-1.5 text-xs font-semibold bg-white border border-slate-200 rounded-lg focus:outline-none focus:ring-1 focus:ring-blue-500"
                            />
                        </div>
                    </div>

                    {/* Rows */}
                    {rows.length === 0 ? (
                        <p className="text-xs font-semibold text-slate-400 text-center py-8">No accounts in this view.</p>
                    ) : (
                        <div className="bg-white rounded-2xl border border-slate-200/80 shadow-2xs overflow-hidden">
                            <div className="hidden md:grid grid-cols-[minmax(0,1.6fr)_minmax(0,1fr)_minmax(0,1fr)_minmax(0,1fr)_110px_20px] gap-3 px-4 py-2.5 bg-slate-50 text-[10px] font-extrabold uppercase tracking-wide text-slate-500">
                                <span>Account</span><span className="text-right">Closing · Tally</span><span className="text-right">Closing · App</span><span className="text-right">Difference</span><span className="text-right">Status</span><span />
                            </div>
                            <div className="divide-y divide-slate-100">
                                {rows.slice(0, visible).map(r => <CompareRow key={r.key} row={r} onOpen={() => setSelectedKey(r.key)} />)}
                            </div>
                            {rows.length > visible && (
                                <button type="button" onClick={() => setVisible(v => v + PAGE)} className="w-full py-2.5 text-xs font-bold text-blue-700 bg-slate-50 hover:bg-slate-100 cursor-pointer">
                                    Show more ({rows.length - visible} left)
                                </button>
                            )}
                        </div>
                    )}
                </>
            )}

            {phase === 'idle' && !result && connected && companyName && fy && (
                <div className="bg-white rounded-2xl border border-dashed border-slate-300 p-8 text-center text-sm font-semibold text-slate-500">
                    Press <b className="text-slate-800">Compare Now</b> to check {fy.name} against {companyName}.
                </div>
            )}

            {selectedRow && result && (
                <TallyAccountCompareModal
                    row={selectedRow}
                    fy={result.fy}
                    companyName={result.company}
                    tallyUrl={tallyUrl}
                    currentUser={currentUser}
                    onClose={() => setSelectedKey(null)}
                    onRowUpdated={handleRowUpdated}
                    onDataChanged={onDataChanged}
                />
            )}
        </div>
    );
}

function CompareRow({ row, onOpen }) {
    const meta = STATUS_META[row.status];
    const diff = row.closingDiff;
    const openingNote = row.status === 'mismatch' && Math.abs(row.openingDiff) > 0.5;
    return (
        <button type="button" onClick={onOpen} className="w-full text-left px-4 py-2.5 hover:bg-blue-50/40 cursor-pointer md:grid md:grid-cols-[minmax(0,1.6fr)_minmax(0,1fr)_minmax(0,1fr)_minmax(0,1fr)_110px_20px] md:gap-3 md:items-center">
            <div className="flex items-start justify-between gap-2 md:block min-w-0">
                <div className="min-w-0">
                    <div className="text-sm font-bold text-slate-900 truncate">{row.name}</div>
                    <div className="text-[11px] font-semibold text-slate-400 truncate">
                        {row.group || '—'}{openingNote ? ' · opening differs' : ''}
                    </div>
                </div>
                <span className={`md:hidden shrink-0 inline-block px-1.5 py-0.5 rounded-md border text-[10px] font-extrabold ${meta.cls}`}>{meta.label}</span>
            </div>
            <div className="mt-1.5 md:mt-0 grid grid-cols-3 gap-2 md:contents text-[11px] md:text-xs">
                <div className="md:text-right font-mono text-slate-700"><span className="md:hidden block text-[10px] font-sans font-bold text-slate-400">Tally</span>{row.tally ? fmtBal(row.tally.closing) : '—'}</div>
                <div className="md:text-right font-mono text-slate-700"><span className="md:hidden block text-[10px] font-sans font-bold text-slate-400">App</span>{row.account ? fmtBal(row.app.closing) : '—'}</div>
                <div className={`text-right font-mono font-bold ${Math.abs(diff) > 0.5 ? 'text-rose-700' : 'text-slate-400'}`}><span className="md:hidden block text-[10px] font-sans font-bold text-slate-400">Difference</span>{fmtBal(diff, { plain: true })}</div>
            </div>
            <span className="hidden md:block text-right">
                <span className={`inline-block px-1.5 py-0.5 rounded-md border text-[10px] font-extrabold ${meta.cls}`}>{meta.label}</span>
            </span>
            <ChevronRight className="hidden md:block w-4 h-4 text-slate-300" />
        </button>
    );
}

function Notice({ tone, icon: Icon = AlertTriangle, children }) {
    const cls = {
        amber: 'text-amber-800 bg-amber-50 border-amber-200',
        rose: 'text-rose-700 bg-rose-50 border-rose-200',
        emerald: 'text-emerald-700 bg-emerald-50 border-emerald-200',
    }[tone];
    return (
        <div className={`flex items-start gap-2 text-xs font-bold border rounded-xl px-3 py-2.5 ${cls}`}>
            <Icon className="w-4 h-4 mt-0.5 shrink-0" />
            <span>{children}</span>
        </div>
    );
}
