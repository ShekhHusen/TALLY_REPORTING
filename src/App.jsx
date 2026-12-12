import React, { useState, useEffect, useRef } from 'react';
import { db, auth } from './firebase';
import { doc, getDoc, collection, query, orderBy, limit, getDocs } from 'firebase/firestore';
import { onAuthStateChanged, signOut } from 'firebase/auth';
import { authMessage, changeOwnPassword, loadProfile, loginTypeOf, passwordProblem } from './utils/authUsers';
import { invalidateCache } from './utils/firestoreCache';
import ImportCenter from './components/ImportCenter';
import AccountsTab from './components/AccountsTab';
import TransactionsTab from './components/TransactionsTab';
import LoginScreen from './components/LoginScreen';
import UserManagementTab from './components/UserManagementTab';
import SettingsTab from './components/SettingsTab';
import FollowUpsTab from './components/FollowUpsTab';
import TallySyncTab from './components/TallySyncTab';
import TallyEntryTab from './components/TallyEntryTab';
import EmployeeTab from './components/EmployeeTab';
import DashboardTab from './components/DashboardTab';

import { 
    Users, 
    Briefcase, 
    ArrowRightLeft, 
    Clock, 
    UploadCloud, 
    Settings, 
    LogOut,
    Key,
    User,
    RefreshCw,
    FilePlus2,
    ChevronRight,
    ChevronDown,
    PanelLeftClose,
    Contact,
    LayoutDashboard,
    LayoutGrid,
    X
} from 'lucide-react';

const NAV_ITEMS = [
    { id: 'dashboard', label: 'Dashboard', icon: LayoutDashboard },
    { id: 'users', label: 'Users', icon: Users, adminOnly: true },
    { id: 'accounts', label: 'Accounts', icon: Briefcase },
    { id: 'transactions', label: 'Transactions', icon: ArrowRightLeft },
    { id: 'followups', label: 'Follow-ups', icon: Clock },
    { id: 'employee', label: 'Employee', icon: Contact },
    { id: 'import', label: 'Import', icon: UploadCloud },
    { id: 'tallysync', label: 'Tally Sync', icon: RefreshCw },
    { id: 'tallyentry', label: 'Tally Entry', icon: FilePlus2 },
    { id: 'settings', label: 'Settings', icon: Settings, adminOnly: true },
];

export default function App() {
    const [currentUser, setCurrentUser] = useState(() => {
        try {
            const saved = sessionStorage.getItem('currentUser');
            return saved ? JSON.parse(saved) : null;
        } catch { return null; }
    });
    // The database only answers a signed-in person: wait for Firebase before opening any tab
    const [authReady, setAuthReady] = useState(false);
    const [activeTab, setActiveTab] = useState('');
    const [tabParams, setTabParams] = useState({});

    const handleNavigateTab = (tabId, params = null) => {
        if (params) {
            setTabParams(prev => ({
                ...prev,
                [tabId]: { ...params, _ts: Date.now() }
            }));
        }
        setActiveTab(tabId);
    };
    
    // For updating user's custom password
    const [showChangePassword, setShowChangePassword] = useState(false);
    const [currentPassword, setCurrentPassword] = useState('');
    const [newPassword, setNewPassword] = useState('');

    const [updateTrigger, setUpdateTrigger] = useState(0);
    const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
    const [mobileMoreOpen, setMobileMoreOpen] = useState(false);
    const [sidebarCollapsed, setSidebarCollapsed] = useState(() => {
        try {
            const saved = localStorage.getItem('sidebar_collapsed');
            return saved !== null ? saved === 'true' : true;
        } catch { return true; }
    });
    const [isHovered, setIsHovered] = useState(false);
    const [userDropdownOpen, setUserDropdownOpen] = useState(false);
    const userMenuRef = useRef(null);

    useEffect(() => {
        const handleClickOutside = (event) => {
            if (userMenuRef.current && !userMenuRef.current.contains(event.target)) {
                setUserDropdownOpen(false);
            }
        };
        document.addEventListener('mousedown', handleClickOutside);
        return () => document.removeEventListener('mousedown', handleClickOutside);
    }, []);

    const toggleSidebar = () => {
        setSidebarCollapsed(prev => {
            const next = !prev;
            try { localStorage.setItem('sidebar_collapsed', String(next)); } catch {}
            return next;
        });
    };

    const isExpanded = !sidebarCollapsed || isHovered;
    const [lastUpdatedDate, setLastUpdatedDate] = useState('');

    // Helper role checks
    const isSuperAdmin = Boolean(currentUser?.role === 'admin' && currentUser?.adminType !== 'secondary');
    const isSecondaryAdmin = Boolean(currentUser?.role === 'secondary_admin' || (currentUser?.role === 'admin' && currentUser?.adminType === 'secondary'));
    const isAdmin = isSuperAdmin || isSecondaryAdmin;

    const hasTabAccess = (tabId) => {
        if (!currentUser) return false;
        if (isSuperAdmin) return true;
        // Limited to one account: the other tabs need all accounts, which the rules do not give
        if (currentUser.allowedAccount) return tabId === 'accounts';
        return Boolean(currentUser.allowedTabs?.includes(tabId));
    };

    const availableTabs = !currentUser ? [] : NAV_ITEMS.filter(item => {
        if (isSuperAdmin) return true;
        if (isSecondaryAdmin) {
            // Secondary admins only see tabs explicitly assigned to them
            return hasTabAccess(item.id);
        }
        // Standard user cannot access adminOnly tabs
        if (item.adminOnly) return false;
        return hasTabAccess(item.id);
    });

    // Ensure activeTab stays synchronized with permitted tabs (by default load 'accounts')
    useEffect(() => {
        if (currentUser && availableTabs.length > 0) {
            if (!activeTab || !availableTabs.some(t => t.id === activeTab)) {
                if (availableTabs.some(t => t.id === 'dashboard')) {
                    setActiveTab('dashboard');
                } else if (availableTabs.some(t => t.id === 'accounts')) {
                    setActiveTab('accounts');
                } else {
                    setActiveTab(availableTabs[0].id);
                }
            }
        }
    }, [currentUser, availableTabs, activeTab]);

    // Fetch last updated date for admin (super or secondary)
    useEffect(() => {
        if (!db || !isAdmin || !authReady) return;

        let isMounted = true;
        const fetchLastUpdated = async () => {
            try {
                // 1. Check system metadata document
                const metaSnap = await getDoc(doc(db, 'system', 'metadata'));
                if (metaSnap.exists()) {
                    const data = metaSnap.data();
                    const d = data.lastUpdatedDate || data.lastUpdated;
                    if (d && isMounted) {
                        setLastUpdatedDate(d);
                        return;
                    }
                }

                // 2. Query most recent transaction date from Firestore
                const q = query(collection(db, 'transactions'), orderBy('date', 'desc'), limit(1));
                const txnSnap = await getDocs(q);
                if (!txnSnap.empty) {
                    const latestDate = txnSnap.docs[0].data()?.date;
                    if (latestDate && isMounted) {
                        setLastUpdatedDate(latestDate);
                        return;
                    }
                }

                // 3. Fallback to today if no transaction exists
                if (isMounted) {
                    setLastUpdatedDate(new Date().toISOString().split('T')[0]);
                }
            } catch (err) {
                console.error('Failed to fetch last updated date:', err);
                if (isMounted) {
                    setLastUpdatedDate(new Date().toISOString().split('T')[0]);
                }
            }
        };

        fetchLastUpdated();
        return () => { isMounted = false; };
    }, [currentUser, updateTrigger, isAdmin, authReady]);

    // Wrapper to sync user state with sessionStorage
    const handleSetCurrentUser = (valOrFn) => {
        setCurrentUser(prev => {
            const next = typeof valOrFn === 'function' ? valOrFn(prev) : valOrFn;
            if (next) {
                sessionStorage.setItem('currentUser', JSON.stringify(next));
            } else {
                sessionStorage.removeItem('currentUser');
            }
            return next;
        });
    };

    // Reloaded tab: take the role and tabs from the server again, never from the saved copy
    useEffect(() => {
        if (!auth) return undefined;
        const savedUid = currentUser?.uid;
        let first = true;
        return onAuthStateChanged(auth, async (user) => {
            const restoring = first;
            first = false;
            if (!user || (restoring && savedUid && user.uid !== savedUid)) {
                handleSetCurrentUser(null);
            } else if (restoring && savedUid) {
                try {
                    const profile = await loadProfile(user.uid);
                    if (profile?.status === 'active') handleSetCurrentUser(profile);
                    else { handleSetCurrentUser(null); await signOut(auth); }
                } catch (err) {
                    console.error('Could not refresh the user profile:', err);
                    if (err?.code === 'permission-denied') { handleSetCurrentUser(null); await signOut(auth); }
                }
            }
            setAuthReady(true);
        });
    // Runs once: later sign-ins are handled by LoginScreen
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    const handleLogout = async () => {
        try {
            if (auth) {
                await signOut(auth);
            }
        } catch (e) {
            console.error(e);
        }
        invalidateCache(); // the next person on this device reads their own data
        handleSetCurrentUser(null);
        setActiveTab('');
    };

    const handleChangePassword = async () => {
        const problem = !currentPassword ? 'Enter your current password.' : passwordProblem(newPassword);
        if (problem) { alert(problem); return; }
        try {
            await changeOwnPassword(currentPassword, newPassword);
            alert("Password updated successfully!");
            setShowChangePassword(false);
            setCurrentPassword('');
            setNewPassword('');
        } catch (err) {
            console.error(err);
            alert(err?.code === 'auth/invalid-credential' ? 'The current password is wrong.' : authMessage(err));
        }
    };

    if (!db || !auth) {
        return (
            <div className="min-h-screen flex items-center justify-center bg-gray-50 p-6">
                <div className="bg-white p-8 rounded-2xl shadow-xl max-w-xl text-center border border-red-100">
                    <div className="text-red-500 mb-4 flex justify-center"><Settings size={48} /></div>
                    <h1 className="text-2xl font-bold text-gray-900 mb-2">Configuration Missing</h1>
                    <p className="text-gray-600 mb-6">
                        The application failed to load because the Firebase configuration is missing or could not initialize.
                        Please provide valid Firebase credentials in your environment variables.
                    </p>
                </div>
            </div>
        );
    }

    if (!authReady) {
        return (
            <div className="min-h-screen flex items-center justify-center bg-slate-50">
                <RefreshCw className="w-6 h-6 text-slate-400 animate-spin" aria-label="Loading" />
            </div>
        );
    }

    if (!currentUser) {
        return <LoginScreen onLoginSuccess={handleSetCurrentUser} />;
    }

    const activeTabObj = availableTabs.find(t => t.id === activeTab) || availableTabs[0];

    const roleDisplayName = isSuperAdmin 
        ? 'Super Admin' 
        : isSecondaryAdmin 
        ? 'Secondary Admin' 
        : 'User';

    return (
        <div className="flex h-screen bg-gray-50 overflow-hidden font-sans">
            
            {/* RESERVED SPACE FOR DESKTOP SIDEBAR */}
            <div 
                className={`hidden md:block shrink-0 transition-all duration-300 ease-in-out ${
                    sidebarCollapsed ? 'w-[72px]' : 'w-64'
                }`}
            />

            {/* DESKTOP FIXED LEFT SIDEBAR */}
            <aside 
                onMouseEnter={() => { if (sidebarCollapsed) setIsHovered(true); }}
                onMouseLeave={() => { setIsHovered(false); }}
                className={`hidden md:flex flex-col fixed top-0 bottom-0 left-0 bg-white border-r border-slate-200 z-40 transition-all duration-300 ease-in-out select-none overflow-hidden ${
                    isExpanded ? 'w-64 shadow-2xl' : 'w-[72px] shadow-sm'
                }`}
            >
                {/* SIDEBAR BRAND HEADER */}
                <div className="h-16 border-b border-slate-100 px-3 flex items-center justify-between shrink-0 overflow-hidden">
                    {isExpanded ? (
                        <>
                            <div className="flex items-center gap-3 min-w-0">
                                <div className="w-10 h-10 flex items-center justify-center shrink-0">
                                    <img src="/LOGO%20WON.png" alt="Logo" className="w-full h-full object-contain mix-blend-multiply" />
                                </div>
                                <div className="min-w-0">
                                    <h1 className="text-sm font-black text-slate-900 tracking-tight leading-tight truncate">Jay Baudhimai Traders</h1>
                                    <p className="text-[9px] text-red-600 font-bold tracking-wider uppercase leading-none mt-0.5 truncate">Accounts Portal</p>
                                </div>
                            </div>
                            <button
                                onClick={toggleSidebar}
                                title={sidebarCollapsed ? "Pin sidebar" : "Collapse sidebar"}
                                className="p-1.5 text-slate-400 hover:text-slate-700 hover:bg-slate-100 rounded-lg transition-colors shrink-0 ml-1"
                            >
                                {sidebarCollapsed ? <ChevronRight className="w-4 h-4 text-slate-600" /> : <PanelLeftClose className="w-4 h-4" />}
                            </button>
                        </>
                    ) : (
                        <div className="w-full flex items-center justify-center">
                            <div className="w-10 h-10 flex items-center justify-center cursor-pointer" onClick={toggleSidebar} title="Click to expand / pin sidebar">
                                <img src="/LOGO%20WON.png" alt="Logo" className="w-full h-full object-contain mix-blend-multiply" />
                            </div>
                        </div>
                    )}
                </div>

                {/* SIDEBAR NAVIGATION ITEMS (ONLY NAVBAR, VERTICAL SCROLL DISABLED) */}
                <nav className="flex-1 overflow-hidden py-3 space-y-1.5 px-2.5">
                    {availableTabs.map(tab => {
                        const isActive = activeTab === tab.id;
                        return (
                            <button
                                key={tab.id}
                                onClick={() => setActiveTab(tab.id)}
                                title={!isExpanded ? tab.label : undefined}
                                className={`w-full flex items-center rounded-xl text-xs font-bold transition-all duration-200 ${
                                    isExpanded ? 'px-3 py-2.5 gap-3' : 'px-0 py-2.5 justify-center'
                                } ${
                                    isActive 
                                        ? 'bg-red-600 text-white shadow-md shadow-red-200' 
                                        : 'text-slate-600 hover:text-slate-900 hover:bg-slate-100'
                                }`}
                            >
                                <tab.icon className={`w-5 h-5 shrink-0 ${isActive ? 'text-white' : 'text-slate-500'}`} />
                                {isExpanded && <span className="truncate whitespace-nowrap">{tab.label}</span>}
                            </button>
                        );
                    })}
                </nav>
            </aside>

            {/* MAIN CONTENT WRAPPER */}
            <div className="flex-1 flex flex-col min-w-0 h-screen overflow-hidden relative">
                
                {/* TOP HEADER */}
                <header className="bg-white border-b border-red-100 px-4 md:px-6 py-2.5 flex justify-between items-center shadow-xs z-30 shrink-0 relative">
                    <div className="flex items-center gap-3">
                        {/* Mobile Brand */}
                        <div className="flex md:hidden items-center gap-2.5">
                            <div className="w-9 h-9 flex items-center justify-center shrink-0">
                                <img src="/LOGO%20WON.png" alt="Logo" className="w-full h-full object-contain mix-blend-multiply" />
                            </div>
                            <div>
                                <h1 className="text-sm font-black text-slate-900 tracking-tight leading-tight">Jay Baudhimai Traders</h1>
                                <p className="text-[8px] text-red-600 font-bold tracking-wider uppercase leading-none">Accounts Portal</p>
                            </div>
                        </div>

                        {/* Desktop Active Tab Title & Timestamp */}
                        <div className="hidden md:flex flex-col justify-center">
                            <h2 className="flex text-base lg:text-lg font-bold text-slate-800 items-center gap-2 leading-tight">
                                {activeTabObj && <activeTabObj.icon className="w-5 h-5 text-red-600" />}
                                {activeTabObj ? activeTabObj.label : 'Dashboard'}
                            </h2>
                            {isAdmin && (
                                <p className="text-[11px] text-slate-500 font-medium leading-none mt-1">
                                    last updated on : <span className="font-semibold text-slate-700">{lastUpdatedDate || '...'}</span>
                                </p>
                            )}
                        </div>
                    </div>

                    <div className="flex items-center gap-3 lg:gap-4">
                        {/* RESTRICTED VIEW BADGE */}
                        {currentUser.allowedAccount && (
                            <div className="flex items-center bg-orange-50 border border-orange-200/80 px-2.5 py-1 rounded-lg">
                                <span className="text-[10px] uppercase tracking-wider text-orange-600 font-bold mr-1.5">View:</span>
                                <span className="text-xs text-orange-900 font-semibold max-w-[160px] truncate">
                                    {currentUser.allowedAccount}
                                </span>
                            </div>
                        )}

                        {/* MOBILE MENU BUTTON */}
                        <button 
                            onClick={() => setMobileMenuOpen(!mobileMenuOpen)}
                            className="md:hidden p-2 -mr-1 text-slate-600 hover:text-red-600 focus:outline-none"
                        >
                            <User className="w-6 h-6" />
                        </button>

                        {/* DESKTOP USER MENU & LOGOUT ON TOP */}
                        <div className="hidden md:flex items-center gap-3">
                            {/* User Profile Dropdown with Click Toggle */}
                            <div className="relative" ref={userMenuRef}>
                                <button 
                                    onClick={() => setUserDropdownOpen(prev => !prev)}
                                    className="flex items-center gap-2 px-2.5 py-1.5 rounded-xl hover:bg-slate-100 transition-colors focus:outline-none border border-slate-200/60 hover:border-slate-300 cursor-pointer shadow-2xs"
                                >
                                    <div className="w-7 h-7 rounded-full bg-red-100 flex items-center justify-center text-red-700 font-bold text-xs shadow-inner shrink-0">
                                        {currentUser.name.charAt(0).toUpperCase()}
                                    </div>
                                    <div className="hidden lg:block text-left mr-0.5">
                                        <p className="text-xs font-bold text-slate-900 max-w-[120px] truncate leading-tight">{currentUser.name}</p>
                                        <p className="text-[10px] text-slate-500 font-semibold leading-tight">{roleDisplayName}</p>
                                    </div>
                                    <ChevronDown className={`w-3.5 h-3.5 text-slate-400 transition-transform duration-200 ${userDropdownOpen ? 'rotate-180 text-red-600' : ''}`} />
                                </button>
                                
                                {/* Dropdown Panel - Always on Top with z-50 */}
                                {userDropdownOpen && (
                                    <div className="absolute right-0 top-full mt-2 w-60 bg-white rounded-2xl shadow-2xl border border-slate-200/90 z-50 overflow-hidden animate-in fade-in zoom-in-95 duration-150">
                                        <div className="p-3.5 border-b border-slate-100 bg-slate-50/80">
                                            <p className="text-sm font-bold text-slate-900 truncate">{currentUser.name}</p>
                                            <p className="text-xs text-slate-500 font-medium mt-0.5">{roleDisplayName}</p>
                                            {currentUser.allowedAccount && (
                                                <p className="text-[10px] text-orange-700 bg-orange-100 px-2 py-0.5 rounded font-semibold mt-1.5 inline-block truncate max-w-full">
                                                    View: {currentUser.allowedAccount}
                                                </p>
                                            )}
                                        </div>
                                        <div className="p-2 space-y-1">
                                            <button 
                                                onClick={() => { setShowChangePassword(true); setUserDropdownOpen(false); }}
                                                className="w-full flex items-center gap-2.5 px-3 py-2 text-sm font-medium text-slate-700 hover:bg-slate-100 rounded-xl transition-colors text-left cursor-pointer"
                                            >
                                                <Key className="w-4 h-4 text-slate-500 shrink-0" /> Change Password
                                            </button>
                                            <button 
                                                onClick={() => { setUserDropdownOpen(false); handleLogout(); }}
                                                className="w-full flex items-center gap-2.5 px-3 py-2 text-sm font-medium text-red-600 hover:bg-red-50 rounded-xl transition-colors text-left cursor-pointer"
                                            >
                                                <LogOut className="w-4 h-4 text-red-500 shrink-0" /> Sign Out
                                            </button>
                                        </div>
                                    </div>
                                )}
                            </div>

                            {/* Direct Logout Button on Top Header */}
                            <button 
                                onClick={handleLogout}
                                title="Sign Out"
                                className="flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-bold text-red-600 hover:text-white hover:bg-red-600 border border-red-200 hover:border-red-600 transition-all duration-200 shadow-2xs cursor-pointer"
                            >
                                <LogOut className="w-3.5 h-3.5" />
                                <span>Logout</span>
                            </button>
                        </div>
                    </div>
                </header>

                {/* MOBILE USER MENU DROPDOWN */}
                {mobileMenuOpen && (
                    <div className="md:hidden absolute top-[60px] left-0 right-0 bg-white border-b border-slate-200 shadow-lg z-40 p-4">
                        <div className="flex items-center gap-3 mb-4 pb-4 border-b border-slate-100">
                            <div className="w-12 h-12 rounded-full bg-red-100 flex items-center justify-center text-red-700 font-bold text-lg">
                                {currentUser.name.charAt(0).toUpperCase()}
                            </div>
                            <div>
                                <p className="text-base font-bold text-slate-900">{currentUser.name}</p>
                                <p className="text-sm text-slate-500 font-medium">{roleDisplayName}</p>
                            </div>
                        </div>
                        <div className="flex flex-col gap-2">
                            <button 
                                onClick={() => { setShowChangePassword(true); setMobileMenuOpen(false); }}
                                className="w-full flex items-center gap-3 px-4 py-3 bg-gray-50 rounded-lg text-sm font-semibold text-gray-700"
                            >
                                <Key className="w-4 h-4 text-gray-500" /> Change Password
                            </button>
                            <button 
                                onClick={handleLogout}
                                className="w-full flex items-center gap-3 px-4 py-3 bg-red-50 rounded-lg text-sm font-semibold text-red-600"
                            >
                                <LogOut className="w-4 h-4 text-red-500" /> Logout
                            </button>
                        </div>
                    </div>
                )}

                {/* SCROLLABLE MAIN PAGE */}
                <main className="flex-1 overflow-hidden p-3 md:p-4 bg-gray-50 pb-24 md:pb-4 flex flex-col min-h-0">
                    
                    {/* Password Change Modal */}
                    {showChangePassword && loginTypeOf(currentUser) !== 'password' && (
                        <div className="shrink-0 mb-6 p-5 bg-white border border-gray-200 rounded-xl shadow-sm flex items-center justify-between gap-4 max-w-xl">
                            <p className="text-sm font-semibold text-gray-700">You sign in with Google, so there is no separate password here. Change it in your Google account.</p>
                            <button onClick={() => setShowChangePassword(false)} className="bg-gray-100 hover:bg-gray-200 text-gray-800 px-5 py-2.5 rounded-lg text-sm font-bold">Close</button>
                        </div>
                    )}
                    {showChangePassword && loginTypeOf(currentUser) === 'password' && (
                        <div className="shrink-0 mb-6 p-5 bg-white border border-gray-200 rounded-xl shadow-sm flex flex-col sm:flex-row items-start sm:items-end gap-4 max-w-xl mx-auto md:mx-0">
                            <div className="flex-1 w-full">
                                <label htmlFor="current-password" className="block text-sm font-semibold text-gray-700 mb-1">Current Password</label>
                                <input
                                    id="current-password"
                                    type="password"
                                    autoComplete="current-password"
                                    value={currentPassword}
                                    onChange={(e) => setCurrentPassword(e.target.value)}
                                    className="w-full border-gray-300 rounded-lg shadow-sm focus:ring-2 focus:ring-blue-500 focus:border-blue-500 px-4 py-2.5 border transition-shadow mb-3"
                                />
                                <label htmlFor="new-password" className="block text-sm font-semibold text-gray-700 mb-1">New Password</label>
                                <input 
                                    type="password" 
                                    value={newPassword}
                                    onChange={(e) => setNewPassword(e.target.value)}
                                    id="new-password"
                                    autoComplete="new-password"
                                    placeholder="At least 8 characters"
                                    className="w-full border-gray-300 rounded-lg shadow-sm focus:ring-2 focus:ring-blue-500 focus:border-blue-500 px-4 py-2.5 border transition-shadow"
                                />
                            </div>
                            <div className="flex gap-2 w-full sm:w-auto">
                                <button 
                                    onClick={() => setShowChangePassword(false)}
                                    className="flex-1 sm:flex-none bg-gray-100 hover:bg-gray-200 text-gray-800 px-5 py-2.5 rounded-lg text-sm font-bold transition-colors"
                                >
                                    Cancel
                                </button>
                                <button 
                                    onClick={handleChangePassword}
                                    className="flex-1 sm:flex-none bg-blue-600 hover:bg-blue-700 text-white px-5 py-2.5 rounded-lg text-sm font-bold shadow-md shadow-blue-200 transition-colors"
                                >
                                    Save
                                </button>
                            </div>
                        </div>
                    )}

                    <div className="max-w-7xl mx-auto w-full flex-1 min-h-0 flex flex-col">
                        <div style={{ display: (activeTab === 'dashboard' && hasTabAccess('dashboard')) ? 'flex' : 'none' }} className="flex-1 min-h-0 flex-col overflow-y-auto">
                            {activeTab === 'dashboard' && hasTabAccess('dashboard') && <DashboardTab currentUser={currentUser} setActiveTab={handleNavigateTab} />}
                        </div>
                        <div style={{ display: (activeTab === 'users' && hasTabAccess('users')) ? 'flex' : 'none' }} className="flex-1 min-h-0 flex-col">
                            {activeTab === 'users' && hasTabAccess('users') && <UserManagementTab updateTrigger={updateTrigger} currentUser={currentUser} />}
                        </div>
                        <div style={{ display: (activeTab === 'settings' && hasTabAccess('settings')) ? 'flex' : 'none' }} className="flex-1 min-h-0 flex-col overflow-y-auto">
                            {activeTab === 'settings' && hasTabAccess('settings') && <SettingsTab currentUser={currentUser} />}
                        </div>
                        <div style={{ display: (activeTab === 'import' && hasTabAccess('import')) ? 'flex' : 'none' }} className="flex-1 min-h-0 flex-col overflow-y-auto">
                            {activeTab === 'import' && hasTabAccess('import') && <ImportCenter setUpdateTrigger={setUpdateTrigger} currentUser={currentUser} />}
                        </div>
                        <div style={{ display: (activeTab === 'accounts' && hasTabAccess('accounts')) ? 'flex' : 'none' }} className="flex-1 min-h-0 flex-col">
                            {activeTab === 'accounts' && hasTabAccess('accounts') && (
                                <AccountsTab 
                                    updateTrigger={updateTrigger}
                                    setUpdateTrigger={setUpdateTrigger}
                                    allowedAccount={currentUser.allowedAccount}
                                    currentUser={currentUser}
                                    setCurrentUser={handleSetCurrentUser}
                                    navigationParams={tabParams.accounts}
                                />
                            )}
                        </div>
                        <div style={{ display: (activeTab === 'transactions' && hasTabAccess('transactions')) ? 'flex' : 'none' }} className="flex-1 min-h-0 flex-col">
                            {activeTab === 'transactions' && hasTabAccess('transactions') && (
                                <TransactionsTab 
                                    updateTrigger={updateTrigger}
                                    setUpdateTrigger={setUpdateTrigger}
                                    allowedAccount={currentUser.allowedAccount}
                                    currentUser={currentUser}
                                />
                            )}
                        </div>
                        <div style={{ display: (activeTab === 'followups' && hasTabAccess('followups')) ? 'flex' : 'none' }} className="flex-1 min-h-0 flex-col">
                            {activeTab === 'followups' && hasTabAccess('followups') && (
                                <FollowUpsTab 
                                    currentUser={currentUser} 
                                    navigationParams={tabParams.followups} 
                                />
                            )}
                        </div>
                        <div style={{ display: (activeTab === 'employee' && hasTabAccess('employee')) ? 'flex' : 'none' }} className="flex-1 min-h-0 flex-col">
                            {activeTab === 'employee' && hasTabAccess('employee') && (
                                <EmployeeTab 
                                    currentUser={currentUser} 
                                    navigationParams={tabParams.employee} 
                                />
                            )}
                        </div>
                        <div style={{ display: (activeTab === 'tallysync' && hasTabAccess('tallysync')) ? 'flex' : 'none' }} className="flex-1 min-h-0 flex-col">
                            {activeTab === 'tallysync' && hasTabAccess('tallysync') && <TallySyncTab currentUser={currentUser} setUpdateTrigger={setUpdateTrigger} />}
                        </div>
                        <div style={{ display: (activeTab === 'tallyentry' && hasTabAccess('tallyentry')) ? 'flex' : 'none' }} className="flex-1 min-h-0 flex-col">
                            {activeTab === 'tallyentry' && hasTabAccess('tallyentry') && <TallyEntryTab currentUser={currentUser} />}
                        </div>
                    </div>
                </main>
                
                {/* MOBILE BOTTOM NAVIGATION — 4 tabs + "More" sheet when there are more than 5 */}
                {(() => {
                    const MAX_BAR_TABS = 5;
                    const hasOverflow = availableTabs.length > MAX_BAR_TABS;
                    const barTabs = hasOverflow ? availableTabs.slice(0, MAX_BAR_TABS - 1) : availableTabs;
                    const moreTabs = hasOverflow ? availableTabs.slice(MAX_BAR_TABS - 1) : [];
                    const activeInMore = moreTabs.find(t => t.id === activeTab);
                    const goTo = (id) => { setActiveTab(id); setMobileMenuOpen(false); setMobileMoreOpen(false); };

                    // Plain render helper (not a component) so buttons aren't remounted every render
                    const navButton = ({ key, isActive, onClick, Icon, label }) => (
                        <button
                            key={key}
                            type="button"
                            onClick={onClick}
                            className={`flex flex-col items-center justify-center flex-1 min-w-0 py-2 gap-1 rounded-lg ${
                                isActive ? 'text-red-600' : 'text-gray-500 hover:text-gray-900'
                            }`}
                        >
                            <div className={`p-1.5 rounded-full transition-colors ${isActive ? 'bg-red-50' : ''}`}>
                                <Icon className={`w-5 h-5 ${isActive ? 'fill-red-100/50' : ''}`} />
                            </div>
                            <span className={`text-[10px] font-semibold tracking-wide truncate max-w-full px-0.5 ${isActive ? 'text-red-700' : ''}`}>
                                {label}
                            </span>
                        </button>
                    );

                    return (
                        <>
                            {mobileMoreOpen && hasOverflow && (
                                <div className="md:hidden fixed inset-0 z-30" onClick={() => setMobileMoreOpen(false)}>
                                    <div className="absolute inset-0 bg-slate-950/30" />
                                    <div
                                        className="absolute left-0 right-0 bottom-[68px] mx-2 bg-white rounded-2xl shadow-2xl border border-slate-200 p-3 animate-in slide-in-from-bottom-5 duration-150"
                                        onClick={(e) => e.stopPropagation()}
                                    >
                                        <div className="flex items-center justify-between px-1 pb-2 mb-2 border-b border-slate-100">
                                            <span className="text-xs font-extrabold text-slate-500 uppercase tracking-wider">All Menus</span>
                                            <button
                                                type="button"
                                                onClick={() => setMobileMoreOpen(false)}
                                                className="p-1 text-slate-400 hover:text-slate-700 rounded-lg"
                                                aria-label="Close menu"
                                            >
                                                <X className="w-4 h-4" />
                                            </button>
                                        </div>
                                        <div className="grid grid-cols-3 gap-2">
                                            {moreTabs.map(tab => (
                                                <button
                                                    key={tab.id}
                                                    type="button"
                                                    onClick={() => goTo(tab.id)}
                                                    className={`flex flex-col items-center justify-center gap-1.5 py-3 px-1 rounded-xl border text-center ${
                                                        activeTab === tab.id
                                                            ? 'bg-red-50 border-red-200 text-red-700'
                                                            : 'bg-slate-50 border-slate-100 text-slate-700 active:bg-slate-100'
                                                    }`}
                                                >
                                                    <tab.icon className="w-5 h-5" />
                                                    <span className="text-[11px] font-bold leading-tight">{tab.label}</span>
                                                </button>
                                            ))}
                                        </div>
                                    </div>
                                </div>
                            )}

                            <nav className="md:hidden absolute bottom-0 left-0 right-0 bg-white border-t border-gray-200 flex justify-around items-center px-2 pb-safe pt-2 shadow-[0_-4px_6px_-1px_rgba(0,0,0,0.05)] z-40">
                                {barTabs.map(tab => navButton({
                                    key: tab.id,
                                    isActive: activeTab === tab.id && !mobileMoreOpen,
                                    onClick: () => goTo(tab.id),
                                    Icon: tab.icon,
                                    label: tab.label,
                                }))}
                                {hasOverflow && navButton({
                                    key: '__more',
                                    isActive: mobileMoreOpen || Boolean(activeInMore),
                                    onClick: () => { setMobileMenuOpen(false); setMobileMoreOpen(prev => !prev); },
                                    Icon: activeInMore && !mobileMoreOpen ? activeInMore.icon : LayoutGrid,
                                    label: activeInMore && !mobileMoreOpen ? activeInMore.label : 'More',
                                })}
                            </nav>
                        </>
                    );
                })()}
            </div>
        </div>
    );
}

