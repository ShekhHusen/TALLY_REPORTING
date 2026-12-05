import React, { useEffect } from 'react';
import { X, Calendar, FileText, Download, SlidersHorizontal } from 'lucide-react';
import { DATE_PRESETS, getPresetRange, getPresetLabel, formatRangeLabel } from '../utils/datePresets';

/** Segmented Today / Yesterday / This Week / This Month / All control (desktop & tablet). */
export function DatePresetTabs({ value, onChange, className = '' }) {
    return (
        <div className={`items-center bg-slate-100 p-0.5 rounded-lg border border-slate-200/80 shrink-0 ${className}`} role="group" aria-label="Date range">
            {DATE_PRESETS.map(p => (
                <button
                    key={p.id}
                    type="button"
                    onClick={() => onChange(p.id)}
                    aria-pressed={value === p.id}
                    title={p.id === 'all' ? 'All transactions of the selected FY' : formatRangeLabel(getPresetRange(p.id))}
                    className={`px-2.5 py-1.5 rounded-md text-xs font-bold transition-all cursor-pointer whitespace-nowrap ${
                        value === p.id ? 'bg-white text-indigo-700 shadow-xs' : 'text-slate-600 hover:text-slate-900'
                    }`}
                >
                    {p.label}
                </button>
            ))}
        </div>
    );
}

/** Voucher type dropdown (desktop & tablet). */
export function VoucherTypeSelect({ voucherTypes, value, onChange, className = '' }) {
    if (!voucherTypes.length) return null;
    return (
        <select
            value={value}
            onChange={(e) => onChange(e.target.value)}
            aria-label="Voucher type"
            className={`px-2.5 py-1.5 bg-slate-100 border border-slate-200/80 rounded-lg text-xs font-bold text-slate-700 focus:outline-none focus:ring-2 focus:ring-indigo-500/20 cursor-pointer shrink-0 ${className}`}
        >
            <option value="all">All Types</option>
            {voucherTypes.map(vt => <option key={vt} value={vt}>{vt}</option>)}
        </select>
    );
}

/** Thin strip above the statement table: active range, txn count, "Show All". */
export function DateRangeStrip({ preset, range, fallbackLabel, count, loading, onShowAll, voucherType = 'all' }) {
    const filtered = voucherType && voucherType !== 'all';
    return (
        <div className="sticky left-0 flex items-center justify-between gap-2 px-4 sm:px-6 py-2 bg-indigo-50/60 border-b border-indigo-100 text-xs">
            <div className="flex items-center gap-1.5 min-w-0 text-slate-600">
                <Calendar className="w-3.5 h-3.5 text-indigo-600 shrink-0" />
                <span className="font-bold text-indigo-700 shrink-0">{getPresetLabel(preset)}</span>
                {filtered && (
                    <span className="shrink-0 px-1.5 py-0.5 rounded bg-indigo-100 text-indigo-700 font-bold">{voucherType}</span>
                )}
                <span className="truncate">
                    {range ? formatRangeLabel(range) : fallbackLabel}
                    {!loading && <> · {count} txn{count === 1 ? '' : 's'}</>}
                </span>
            </div>
            {(preset !== 'all' || filtered) && (
                <button type="button" onClick={onShowAll} className="shrink-0 font-bold text-indigo-600 hover:text-indigo-800 cursor-pointer">
                    Show All
                </button>
            )}
        </div>
    );
}

/**
 * Mobile bottom sheet holding the statement actions: reports, date range,
 * full details and PDF/Excel export.
 *
 * reports: [{ id, label, Icon, active, onClick }] (empty/omitted = section hidden)
 * showStatementOptions: show the date range + full details sections
 */
export function StatementOptionsSheet({
    open,
    onClose,
    reports = [],
    showStatementOptions = true,
    datePreset,
    onDatePresetChange,
    rangeFallbackLabel = '',
    voucherTypes = [],
    voucherType = 'all',
    onVoucherTypeChange,
    showFullDetails,
    onShowFullDetailsChange,
    onExportPDF,
    onExportExcel,
}) {
    useEffect(() => {
        if (!open) return undefined;
        const onKey = (e) => { if (e.key === 'Escape') onClose(); };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
    }, [open, onClose]);

    if (!open) return null;
    const range = getPresetRange(datePreset);

    return (
        <div className="md:hidden fixed inset-0 z-[60] flex items-end bg-black/40" onClick={onClose}>
            <div
                role="dialog"
                aria-modal="true"
                aria-label="Statement options"
                className="w-full max-h-[85vh] flex flex-col bg-white rounded-t-2xl shadow-2xl"
                onClick={(e) => e.stopPropagation()}
            >
                <div className="flex items-center justify-between px-4 py-3 border-b border-slate-100 shrink-0">
                    <span className="text-sm font-black text-slate-900">Options</span>
                    <button
                        type="button"
                        onClick={onClose}
                        className="flex items-center justify-center w-8 h-8 rounded-full bg-slate-100 text-slate-600 cursor-pointer"
                        aria-label="Close options"
                    >
                        <X className="w-4 h-4" strokeWidth={2.5} />
                    </button>
                </div>

                <div className="flex-1 overflow-y-auto px-4 py-3 space-y-4">
                    {reports.length > 0 && (
                        <section>
                            <div className="text-[11px] font-bold text-slate-500 uppercase tracking-wider mb-2">Reports</div>
                            <div className="grid grid-cols-2 gap-2">
                                {reports.map(({ id, label, Icon, active, onClick }) => (
                                    <button
                                        key={id}
                                        type="button"
                                        onClick={onClick}
                                        aria-pressed={Boolean(active)}
                                        className={`flex items-center gap-2 px-3 py-2.5 rounded-lg text-sm font-bold border transition-colors cursor-pointer ${
                                            active ? 'bg-indigo-600 border-indigo-600 text-white' : 'bg-white border-slate-200 text-slate-700'
                                        }`}
                                    >
                                        {Icon && <Icon className="w-4 h-4 shrink-0" />}
                                        <span className="truncate">{label}</span>
                                    </button>
                                ))}
                            </div>
                        </section>
                    )}

                    {showStatementOptions && (
                        <section>
                            <div className="text-[11px] font-bold text-slate-500 uppercase tracking-wider mb-2">Date Range</div>
                            <div className="flex flex-wrap gap-2">
                                {DATE_PRESETS.map(p => (
                                    <button
                                        key={p.id}
                                        type="button"
                                        onClick={() => onDatePresetChange(p.id)}
                                        aria-pressed={datePreset === p.id}
                                        className={`px-3 py-2 rounded-lg text-sm font-bold border transition-colors cursor-pointer ${
                                            datePreset === p.id
                                                ? 'bg-indigo-50 border-indigo-300 text-indigo-700 ring-1 ring-indigo-200'
                                                : 'bg-white border-slate-200 text-slate-600'
                                        }`}
                                    >
                                        {p.label}
                                    </button>
                                ))}
                            </div>
                            <div className="mt-1.5 text-xs text-slate-500">{range ? formatRangeLabel(range) : rangeFallbackLabel}</div>
                        </section>
                    )}

                    {showStatementOptions && voucherTypes.length > 0 && (
                        <section>
                            <div className="text-[11px] font-bold text-slate-500 uppercase tracking-wider mb-2">Voucher Type</div>
                            <div className="flex flex-wrap gap-2">
                                {['all', ...voucherTypes].map(vt => (
                                    <button
                                        key={vt}
                                        type="button"
                                        onClick={() => onVoucherTypeChange(vt)}
                                        aria-pressed={voucherType === vt}
                                        className={`px-3 py-2 rounded-lg text-sm font-bold border transition-colors cursor-pointer ${
                                            voucherType === vt
                                                ? 'bg-indigo-50 border-indigo-300 text-indigo-700 ring-1 ring-indigo-200'
                                                : 'bg-white border-slate-200 text-slate-600'
                                        }`}
                                    >
                                        {vt === 'all' ? 'All Types' : vt}
                                    </button>
                                ))}
                            </div>
                        </section>
                    )}

                    {showStatementOptions && (
                        <section>
                            <div className="text-[11px] font-bold text-slate-500 uppercase tracking-wider mb-2">Display</div>
                            <label className="flex items-center justify-between gap-3 px-3 py-2.5 rounded-lg border border-slate-200 cursor-pointer">
                                <span className="text-sm font-semibold text-slate-700">Full Details</span>
                                <input
                                    type="checkbox"
                                    checked={showFullDetails}
                                    onChange={(e) => onShowFullDetailsChange(e.target.checked)}
                                    className="w-5 h-5 rounded border-slate-300 text-indigo-600 focus:ring-indigo-500 cursor-pointer"
                                />
                            </label>
                        </section>
                    )}

                    <section>
                        <div className="text-[11px] font-bold text-slate-500 uppercase tracking-wider mb-2">Export</div>
                        <div className="grid grid-cols-2 gap-2">
                            <button
                                type="button"
                                onClick={() => { onExportPDF(); onClose(); }}
                                className="flex items-center justify-center gap-2 px-3 py-2.5 bg-rose-100 text-rose-700 rounded-lg text-sm font-bold cursor-pointer"
                            >
                                <FileText className="w-4 h-4" />
                                PDF
                            </button>
                            <button
                                type="button"
                                onClick={() => { onExportExcel(); onClose(); }}
                                className="flex items-center justify-center gap-2 px-3 py-2.5 bg-emerald-100 text-emerald-700 rounded-lg text-sm font-bold cursor-pointer"
                            >
                                <Download className="w-4 h-4" />
                                Excel
                            </button>
                        </div>
                    </section>
                </div>

                <div className="px-4 py-3 border-t border-slate-100 shrink-0" style={{ paddingBottom: 'max(0.75rem, env(safe-area-inset-bottom))' }}>
                    <button
                        type="button"
                        onClick={onClose}
                        className="w-full py-2.5 bg-indigo-600 hover:bg-indigo-700 text-white rounded-lg text-sm font-bold cursor-pointer"
                    >
                        Done
                    </button>
                </div>
            </div>
        </div>
    );
}

/** Mobile-only button that opens StatementOptionsSheet. */
export function OptionsButton({ onClick, expanded }) {
    return (
        <button
            type="button"
            onClick={onClick}
            className="md:hidden flex items-center gap-1.5 h-8 px-3 bg-indigo-600 hover:bg-indigo-700 text-white rounded-lg text-xs font-bold shadow-xs transition-colors shrink-0 cursor-pointer"
            aria-haspopup="dialog"
            aria-expanded={expanded}
            title="Options"
        >
            <SlidersHorizontal className="w-3.5 h-3.5" strokeWidth={2.5} />
            <span>Options</span>
        </button>
    );
}
