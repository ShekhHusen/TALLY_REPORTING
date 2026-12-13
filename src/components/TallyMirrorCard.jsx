import React, { useCallback, useEffect, useRef, useState } from 'react';
import { RefreshCw, Loader2, CheckCircle2, AlertTriangle, Lock, GitCompareArrows, ShieldCheck } from 'lucide-react';
import { doc, getDoc } from 'firebase/firestore';
import { db } from '../firebase';
import { planMirror, applyMirror } from '../utils/tallyMirror';
import { isAccountMigrationRunning } from '../utils/accountIdMigration';

const AUTO_EVERY_MS = 30 * 60 * 1000;
const AUTO_MIN_GAP_MS = 25 * 60 * 1000; // another device may have just run it

const fmtDay = (iso) => {
    const d = new Date(`${iso}T00:00:00`);
    return Number.isNaN(d.getTime()) ? (iso || '—') : d.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' });
};

const fmtWhen = (iso) => {
    if (!iso) return '—';
    try {
        return new Date(iso).toLocaleString('en-IN', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', hour12: true });
    } catch { return iso; }
};

/**
 * Tally → Firebase mirror for the selected FY: "Sync now", first-run preview + confirm,
 * and an automatic run every 30 minutes while Tally is connected.
 */
export default function TallyMirrorCard({ connected, companyName, tallyUrl, fy, fyOptions = [], onSelectFY, currentUser, onDataChanged, onOpenCompare }) {
    const [status, setStatus] = useState(null);       // syncIndex {fy}_status doc
    const [phase, setPhase] = useState('idle');        // idle | planning | preview | applying | done | error
    const [progress, setProgress] = useState('');
    const [plan, setPlan] = useState(null);
    const [report, setReport] = useState(null);
    const [error, setError] = useState('');
    const busyRef = useRef(false);

    const locked = Boolean(fy?.locked);
    const ready = connected && Boolean(companyName) && Boolean(fy) && !locked;

    const loadStatus = useCallback(async () => {
        if (!fy) return null;
        try {
            const snap = await getDoc(doc(db, 'syncIndex', `${fy.id}_status`));
            const s = snap.exists() ? snap.data() : null;
            setStatus(s);
            return s;
        } catch {
            return null;
        }
    }, [fy]);

    // (the parent remounts this card per FY via `key`, so state starts fresh for each FY)
    useEffect(() => { loadStatus(); }, [loadStatus]);

    const apply = useCallback(async (p) => {
        busyRef.current = true;
        setPhase('applying');
        try {
            const r = await applyMirror(p, { currentUser, onProgress: setProgress });
            setReport(r);
            setPlan(null);
            setPhase('done');
            await loadStatus();
            if (r.newCount || r.updatedCount || r.removedCount || r.balancesWritten) onDataChanged?.();
        } catch (e) {
            setError(e.message || String(e));
            setPhase('error');
        } finally {
            busyRef.current = false;
        }
    }, [currentUser, loadStatus, onDataChanged]);

    /**
     * @param {{ auto?: boolean, full?: boolean }} opts auto runs never write when a confirm is needed;
     *   full re-checks every Firebase voucher of the FY (like the first run)
     */
    const run = useCallback(async ({ auto = false, full = false } = {}) => {
        if (busyRef.current || !ready) return;
        if (isAccountMigrationRunning()) {
            if (!auto) { setError('The account ID upgrade is running — sync again when it finishes.'); setPhase('error'); }
            return;
        }
        busyRef.current = true;
        setError(''); setReport(null);
        setPhase('planning');
        try {
            const p = await planMirror({ companyName, tallyUrl, fy, full, onProgress: setProgress });
            const s = p.summary;
            // First run, a different company than last time, nothing in Tally for these dates, or an
            // unusually large removal: show the numbers and wait for a confirm
            const needsConfirm = s.bootstrap || s.previousCompany || s.tallyCount === 0 || s.toRemove > Math.max(50, s.tallyCount * 0.05);
            if (needsConfirm) {
                if (auto) { setPhase('idle'); return; }
                setPlan(p);
                setPhase('preview');
                return;
            }
            await apply(p);
        } catch (e) {
            setError(e.message || String(e));
            setPhase('error');
        } finally {
            busyRef.current = false;
        }
    }, [ready, companyName, tallyUrl, fy, apply]);

    // Automatic: once when Tally comes online (if nobody ran it recently), then every 30 min
    useEffect(() => {
        if (!ready || !status?.bootstrapped) return undefined;
        const maybeRun = async () => {
            const s = await loadStatus();
            const last = s?.lastRunAt ? Date.parse(s.lastRunAt) : 0;
            // The account-id upgrade rewrites vouchers — don't sync over it
            if (isAccountMigrationRunning()) return;
            if (Date.now() - last >= AUTO_MIN_GAP_MS) run({ auto: true });
        };
        maybeRun();
        const id = setInterval(maybeRun, AUTO_EVERY_MS);
        return () => clearInterval(id);
    }, [ready, status?.bootstrapped, loadStatus, run]);

    const busy = phase === 'planning' || phase === 'applying';
    const last = status?.lastResult;
    const mismatched = (report?.mismatched || status?.mismatched || []);
    const renameConflicts = report?.renameConflicts || status?.renameConflicts || [];

    return (
        <div className="bg-white rounded-2xl border border-slate-200/80 shadow-2xs p-4 space-y-3">
            <div className="flex flex-col sm:flex-row sm:items-center gap-3">
                <div className="flex items-center gap-3 flex-1 min-w-0">
                    <div className="p-2.5 bg-emerald-50 rounded-xl shrink-0"><ShieldCheck className="w-5 h-5 text-emerald-700" /></div>
                    <div className="min-w-0">
                        <h3 className="text-sm font-extrabold text-slate-900">Tally Mirror Sync {fy ? `· ${fy.name}` : ''}</h3>
                        <p className="text-[11px] font-semibold text-slate-500">
                            Keeps Firebase identical to Tally — sends only new or changed vouchers, and removes vouchers deleted or cancelled in Tally.
                        </p>
                        {fy && (
                            <p className="text-[11px] font-bold text-slate-800 mt-0.5">
                                Syncs {fmtDay(fy.startDate)} → {fmtDay(fy.endDate)}{companyName && connected ? ` from ${companyName}` : ''}
                            </p>
                        )}
                        <p className="text-[11px] font-bold text-slate-600 mt-0.5">
                            Last sync: {fmtWhen(status?.lastRunAt)}
                            {last && ` · ${last.newCount} new, ${last.updatedCount} updated, ${last.removedCount} removed`}
                            {status?.bootstrapped && ready && ' · auto every 30 min'}
                        </p>
                    </div>
                </div>
                <div className="flex items-center gap-2 flex-wrap shrink-0">
                {/* Locked while working: changing the FY remounts this card */}
                <select
                    value={fy?.id || ''}
                    onChange={(e) => onSelectFY?.(e.target.value)}
                    disabled={busy || phase === 'preview'}
                    aria-label="Fiscal year to sync"
                    className="text-xs font-bold bg-white border border-slate-200 rounded-xl px-2.5 py-2 text-slate-800 shadow-2xs focus:outline-none focus:ring-1 focus:ring-emerald-500 disabled:opacity-50"
                >
                    {fyOptions.length === 0 && <option value="">No FY</option>}
                    {fyOptions.map(f => <option key={f.id} value={f.id}>{f.name}{f.locked ? ' (locked)' : ''}</option>)}
                </select>
                {status?.bootstrapped && (
                    <button
                        type="button"
                        onClick={() => run({ full: true })}
                        disabled={!ready || busy || phase === 'preview'}
                        title="Don't rely on the index — check every Firebase voucher of this FY against Tally (like the first run). Uses more reads."
                        className="px-3 py-2 bg-white hover:bg-slate-50 text-slate-700 border border-slate-200 rounded-xl text-xs font-bold disabled:opacity-50 cursor-pointer"
                    >
                        Full check
                    </button>
                )}
                <button
                    type="button"
                    onClick={() => run()}
                    disabled={!ready || busy || phase === 'preview'}
                    className="flex items-center justify-center gap-1.5 px-4 py-2 bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl text-xs font-extrabold shadow-xs disabled:opacity-50 cursor-pointer"
                >
                    {busy ? <Loader2 className="w-4 h-4 animate-spin" /> : <RefreshCw className="w-4 h-4" />}
                    Sync now
                </button>
                </div>
            </div>

            {locked && (
                <Note tone="slate" icon={Lock}>This FY is locked (Settings → Fiscal Years). Its data is read from Firebase only and is not synced.</Note>
            )}
            {!locked && !connected && <Note tone="amber">Tally is not connected — sync will work once Tally is open. Existing data is still shown from Firebase.</Note>}
            {!locked && connected && !companyName && <Note tone="amber">Open a company in Tally.</Note>}

            {busy && (
                <div className="flex items-center gap-2 text-xs font-semibold text-slate-600">
                    <Loader2 className="w-4 h-4 animate-spin text-emerald-600" /> {progress || 'Working...'}
                </div>
            )}

            {phase === 'preview' && plan && (
                <div className="rounded-xl border border-amber-300 bg-amber-50 p-3 space-y-2 text-xs">
                    <p className="font-extrabold text-amber-900">
                        {plan.summary.bootstrap
                            ? (status?.bootstrapped ? 'Full check — review what will happen:' : 'First sync — review what will happen:')
                            : plan.summary.toRemove > 0 ? 'Vouchers will be removed — review first:' : 'Review before syncing:'}
                    </p>
                    <p className="text-amber-900 font-semibold">
                        {plan.fy.name}: {fmtDay(plan.fy.startDate)} → {fmtDay(plan.fy.endDate)}, from {plan.companyName}
                    </p>
                    {plan.summary.previousCompany && (
                        <p className="text-rose-700 font-extrabold">
                            This FY was last synced from {plan.summary.previousCompany}. Confirm only if {plan.companyName} is the right company for it.
                        </p>
                    )}
                    {plan.summary.tallyCount === 0 && (
                        <p className="text-rose-700 font-extrabold">
                            {plan.companyName} has no vouchers in these dates — probably the wrong company for this FY. Cancel and choose the right one in Configure.
                        </p>
                    )}
                    <ul className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                        <Stat label="Vouchers in Tally" value={plan.summary.tallyCount} />
                        {plan.summary.bootstrap && <Stat label="In Firebase (this FY)" value={plan.summary.firebaseCount} />}
                        <Stat label={plan.summary.bootstrap ? 'To check against Tally' : 'New / changed'} value={plan.summary.toFetch} />
                        <Stat label="Will be removed" value={plan.summary.toRemove} tone="rose" />
                    </ul>
                    {plan.summary.toRemoveNoGuid > 0 && (
                        <p className="text-amber-900 font-semibold">
                            {plan.summary.toRemoveNoGuid} of these have no Tally GUID (old Excel imports) and were not found in Tally.
                        </p>
                    )}
                    {plan.summary.bootstrap && plan.summary.manualCount > 0 && (
                        <p className="text-amber-900 font-semibold">{plan.summary.manualCount} entries were typed in the app — they will not be touched.</p>
                    )}
                    <p className="text-amber-800">
                        After you confirm: vouchers that differ from Tally are updated, vouchers not in Tally are removed, and every account's opening/closing comes from Tally.
                        {plan.summary.bootstrap && ' The whole FY is read from Tally for this check — it can take a few minutes.'}
                    </p>
                    <div className="flex gap-2">
                        <button type="button" onClick={() => apply(plan)} className="px-3.5 py-1.5 bg-emerald-600 hover:bg-emerald-700 text-white rounded-lg font-extrabold cursor-pointer">
                            Confirm — Sync
                        </button>
                        <button type="button" onClick={() => { setPlan(null); setPhase('idle'); }} className="px-3.5 py-1.5 bg-white border border-slate-200 rounded-lg font-bold text-slate-700 cursor-pointer">
                            Cancel
                        </button>
                    </div>
                </div>
            )}

            {phase === 'done' && report && (
                <Note tone="emerald" icon={CheckCircle2}>
                    Sync complete: {report.newCount} new, {report.updatedCount} updated, {report.removedCount} removed, {report.unchangedCount} unchanged.
                    {report.balancesWritten > 0 && ` ${report.balancesWritten} balances updated.`}
                    {report.newAccountNames.length > 0 && ` New accounts: ${report.newAccountNames.slice(0, 5).join(', ')}${report.newAccountNames.length > 5 ? '…' : ''}.`}
                    {report.renamed?.length > 0 && ` Renamed (as in Tally): ${report.renamed.map(r => `${r.from} → ${r.to}`).join(', ')}.`}
                    {report.detailsUpdated?.length > 0 && ` Details updated from Tally: ${report.detailsUpdated.slice(0, 5).map(d => `${d.name} (${d.fields.join(', ')})`).join(', ')}${report.detailsUpdated.length > 5 ? ` and ${report.detailsUpdated.length - 5} more` : ''}.`}
                </Note>
            )}

            {phase === 'error' && <Note tone="rose" icon={AlertTriangle}>Sync failed: {error}</Note>}

            {renameConflicts.length > 0 && phase !== 'preview' && (
                <Note tone="amber" icon={AlertTriangle}>
                    Renamed in Tally, but the new name is already a separate account here, so they were not merged:{' '}
                    {renameConflicts.map(r => `${r.from} → ${r.to}`).join(', ')}. Delete or rename the extra account that has the new name (after moving anything you need from it); the next sync then renames the old account and keeps its history.
                </Note>
            )}

            {mismatched.length > 0 && phase !== 'preview' && (
                <div className="rounded-xl border border-rose-200 bg-rose-50 p-3 text-xs space-y-1.5">
                    <p className="font-extrabold text-rose-800">
                        {mismatched.length} accounts don't match Tally (usually entries typed in the app, or a different account name).
                    </p>
                    <p className="text-rose-700 font-semibold break-words">{mismatched.slice(0, 8).join(', ')}{mismatched.length > 8 ? ` +${mismatched.length - 8}` : ''}</p>
                    {onOpenCompare && (
                        <button type="button" onClick={onOpenCompare} className="flex items-center gap-1.5 px-3 py-1.5 bg-white border border-rose-200 rounded-lg font-bold text-rose-800 cursor-pointer">
                            <GitCompareArrows className="w-3.5 h-3.5" /> Open in Compare tab
                        </button>
                    )}
                </div>
            )}
        </div>
    );
}

function Stat({ label, value, tone }) {
    return (
        <li className="bg-white rounded-lg border border-amber-200 px-2.5 py-1.5">
            <div className="text-[10px] font-bold text-slate-500 uppercase">{label}</div>
            <div className={`text-sm font-black ${tone === 'rose' ? 'text-rose-700' : 'text-slate-900'}`}>{value ?? '—'}</div>
        </li>
    );
}

const TONES = {
    amber: 'bg-amber-50 border-amber-200 text-amber-800',
    rose: 'bg-rose-50 border-rose-200 text-rose-700',
    emerald: 'bg-emerald-50 border-emerald-200 text-emerald-800',
    slate: 'bg-slate-50 border-slate-200 text-slate-700',
};

function Note({ tone = 'amber', icon: Icon = AlertTriangle, children }) {
    return (
        <div className={`flex items-start gap-2 text-xs font-semibold border rounded-xl px-3 py-2 ${TONES[tone]}`}>
            <Icon className="w-4 h-4 mt-0.5 shrink-0" />
            <div>{children}</div>
        </div>
    );
}
