import React, { useCallback, useEffect, useId, useMemo, useState } from 'react';
import { db } from '../firebase';
import { collection, getDocs } from 'firebase/firestore';
import { getDocsCached, CACHE_KEYS } from '../utils/firestoreCache';
import { mergeAccountDocs } from '../utils/tallyCompare';
import {
    authMessage, createUserWithLogin, deleteUserProfile, loginTypeOf,
    passwordProblem, removeStoredPasswords, saveUser, usernameProblem,
} from '../utils/authUsers';
import {
    AlertCircle, ArrowRightLeft, Briefcase, Check, Clock, Contact, Eye, EyeOff, FilePlus2,
    LayoutDashboard, Loader2, Pencil, RefreshCw, Search, Settings, Trash2, UploadCloud, UserPlus, Users, X,
} from 'lucide-react';

// adminOnly: a standard user cannot be given these
const TABS = [
    { id: 'dashboard', label: 'Dashboard', icon: LayoutDashboard },
    { id: 'accounts', label: 'Accounts', icon: Briefcase },
    { id: 'transactions', label: 'Transactions', icon: ArrowRightLeft },
    { id: 'followups', label: 'Follow-ups', icon: Clock },
    { id: 'employee', label: 'Employee', icon: Contact },
    { id: 'import', label: 'Import Center', icon: UploadCloud },
    { id: 'tallysync', label: 'Tally Sync', icon: RefreshCw },
    { id: 'tallyentry', label: 'Tally Entry', icon: FilePlus2 },
    { id: 'settings', label: 'Fiscal Settings', icon: Settings, adminOnly: true },
    { id: 'users', label: 'Users (view only)', icon: Users, adminOnly: true },
];
const DEFAULT_TABS = ['dashboard', 'accounts', 'transactions', 'followups'];
const tabsFor = (role) => TABS.filter(t => role !== 'user' || !t.adminOnly);

const ROLES = [
    { id: 'user', label: 'User', hint: 'Opens only the tabs you choose.' },
    { id: 'secondary_admin', label: 'Secondary Admin', hint: 'Chosen tabs, plus everyone’s follow-ups and employee records.' },
    { id: 'admin', label: 'Super Admin', hint: 'Opens everything and manages users.' },
];
const ACCOUNT_ACCESS = [
    { id: 'all', label: 'All accounts' },
    { id: 'one', label: 'One account only' },
];
const STATUSES = [
    { id: 'active', label: 'Active', tone: 'bg-emerald-50 text-emerald-800', dot: 'bg-emerald-500' },
    { id: 'pending', label: 'Pending', tone: 'bg-amber-50 text-amber-800', dot: 'bg-amber-500' },
    { id: 'rejected', label: 'Blocked', tone: 'bg-rose-50 text-rose-800', dot: 'bg-rose-500' },
];

export const isSuperAdminUser = (u) => Boolean(u && u.role === 'admin' && u.adminType !== 'secondary');
export const isSecondaryAdminUser = (u) => Boolean(u && (u.role === 'secondary_admin' || (u.role === 'admin' && u.adminType === 'secondary')));
export const isRestrictedAccountUser = (u, allowedAccount) => {
    if (!u || isSuperAdminUser(u) || isSecondaryAdminUser(u)) return false;
    const targetAcc = u.allowedAccount || allowedAccount;
    return Boolean(targetAcc && typeof targetAcc === 'string' && targetAcc.trim() !== '');
};

const roleOf = (u) => (isSuperAdminUser(u) ? 'admin' : isSecondaryAdminUser(u) ? 'secondary_admin' : 'user');
const roleLabel = (u) => ROLES.find(r => r.id === roleOf(u)).label;
const statusOf = (u) => STATUSES.find(s => s.id === u.status) || STATUSES[2];
const nameOf = (u) => (u.name || u.customUsername || u.email || 'No name').trim();
const initials = (u) => nameOf(u).split(/\s+/).slice(0, 2).map(w => w[0]).join('').toUpperCase();

/** Waiting people first, then by role, then by name. */
const sortUsers = (list) => {
    const rank = (u) => (u.status === 'pending' ? 0 : { admin: 1, secondary_admin: 2, user: 3 }[roleOf(u)]);
    return [...list].sort((a, b) => rank(a) - rank(b) || nameOf(a).localeCompare(nameOf(b)));
};

function accessText(u) {
    if (isSuperAdminUser(u)) return { short: 'All tabs' };
    if (u.allowedAccount) {
        const short = u.allowedAccountIds?.length ? `Only ${u.allowedAccount}` : `Only ${u.allowedAccount} (choose it again)`;
        return { short, full: short };
    }
    const names = TABS.filter(t => u.allowedTabs?.includes(t.id)).map(t => t.label);
    if (names.length === 0) return { short: 'No tabs' };
    return { short: names.slice(0, 3).join(', ') + (names.length > 3 ? ` +${names.length - 3}` : ''), full: names.join(', ') };
}

const FIELD = 'w-full px-3 py-2.5 bg-white border border-slate-300 rounded-lg text-sm text-slate-900 placeholder:text-slate-500 focus:outline-none focus:ring-2 focus:ring-indigo-500/30 focus:border-indigo-500';
const LABEL = 'block text-sm font-semibold text-slate-800 mb-1.5';
const FOCUS = 'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 focus-visible:ring-offset-1';

/** One of a few options, as a row of buttons. */
function Choice({ label, options, value, onChange }) {
    return (
        <div role="group" aria-label={label} className="flex gap-1 p-1 bg-slate-100 rounded-lg">
            {options.map(o => (
                <button
                    key={o.id}
                    type="button"
                    aria-pressed={value === o.id}
                    onClick={() => onChange(o.id)}
                    className={`flex-1 px-2 py-2 rounded-md text-[13px] font-semibold transition-colors cursor-pointer ${FOCUS} ${
                        value === o.id ? 'bg-white text-indigo-700 shadow-sm' : 'text-slate-600 hover:text-slate-900'
                    }`}
                >
                    {o.label}
                </button>
            ))}
        </div>
    );
}

function StatusBadge({ user, className = '' }) {
    const { label, tone, dot } = statusOf(user);
    return (
        <span className={`inline-flex items-center gap-1.5 px-2 py-1 rounded-md text-xs font-semibold ${tone} ${className}`}>
            <span className={`w-1.5 h-1.5 rounded-full ${dot}`} />{label}
        </span>
    );
}

/** Search the accounts and pick one. selected: { name } or null */
function AccountPicker({ id, accounts, error, selected, onPick }) {
    const [search, setSearch] = useState('');
    if (selected) {
        return (
            <div className="flex items-center justify-between gap-3 px-3 py-2.5 border border-slate-300 rounded-lg">
                <span className="text-sm font-semibold text-slate-900 truncate">{selected.name}</span>
                <button type="button" onClick={() => onPick(null)} className={`shrink-0 text-[13px] font-semibold text-indigo-700 hover:text-indigo-900 rounded px-1 cursor-pointer ${FOCUS}`}>Change</button>
            </div>
        );
    }
    const term = search.trim().toLowerCase();
    const found = (accounts || []).filter(a => a.name.toLowerCase().includes(term)
        || (a.previousNames || []).some(p => (p || '').toLowerCase().includes(term)));
    return (
        <div>
            <label htmlFor={id} className="sr-only">Search account</label>
            <input id={id} value={search} onChange={(e) => setSearch(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') e.preventDefault(); }} placeholder="Search account" autoComplete="off" className={FIELD} />
            <div className="mt-1.5 max-h-44 overflow-y-auto border border-slate-200 rounded-lg p-1">
                {error ? <p className="px-2 py-2 text-[13px] text-rose-700">Accounts did not load. {error}</p>
                    : !accounts ? <p className="px-2 py-2 text-[13px] text-slate-600">Loading accounts…</p>
                    : found.length === 0 ? <p className="px-2 py-2 text-[13px] text-slate-600">No account found.</p>
                    : found.slice(0, 50).map(a => (
                        <button key={a.id} type="button" onClick={() => onPick({ name: a.name, ids: a.allDocIds })} className={`block w-full text-left px-2 py-2 rounded-md text-[13px] text-slate-800 hover:bg-slate-100 cursor-pointer ${FOCUS}`}>
                            {a.name}{a.group && <span className="text-slate-500"> · {a.group}</span>}
                        </button>
                    ))}
                {found.length > 50 && <p className="px-2 py-2 text-[13px] text-slate-600">{found.length - 50} more. Type a name to find them.</p>}
            </div>
        </div>
    );
}

/** Add a person (user = null) or change one. */
function UserForm({ user, onClose, onSaved, onDeleted }) {
    const ids = useId();
    const loginType = user ? loginTypeOf(user) : 'new';
    const [name, setName] = useState('');
    const [username, setUsername] = useState(user?.customUsername || '');
    const [password, setPassword] = useState('');
    const [showPassword, setShowPassword] = useState(false);
    const [role, setRole] = useState(user ? roleOf(user) : 'user');
    const [status, setStatus] = useState(user ? statusOf(user).id : 'active');
    const [tabs, setTabs] = useState(user ? user.allowedTabs || [] : DEFAULT_TABS);
    const [accountAccess, setAccountAccess] = useState(user?.allowedAccount ? 'one' : 'all');
    const [picked, setPicked] = useState(user?.allowedAccount ? { name: user.allowedAccount, ids: user.allowedAccountIds || [] } : null);
    const [accounts, setAccounts] = useState(null);
    const [accountsError, setAccountsError] = useState('');
    const [confirmDelete, setConfirmDelete] = useState(false);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState('');

    useEffect(() => {
        const onKey = (e) => { if (e.key === 'Escape' && !busy) onClose(); };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
    }, [busy, onClose]);

    const limited = role === 'user' && accountAccess === 'one';
    useEffect(() => {
        if (!limited || accounts) return;
        getDocsCached(collection(db, 'accounts'), CACHE_KEYS.accounts)
            .then(snap => setAccounts(mergeAccountDocs(snap)))
            .catch(err => setAccountsError(authMessage(err)));
    }, [limited, accounts]);

    // The saved account as it is now: it may have been renamed, or saved by name only
    const match = picked && accounts?.find(a => (picked.ids.length
        ? a.allDocIds.some(id => picked.ids.includes(id))
        : a.name.toLowerCase() === picked.name.trim().toLowerCase()));
    const account = match ? { name: match.name, ids: match.allDocIds } : picked?.ids.length ? picked : null;

    const options = tabsFor(role);
    const chosen = options.filter(t => tabs.includes(t.id)).map(t => t.id);

    const run = async (work, failed) => {
        setBusy(true);
        setError('');
        try {
            await work();
        } catch (err) {
            console.error(failed, err);
            setError(`${failed} ${authMessage(err)}`);
            setBusy(false);
        }
    };

    const handleSubmit = (e) => {
        e.preventDefault();
        const passwordNeeded = loginType === 'new' || loginType === 'none';
        const problem = (!user && !name.trim() ? 'Enter the person’s name.' : '')
            || (loginType !== 'google' ? usernameProblem(username) : '')
            || (passwordNeeded || password ? passwordProblem(password) : '')
            || (limited && !account ? 'Choose the account they can open.' : '')
            || (role !== 'admin' && !limited && chosen.length === 0 ? 'Choose at least one tab.' : '');
        if (problem) { setError(problem); return; }

        const access = {
            role,
            adminType: role === 'admin' ? 'primary' : role === 'secondary_admin' ? 'secondary' : null,
            status,
            allowedTabs: role === 'admin' ? TABS.map(t => t.id) : limited ? ['accounts'] : chosen,
            // firestore.rules open only these ids (at most 10: the app's voucher query limit)
            allowedAccount: limited ? account.name : null,
            allowedAccountIds: limited ? account.ids.slice(0, 10) : [],
        };
        run(async () => {
            const saved = user
                ? await saveUser(user, access, { username, password })
                : await createUserWithLogin({ ...access, name: name.trim(), email: '', createdAt: new Date().toISOString() }, username, password);
            onSaved(saved, user);
        }, user ? 'Could not save.' : 'Could not add the user.');
    };

    const handleDelete = () => run(async () => {
        await deleteUserProfile(user);
        onDeleted(user);
    }, 'Could not delete.');

    return (
        <div className="fixed inset-0 z-[60] flex items-end sm:items-center justify-center sm:p-4 bg-slate-900/50" onMouseDown={(e) => { if (e.target === e.currentTarget && !busy) onClose(); }}>
            <form
                onSubmit={handleSubmit}
                noValidate
                role="dialog"
                aria-modal="true"
                aria-labelledby={`${ids}-title`}
                className="bg-white w-full sm:max-w-lg max-h-[92dvh] flex flex-col rounded-t-2xl sm:rounded-2xl shadow-xl overflow-hidden"
            >
                <div className="shrink-0 px-5 py-4 border-b border-slate-200 flex items-start justify-between gap-3">
                    <div className="min-w-0">
                        <h3 id={`${ids}-title`} className="text-base font-bold text-slate-900 truncate">{user ? nameOf(user) : 'Add user'}</h3>
                        {loginType === 'google' && <p className="text-[13px] text-slate-600 truncate">Signs in with Google · {user.email}</p>}
                    </div>
                    <button type="button" onClick={onClose} disabled={busy} aria-label="Close" className={`p-1.5 -mr-1.5 -mt-0.5 rounded-lg text-slate-500 hover:text-slate-900 hover:bg-slate-100 cursor-pointer ${FOCUS}`}>
                        <X className="w-5 h-5" />
                    </button>
                </div>

                <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain px-5 py-5 space-y-5">
                    {!user && (
                        <div>
                            <label htmlFor={`${ids}-name`} className={LABEL}>Name</label>
                            <input id={`${ids}-name`} autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder="Ramesh Sharma" className={FIELD} />
                        </div>
                    )}

                    {loginType !== 'google' && (
                        <div>
                            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                                <div>
                                    <label htmlFor={`${ids}-username`} className={LABEL}>Username</label>
                                    <input id={`${ids}-username`} value={username} onChange={(e) => setUsername(e.target.value)} placeholder="ramesh" autoComplete="off" autoCapitalize="none" spellCheck={false} className={FIELD} />
                                </div>
                                <div>
                                    <label htmlFor={`${ids}-password`} className={LABEL}>{loginType === 'password' ? 'New password' : 'Password'}</label>
                                    <div className="relative">
                                        <input
                                            id={`${ids}-password`}
                                            type={showPassword ? 'text' : 'password'}
                                            value={password}
                                            onChange={(e) => setPassword(e.target.value)}
                                            placeholder={loginType === 'password' ? 'Leave blank to keep' : 'At least 8 characters'}
                                            autoComplete="new-password"
                                            className={`${FIELD} pr-11`}
                                        />
                                        <button type="button" onClick={() => setShowPassword(s => !s)} aria-label={showPassword ? 'Hide password' : 'Show password'} className={`absolute right-1.5 top-1/2 -translate-y-1/2 p-1.5 rounded-md text-slate-500 hover:text-slate-900 cursor-pointer ${FOCUS}`}>
                                            {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                                        </button>
                                    </div>
                                </div>
                            </div>
                            {(loginType !== 'password' || password) && (
                                <p className="mt-2 text-[13px] text-slate-600">Note this password and give it to them. It cannot be seen again after saving.</p>
                            )}
                        </div>
                    )}

                    {user && (
                        <div>
                            <span className={LABEL}>Status</span>
                            <Choice label="Status" options={STATUSES} value={status} onChange={setStatus} />
                        </div>
                    )}

                    <div>
                        <span className={LABEL}>Role</span>
                        <Choice label="Role" options={ROLES} value={role} onChange={setRole} />
                        {!limited && <p className="mt-2 text-[13px] text-slate-600">{ROLES.find(r => r.id === role).hint}</p>}
                    </div>

                    {role === 'user' && (
                        <div>
                            <span className={LABEL}>Accounts</span>
                            <Choice label="Accounts" options={ACCOUNT_ACCESS} value={accountAccess} onChange={setAccountAccess} />
                            {limited && (
                                <div className="mt-3">
                                    <AccountPicker id={`${ids}-account`} accounts={accounts} error={accountsError} selected={account} onPick={setPicked} />
                                    <p className="mt-2 text-[13px] text-slate-600">They see only this account’s balance and statement, and cannot change anything.</p>
                                </div>
                            )}
                        </div>
                    )}

                    {role !== 'admin' && !limited && (
                        <div role="group" aria-label="Tabs">
                            <div className="flex items-center justify-between mb-1.5">
                                <span className="text-sm font-semibold text-slate-800">Tabs <span className="font-normal text-slate-600 tabular-nums">({chosen.length} of {options.length})</span></span>
                                <button
                                    type="button"
                                    onClick={() => setTabs(chosen.length === options.length ? [] : options.map(t => t.id))}
                                    className={`text-[13px] font-semibold text-indigo-700 hover:text-indigo-900 rounded px-1 cursor-pointer ${FOCUS}`}
                                >
                                    {chosen.length === options.length ? 'Clear all' : 'Select all'}
                                </button>
                            </div>
                            <div className="grid grid-cols-2 gap-x-2 border border-slate-200 rounded-lg p-1.5">
                                {options.map((tab) => {
                                    const on = chosen.includes(tab.id);
                                    const Icon = tab.icon;
                                    return (
                                        <label key={tab.id} className="flex items-center gap-2.5 px-2 py-2 rounded-md hover:bg-slate-50 cursor-pointer min-w-0">
                                            <input
                                                type="checkbox"
                                                checked={on}
                                                onChange={() => setTabs(prev => (on ? prev.filter(t => t !== tab.id) : [...prev, tab.id]))}
                                                className="w-4 h-4 shrink-0 accent-indigo-600 cursor-pointer"
                                            />
                                            <Icon className={`w-4 h-4 shrink-0 ${on ? 'text-indigo-600' : 'text-slate-400'}`} />
                                            <span className={`text-[13px] truncate ${on ? 'font-semibold text-slate-900' : 'text-slate-600'}`}>{tab.label}</span>
                                        </label>
                                    );
                                })}
                            </div>
                        </div>
                    )}
                </div>

                <div className="shrink-0 px-5 py-4 border-t border-slate-200 space-y-3">
                    {error && (
                        <p role="alert" className="flex items-start gap-2 text-[13px] font-medium text-rose-700">
                            <AlertCircle className="w-4 h-4 shrink-0 mt-px" />{error}
                        </p>
                    )}
                    {confirmDelete ? (
                        <div className="flex flex-wrap items-center justify-between gap-3">
                            <p className="text-[13px] font-medium text-slate-800">Delete {nameOf(user)}? They can no longer sign in.</p>
                            <div className="flex gap-2 ml-auto">
                                <button type="button" onClick={() => setConfirmDelete(false)} disabled={busy} className={`px-4 py-2 rounded-lg text-sm font-semibold text-slate-700 hover:bg-slate-100 cursor-pointer ${FOCUS}`}>Keep</button>
                                <button type="button" onClick={handleDelete} disabled={busy} className={`px-4 py-2 rounded-lg text-sm font-semibold text-white bg-rose-600 hover:bg-rose-700 disabled:opacity-60 cursor-pointer ${FOCUS}`}>{busy ? 'Deleting…' : 'Delete'}</button>
                            </div>
                        </div>
                    ) : (
                        <div className="flex items-center gap-2">
                            {user && (
                                <button type="button" onClick={() => { setError(''); setConfirmDelete(true); }} disabled={busy} className={`inline-flex items-center gap-1.5 px-3 py-2 -ml-3 rounded-lg text-sm font-semibold text-rose-700 hover:bg-rose-50 cursor-pointer ${FOCUS}`}>
                                    <Trash2 className="w-4 h-4" />Delete
                                </button>
                            )}
                            <button type="button" onClick={onClose} disabled={busy} className={`ml-auto px-4 py-2 rounded-lg text-sm font-semibold text-slate-700 hover:bg-slate-100 cursor-pointer ${FOCUS}`}>Cancel</button>
                            <button type="submit" disabled={busy} className={`inline-flex items-center gap-2 px-5 py-2 rounded-lg text-sm font-semibold text-white bg-indigo-600 hover:bg-indigo-700 disabled:opacity-60 cursor-pointer ${FOCUS}`}>
                                {busy && <Loader2 className="w-4 h-4 animate-spin" />}{user ? 'Save' : 'Add user'}
                            </button>
                        </div>
                    )}
                </div>
            </form>
        </div>
    );
}

const FILTERS = [
    { id: 'all', label: 'All', test: () => true },
    { id: 'pending', label: 'Pending', test: (u) => u.status === 'pending' },
    { id: 'admins', label: 'Admins', test: (u) => roleOf(u) !== 'user' },
    { id: 'users', label: 'Users', test: (u) => roleOf(u) === 'user' },
];
const ROW = 'lg:grid lg:grid-cols-[minmax(0,1.4fr)_8.5rem_minmax(0,1.6fr)_6rem_12rem] lg:gap-4 lg:items-center';

export default function UserManagementTab({ updateTrigger, currentUser }) {
    const [users, setUsers] = useState([]);
    const [loading, setLoading] = useState(true);
    const [loadError, setLoadError] = useState('');
    const [search, setSearch] = useState('');
    const [filter, setFilter] = useState('all');
    const [form, setForm] = useState(null); // null | { user: object | null }
    const [approving, setApproving] = useState('');
    const [toast, setToast] = useState(null); // { message, type: 'success' | 'error' }
    // Anyone who can edit users could give themselves every right (firestore.rules agree)
    const canManage = isSuperAdminUser(currentUser);

    useEffect(() => {
        if (!toast) return undefined;
        const timer = setTimeout(() => setToast(null), 4500);
        return () => clearTimeout(timer);
    }, [toast]);

    const fetchUsers = useCallback(async () => {
        setLoading(true);
        setLoadError('');
        try {
            const snap = await getDocs(collection(db, 'users'));
            const list = snap.docs.map(d => ({ ...d.data(), id: d.id }));
            if (canManage) {
                await removeStoredPasswords(list).catch(e => console.warn('Old passwords not removed yet:', e));
            }
            list.forEach(u => { delete u.customPassword; });
            setUsers(list);
        } catch (err) {
            console.error('Error fetching users:', err);
            setLoadError(authMessage(err));
        } finally {
            setLoading(false);
        }
    }, [canManage]);

    useEffect(() => { fetchUsers(); }, [fetchUsers, updateTrigger]);

    const closeForm = useCallback(() => setForm(null), []);

    const handleSaved = (saved, previous) => {
        // A new password gives the person a new id, so replace by the old one
        setUsers(prev => (previous ? prev.map(u => (u.id === previous.id ? saved : u)) : [...prev, saved]));
        setForm(null);
        setToast({ type: 'success', message: previous ? `${nameOf(saved)} saved.` : `${nameOf(saved)} added. Username: ${saved.customUsername}` });
    };

    const handleDeleted = (user) => {
        setUsers(prev => prev.filter(u => u.id !== user.id));
        setForm(null);
        setToast({ type: 'success', message: `${nameOf(user)} deleted.` });
    };

    const handleApprove = async (user) => {
        setApproving(user.id);
        try {
            const saved = await saveUser(user, { status: 'active' }, { username: user.customUsername });
            setUsers(prev => prev.map(u => (u.id === user.id ? saved : u)));
            setToast({ type: 'success', message: `${nameOf(user)} can sign in now.` });
        } catch (err) {
            console.error('Error approving user:', err);
            setToast({ type: 'error', message: `Could not approve. ${authMessage(err)}` });
        } finally {
            setApproving('');
        }
    };

    const visible = useMemo(() => {
        const q = search.trim().toLowerCase();
        const { test } = FILTERS.find(f => f.id === filter);
        return sortUsers(users.filter(u => test(u)
            && (!q || [u.name, u.email, u.customUsername].some(v => (v || '').toLowerCase().includes(q)))));
    }, [users, filter, search]);

    return (
        <div className="flex flex-col flex-1 min-h-0 gap-3 sm:gap-4">
            <div className="shrink-0 flex items-center justify-between gap-3">
                <h2 className="text-xl font-bold text-slate-900">Users</h2>
                {canManage && (
                    <button type="button" onClick={() => setForm({ user: null })} className={`inline-flex items-center gap-2 px-4 py-2 rounded-lg text-sm font-semibold text-white bg-indigo-600 hover:bg-indigo-700 cursor-pointer ${FOCUS}`}>
                        <UserPlus className="w-4 h-4" />Add user
                    </button>
                )}
            </div>

            {toast && (
                <div role="status" className={`shrink-0 flex items-center gap-2.5 px-4 py-2.5 rounded-lg text-sm font-medium ${toast.type === 'error' ? 'bg-rose-50 text-rose-800' : 'bg-emerald-50 text-emerald-800'}`}>
                    {toast.type === 'error' ? <AlertCircle className="w-4 h-4 shrink-0" /> : <Check className="w-4 h-4 shrink-0" />}
                    <span className="flex-1">{toast.message}</span>
                    <button type="button" onClick={() => setToast(null)} aria-label="Dismiss" className={`p-1 rounded cursor-pointer ${FOCUS}`}><X className="w-4 h-4" /></button>
                </div>
            )}

            <div className="flex-1 min-h-0 flex flex-col bg-white border border-slate-200 rounded-xl overflow-hidden">
                <div className="shrink-0 flex flex-col sm:flex-row sm:items-center gap-3 px-4 py-3 border-b border-slate-200">
                    <div className="flex gap-1" role="group" aria-label="Show">
                        {FILTERS.map(f => {
                            const count = users.filter(f.test).length;
                            const on = filter === f.id;
                            return (
                                <button
                                    key={f.id}
                                    type="button"
                                    aria-pressed={on}
                                    onClick={() => setFilter(f.id)}
                                    className={`shrink-0 px-2.5 sm:px-3 py-1.5 rounded-lg text-[13px] font-semibold cursor-pointer ${FOCUS} ${on ? 'bg-indigo-50 text-indigo-700' : 'text-slate-600 hover:bg-slate-100'}`}
                                >
                                    {f.label} <span className="font-normal tabular-nums">{count}</span>
                                </button>
                            );
                        })}
                    </div>
                    <div className="relative sm:ml-auto sm:w-64">
                        <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400" />
                        <input type="search" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search users" aria-label="Search users" className={`${FIELD} pl-9`} />
                    </div>
                </div>

                <div className="flex-1 min-h-0 overflow-y-auto">
                    <div className={`hidden ${ROW} sticky top-0 z-10 px-4 py-2.5 bg-slate-50 border-b border-slate-200 text-[13px] font-semibold text-slate-600`}>
                        <span>Name</span><span>Role</span><span>Tabs</span><span>Status</span><span />
                    </div>

                    {loading ? (
                        <div className="flex items-center justify-center gap-2.5 py-16 text-sm text-slate-600"><Loader2 className="w-5 h-5 animate-spin" />Loading users…</div>
                    ) : loadError ? (
                        <div className="py-16 px-4 text-center text-sm text-slate-700">
                            <p>Could not load users. {loadError}</p>
                            <button type="button" onClick={fetchUsers} className={`mt-3 px-4 py-2 rounded-lg font-semibold text-indigo-700 bg-indigo-50 hover:bg-indigo-100 cursor-pointer ${FOCUS}`}>Try again</button>
                        </div>
                    ) : visible.length === 0 ? (
                        <p className="py-16 px-4 text-center text-sm text-slate-600">
                            {search.trim() ? `No user matches “${search.trim()}”.` : filter === 'pending' ? 'Nobody is waiting for approval.' : 'No users here.'}
                        </p>
                    ) : (
                        <ul className="divide-y divide-slate-100">
                            {visible.map(u => {
                                const isMe = u.id === currentUser?.uid;
                                const access = accessText(u);
                                const login = loginTypeOf(u);
                                return (
                                    <li key={u.id} className={`${ROW} px-4 py-3 hover:bg-slate-50`}>
                                        <div className="flex items-center gap-3 min-w-0">
                                            <span aria-hidden="true" className={`shrink-0 w-9 h-9 rounded-full grid place-items-center text-[13px] font-bold ${roleOf(u) === 'user' ? 'bg-slate-100 text-slate-700' : 'bg-indigo-100 text-indigo-800'}`}>{initials(u)}</span>
                                            <div className="min-w-0 flex-1">
                                                <p className="text-sm font-semibold text-slate-900 truncate">{nameOf(u)}{isMe && <span className="ml-1.5 font-normal text-slate-600">(you)</span>}</p>
                                                <p className="text-[13px] text-slate-600 truncate">{login === 'google' ? `Google · ${u.email || ''}` : u.customUsername}</p>
                                            </div>
                                            <StatusBadge user={u} className="lg:hidden shrink-0" />
                                        </div>

                                        <p className="lg:hidden mt-1.5 pl-12 text-[13px] text-slate-600">{roleLabel(u)} · {access.short}</p>
                                        <p className="hidden lg:block text-[13px] text-slate-800">{roleLabel(u)}</p>
                                        <p className="hidden lg:block text-[13px] text-slate-600 truncate" title={access.full}>{access.short}</p>
                                        <div className="hidden lg:block"><StatusBadge user={u} /></div>

                                        {canManage && !isMe && (
                                            <div className="mt-2.5 lg:mt-0 pl-12 lg:pl-0 flex lg:justify-end gap-2">
                                                {u.status === 'pending' && login !== 'none' && (
                                                    <button type="button" onClick={() => handleApprove(u)} disabled={approving === u.id} className={`px-3 py-1.5 rounded-lg text-[13px] font-semibold text-white bg-emerald-700 hover:bg-emerald-800 disabled:opacity-60 cursor-pointer ${FOCUS}`}>
                                                        {approving === u.id ? 'Approving…' : 'Approve'}
                                                    </button>
                                                )}
                                                <button type="button" onClick={() => setForm({ user: u })} aria-label={`${login === 'none' ? 'Set password for' : 'Edit'} ${nameOf(u)}`} className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-[13px] font-semibold text-slate-700 border border-slate-300 hover:bg-slate-100 cursor-pointer ${FOCUS}`}>
                                                    {login === 'none' ? 'Set password' : <><Pencil className="w-3.5 h-3.5" />Edit</>}
                                                </button>
                                            </div>
                                        )}
                                    </li>
                                );
                            })}
                        </ul>
                    )}
                </div>
            </div>

            {form && <UserForm key={form.user?.id || 'new'} user={form.user} onClose={closeForm} onSaved={handleSaved} onDeleted={handleDeleted} />}
        </div>
    );
}
