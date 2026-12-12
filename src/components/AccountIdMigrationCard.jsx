import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Fingerprint, Loader2, CheckCircle2, AlertTriangle, Link2, Square, Copy } from 'lucide-react';
import { fetchLedgerMasters } from '../utils/tallyService';
import {
    loadMigrationState, countVouchers, linkTallyGuids, runVoucherUpgrade, DEFAULT_DAILY_WRITES,
    findDuplicateAccounts, mergeDuplicateAccounts, markFreshStart,
} from '../utils/accountIdMigration';

const fmtWhen = (iso) => (iso
    ? new Date(iso).toLocaleString('en-IN', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', hour12: true })
    : '');

/**
 * One-time upgrade to account ids (ACCOUNT_ID_PLAN.md, Phase 3):
 * 1. link app accounts to Tally ledger GUIDs, 2. give every saved voucher entry its accountId.
 */
export default function AccountIdMigrationCard({ connected, companyName, tallyUrl }) {
    const [state, setState] = useState(null);
    const [total, setTotal] = useState(null);
    const [busy, setBusy] = useState('');          // '' | 'link' | 'vouchers'
    const [progress, setProgress] = useState('');
    const [linkResult, setLinkResult] = useState(null);
    const [error, setError] = useState('');
    const stopRef = useRef(false);
    const [dups, setDups] = useState(null);       // null = not checked yet
    const [mergeResult, setMergeResult] = useState(null);

    const refresh = useCallback(async () => {
        try {
            const [s, n] = await Promise.all([loadMigrationState(), countVouchers()]);
            // A fresh database (no vouchers yet, never upgraded): everything saved from now on
            // carries account ids, so there is nothing to upgrade — note it once and hide the card
            if (!s && n === 0) {
                setState(await markFreshStart());
                setTotal(0);
                return;
            }
            setState(s);
            setTotal(n);
        } catch (e) {
            setError(e.message || String(e));
        }
    }, []);
    useEffect(() => { refresh(); }, [refresh]);

    const canLink = connected && Boolean(companyName);

    const doLink = async () => {
        setBusy('link'); setError(''); setLinkResult(null);
        try {
            setProgress('Reading ledgers from Tally...');
            const ledgers = await fetchLedgerMasters(companyName, tallyUrl);
            const r = await linkTallyGuids(ledgers, { onProgress: setProgress });
            setLinkResult(r);
            await refresh();
        } catch (e) {
            setError(e.message || String(e));
        } finally {
            setBusy(''); setProgress('');
        }
    };

    const doVouchers = async () => {
        const left = Math.max(0, (total || 0) - (state?.scanned || 0));
        const days = Math.max(1, Math.ceil(left / DEFAULT_DAILY_WRITES));
        const ok = window.confirm(
            `Upgrade ${left.toLocaleString('en-IN')} vouchers?\n\n`
            + `• Up to ${left.toLocaleString('en-IN')} Firebase writes, only once (about ${days} day${days > 1 ? 's' : ''} at ${DEFAULT_DAILY_WRITES.toLocaleString('en-IN')} a day).\n`
            + '• Only account ids are added — amounts and names stay the same.\n'
            + '• If it stops (daily limit, tab closed), press the button again to continue.\n'
            + '• Do not run Tally sync on another device until it finishes.',
        );
        if (!ok) return;
        stopRef.current = false;
        setBusy('vouchers'); setError('');
        try {
            const s = await runVoucherUpgrade({ onProgress: setProgress, shouldStop: () => stopRef.current });
            setState(s);
        } catch (e) {
            setError(e.message || String(e));
            await refresh();
        } finally {
            setBusy(''); setProgress('');
        }
    };

    const findDups = async () => {
        setBusy('dups'); setError(''); setMergeResult(null);
        try {
            setProgress('Looking for accounts saved more than once...');
            setDups(await findDuplicateAccounts());
        } catch (e) {
            setError(e.message || String(e));
        } finally {
            setBusy(''); setProgress('');
        }
    };

    const mergeDups = async () => {
        const docs = dups.reduce((n, g) => n + g.dupIds.length, 0);
        const differing = dups.filter(g => g.fys.some(f => f.differs)).length;
        const ok = window.confirm(
            `Merge ${dups.length} account${dups.length > 1 ? 's' : ''} and delete ${docs} duplicate doc${docs > 1 ? 's' : ''}?\n\n`
            + '• Vouchers, follow-ups and hidden-account lists are moved to the kept account first.\n'
            + '• The kept account keeps its own FY balances; an FY only a duplicate had is copied over.\n'
            + (differing ? `• ${differing} of them have different balances on their copies — check those in Compare afterwards.\n` : '')
            + '• The duplicate docs are deleted permanently. This cannot be undone.',
        );
        if (!ok) return;
        setBusy('merge'); setError('');
        try {
            const r = await mergeDuplicateAccounts(dups, { onProgress: setProgress });
            setMergeResult(r);
            setDups([]);
        } catch (e) {
            setError(`${e.message || e} — press Find again and merge again; it continues safely.`);
        } finally {
            setBusy(''); setProgress('');
        }
    };

    const done = Boolean(state?.done);
    const scanned = state?.scanned || 0;
    const pct = total ? Math.min(100, Math.round((scanned / total) * 100)) : 0;
    const unresolved = Object.entries(state?.unresolved || {}).sort((a, b) => b[1] - a[1]);

    // Fresh database: nothing saved before account ids existed — no card
    if (state?.freshStart) return null;

    return (
        <div className="bg-white border border-slate-200 rounded-2xl p-4 space-y-3">
            <div className="flex items-start gap-3">
                <div className="w-9 h-9 rounded-xl bg-violet-50 text-violet-700 flex items-center justify-center shrink-0">
                    <Fingerprint className="w-5 h-5" />
                </div>
                <div className="min-w-0">
                    <h3 className="text-sm font-extrabold text-slate-900">Account ID upgrade (one time)</h3>
                    <p className="text-xs text-slate-500 font-medium">
                        Links every account to its Tally ledger and every voucher entry to its account, so renaming a ledger in Tally later costs one write instead of one per voucher.
                    </p>
                </div>
            </div>

            {/* Step 1 */}
            <div className="flex flex-wrap items-center justify-between gap-2 border border-slate-100 rounded-xl px-3 py-2">
                <div className="text-xs">
                    <p className="font-bold text-slate-800">1. Link accounts with Tally</p>
                    <p className="text-slate-500 font-medium">
                        {state?.guidsLinkedAt
                            ? `${state.guidsLinked} accounts linked · ${fmtWhen(state.guidsLinkedAt)}`
                            : 'Saves each Tally ledger\'s ID on its account (one write per account).'}
                    </p>
                </div>
                <button
                    type="button"
                    onClick={doLink}
                    disabled={!canLink || Boolean(busy)}
                    title={canLink ? '' : 'Needs Tally open with the company loaded'}
                    className="flex items-center gap-1.5 px-3 py-2 bg-white hover:bg-slate-50 text-slate-700 border border-slate-200 rounded-xl text-xs font-bold disabled:opacity-50 cursor-pointer"
                >
                    {busy === 'link' ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Link2 className="w-3.5 h-3.5" />}
                    {state?.guidsLinkedAt ? 'Link again' : 'Link now'}
                </button>
            </div>
            {linkResult && (
                <p className="text-xs font-semibold text-slate-600">
                    {linkResult.linked} newly linked, {linkResult.already} already linked.
                    {linkResult.notInApp.length > 0 && ` ${linkResult.notInApp.length} Tally ledgers have no account here yet (the next sync creates the ones with a balance): ${linkResult.notInApp.slice(0, 5).join(', ')}${linkResult.notInApp.length > 5 ? '…' : ''}.`}
                </p>
            )}

            {/* Step 2 */}
            <div className="flex flex-wrap items-center justify-between gap-2 border border-slate-100 rounded-xl px-3 py-2">
                <div className="text-xs min-w-0">
                    <p className="font-bold text-slate-800">2. Upgrade saved vouchers</p>
                    <p className="text-slate-500 font-medium">
                        {done
                            ? `Done · ${state.updated.toLocaleString('en-IN')} vouchers updated · ${fmtWhen(state.doneAt)}`
                            : total === null
                                ? 'Counting vouchers...'
                                : scanned > 0
                                    ? `${scanned.toLocaleString('en-IN')} of ${total.toLocaleString('en-IN')} checked (${pct}%) · ${state.updated.toLocaleString('en-IN')} updated`
                                    : `${total.toLocaleString('en-IN')} vouchers · works without Tally`}
                    </p>
                </div>
                {!done && (busy === 'vouchers' ? (
                    <button
                        type="button"
                        onClick={() => { stopRef.current = true; setProgress('Stopping after this page...'); }}
                        className="flex items-center gap-1.5 px-3 py-2 bg-white hover:bg-slate-50 text-rose-700 border border-rose-200 rounded-xl text-xs font-bold cursor-pointer"
                    >
                        <Square className="w-3.5 h-3.5" /> Stop
                    </button>
                ) : (
                    <button
                        type="button"
                        onClick={doVouchers}
                        disabled={Boolean(busy) || total === null}
                        className="px-3 py-2 bg-violet-600 hover:bg-violet-700 text-white rounded-xl text-xs font-bold disabled:opacity-50 cursor-pointer"
                    >
                        {scanned > 0 ? 'Continue' : 'Start upgrade'}
                    </button>
                ))}
            </div>

            {/* Step 3 */}
            <div className="flex flex-wrap items-center justify-between gap-2 border border-slate-100 rounded-xl px-3 py-2">
                <div className="text-xs min-w-0">
                    <p className="font-bold text-slate-800">3. Merge duplicate accounts</p>
                    <p className="text-slate-500 font-medium">
                        {dups === null
                            ? 'Same account name saved as more than one doc (works without Tally).'
                            : dups.length === 0
                                ? 'No duplicates — every account name has one doc.'
                                : `${dups.length} account name${dups.length > 1 ? 's have' : ' has'} more than one doc.`}
                    </p>
                </div>
                <div className="flex gap-2">
                    <button
                        type="button"
                        onClick={findDups}
                        disabled={Boolean(busy)}
                        className="flex items-center gap-1.5 px-3 py-2 bg-white hover:bg-slate-50 text-slate-700 border border-slate-200 rounded-xl text-xs font-bold disabled:opacity-50 cursor-pointer"
                    >
                        {busy === 'dups' ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Copy className="w-3.5 h-3.5" />}
                        {dups === null ? 'Find' : 'Find again'}
                    </button>
                    {dups?.length > 0 && (
                        <button
                            type="button"
                            onClick={mergeDups}
                            disabled={Boolean(busy)}
                            className="px-3 py-2 bg-violet-600 hover:bg-violet-700 text-white rounded-xl text-xs font-bold disabled:opacity-50 cursor-pointer"
                        >
                            Merge {dups.length}
                        </button>
                    )}
                </div>
            </div>
            {dups?.length > 0 && (
                <ul className="text-xs font-semibold text-slate-600 space-y-1 max-h-48 overflow-y-auto">
                    {dups.map(g => (
                        <li key={g.key} className="flex flex-wrap gap-x-2">
                            <span className="text-slate-800">{g.name}</span>
                            <span>· {g.dupIds.length + 1} docs</span>
                            {g.fys.some(f => f.differs) && (
                                <span className="text-amber-700">
                                    · balances differ in {g.fys.filter(f => f.differs).map(f => f.fyName).join(', ')}
                                </span>
                            )}
                        </li>
                    ))}
                </ul>
            )}
            {mergeResult && (
                <p className="flex items-center gap-2 text-xs font-semibold text-emerald-700">
                    <CheckCircle2 className="w-4 h-4" />
                    Merged {mergeResult.merged} accounts: {mergeResult.deletedDocs} duplicate docs deleted, {mergeResult.vouchers} vouchers, {mergeResult.followUps} follow-ups and {mergeResult.users} users updated.
                </p>
            )}

            {busy && (
                <div className="flex items-center gap-2 text-xs font-semibold text-slate-600">
                    <Loader2 className="w-4 h-4 animate-spin text-violet-600" /> {progress || 'Working...'}
                </div>
            )}

            {!busy && state?.stoppedFor === 'limit' && !done && (
                <p className="flex items-start gap-2 text-xs font-semibold text-amber-800 bg-amber-50 border border-amber-200 rounded-xl px-3 py-2">
                    <AlertTriangle className="w-4 h-4 shrink-0" /> Today&apos;s write limit reached ({DEFAULT_DAILY_WRITES.toLocaleString('en-IN')}). Press Continue tomorrow — it picks up where it stopped.
                </p>
            )}

            {done && (state.legacy > 0 || unresolved.length > 0) && (
                <div className="text-xs font-semibold text-slate-600 space-y-1">
                    {state.legacy > 0 && <p>{state.legacy.toLocaleString('en-IN')} old two-line vouchers were left as they are (they still match by account name).</p>}
                    {unresolved.length > 0 && (
                        <p>
                            Names with no account here (left by name): {unresolved.slice(0, 6).map(([n, c]) => `${n} (${c})`).join(', ')}{unresolved.length > 6 ? '…' : ''}
                        </p>
                    )}
                </div>
            )}
            {done && state.legacy === 0 && unresolved.length === 0 && (
                <p className="flex items-center gap-2 text-xs font-semibold text-emerald-700">
                    <CheckCircle2 className="w-4 h-4" /> Every voucher entry now points at its account.
                </p>
            )}

            {error && (
                <p className="flex items-start gap-2 text-xs font-semibold text-rose-700 bg-rose-50 border border-rose-200 rounded-xl px-3 py-2">
                    <AlertTriangle className="w-4 h-4 shrink-0" /> {error}
                </p>
            )}
        </div>
    );
}
