/**
 * useTallyConnection — zero-touch connection to TallyPrime via the tally-proxy.
 *
 * Keeps looking for Tally forever (no "Test Connection" click needed):
 *   - disconnected: retries every 3s (10s after ~2 min), and instantly when the
 *     tab regains focus, becomes visible, the network comes back, or the Tally PC
 *     publishes a new tunnel URL.
 *   - connected: heartbeat every 4s (15s when the tab is hidden) that refreshes the
 *     list of open companies and drops back to retry mode if Tally/proxy goes away.
 *
 * On the Tally PC it talks to http://localhost:3001. On any other device it uses the
 * Cloudflare tunnel URL the proxy publishes to Firestore (system/metadata.tallyTunnelUrl),
 * authenticated with a one-time pairing code.
 *
 * status: 'searching' | 'proxy-offline' | 'unauthorized' | 'tally-closed' | 'connected'
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { doc, onSnapshot, setDoc } from 'firebase/firestore';
import { db } from '../firebase';
import {
    testConnection,
    discoverTallyEndpoint,
    probeProxy,
    isLoopbackUrl,
    getSavedTallyUrl,
    saveTallyUrl,
    getSavedCompany,
    saveCompany,
    getPairingCode,
    savePairingCode,
} from '../utils/tallyService';

const RETRY_FAST_MS = 3000;
const RETRY_SLOW_MS = 10000;
const FAST_RETRY_ATTEMPTS = 40; // ~2 minutes of fast retries
const HEARTBEAT_MS = 4000;
const HEARTBEAT_HIDDEN_MS = 15000;

const isHidden = () => typeof document !== 'undefined' && document.visibilityState === 'hidden';
const isTunnelUrl = (u) => /\.trycloudflare\.com/i.test(u || '');

export default function useTallyConnection() {
    const [tallyUrl, setTallyUrlState] = useState(() => getSavedTallyUrl());
    const [status, setStatus] = useState('searching');
    const [companies, setCompanies] = useState([]);
    const [selectedCompany, setSelectedCompanyState] = useState(() => getSavedCompany());
    const [error, setError] = useState('');
    const [checking, setChecking] = useState(false);
    const [lastCheckedAt, setLastCheckedAt] = useState(null);
    const [pairingCode, setPairingCodeState] = useState(() => getPairingCode());
    // Only filled on the Tally PC: { status, url, error, token } of the Cloudflare tunnel
    const [remoteInfo, setRemoteInfo] = useState(null);
    const [publishedTunnelUrl, setPublishedTunnelUrl] = useState('');

    const urlRef = useRef(tallyUrl);
    const statusRef = useRef('searching');
    const selectedRef = useRef(selectedCompany);
    const sharedUrlRef = useRef('');
    const tunnelUrlRef = useRef('');
    const publishAttemptRef = useRef('');
    const inFlightRef = useRef(false);
    const failStreakRef = useRef(0);
    const timerRef = useRef(null);
    const disposedRef = useRef(false);
    const genRef = useRef(0); // bumps on every mount so stale async checks are ignored
    const pendingRef = useRef(false); // a re-check was requested while one was in flight
    const checkRef = useRef(null);

    const setSelected = useCallback((name) => {
        selectedRef.current = name;
        setSelectedCompanyState(name);
        saveCompany(name);
    }, []);

    const applyCompanies = useCallback((list) => {
        setCompanies(list);
        if (list.length === 0) {
            if (selectedRef.current !== '') setSelected('');
        } else if (!selectedRef.current || !list.includes(selectedRef.current)) {
            setSelected(list[0]);
        }
    }, [setSelected]);

    const updateStatus = useCallback((next) => {
        statusRef.current = next;
        setStatus(next);
    }, []);

    const switchUrl = useCallback((url) => {
        if (url === urlRef.current) return;
        urlRef.current = url;
        setTallyUrlState(url);
    }, []);

    /** Tally PC only: keep tunnel info fresh; publish the URL if the proxy couldn't. */
    const applyRemote = useCallback((remote) => {
        if (!remote || remote.token === undefined) return; // not on the Tally PC
        setRemoteInfo(remote);
        // Only a verified link (status online) — never one that doesn't resolve yet
        const url = remote.status === 'online' ? (remote.url || '') : '';
        if (url && url !== tunnelUrlRef.current && url !== publishAttemptRef.current) {
            publishAttemptRef.current = url;
            setDoc(doc(db, 'system', 'metadata'), {
                tallyTunnelUrl: url,
                tallyTunnelUpdatedAt: new Date().toISOString(),
            }, { merge: true }).catch(() => { /* proxy publishes too; ignore */ });
        }
    }, []);

    const schedule = useCallback(() => {
        if (disposedRef.current) return;
        clearTimeout(timerRef.current);
        let delay;
        if (statusRef.current === 'connected') {
            delay = isHidden() ? HEARTBEAT_HIDDEN_MS : HEARTBEAT_MS;
        } else {
            delay = failStreakRef.current < FAST_RETRY_ATTEMPTS ? RETRY_FAST_MS : RETRY_SLOW_MS;
        }
        timerRef.current = setTimeout(() => checkRef.current?.(), delay);
    }, []);

    const check = useCallback(async () => {
        if (disposedRef.current) return;
        if (inFlightRef.current) { pendingRef.current = true; return; }
        inFlightRef.current = true;
        pendingRef.current = false;
        const gen = genRef.current;
        const stale = () => disposedRef.current || gen !== genRef.current;
        setChecking(true);
        try {
            // Fast path: already connected → a single company-list request is the heartbeat.
            if (statusRef.current === 'connected') {
                const res = await testConnection(urlRef.current);
                if (stale()) return;
                if (res.connected) {
                    applyCompanies(res.companies || []);
                    setError('');
                    failStreakRef.current = 0;
                    if (isLoopbackUrl(urlRef.current)) {
                        // Cheap: proxy answers /health from cache right after a successful request
                        const probe = await probeProxy(urlRef.current);
                        if (!stale()) applyRemote(probe.remote);
                    }
                    return;
                }
            }

            const result = await discoverTallyEndpoint({
                savedUrl: urlRef.current,
                sharedUrl: sharedUrlRef.current,
                tunnelUrl: tunnelUrlRef.current,
            });
            if (stale()) return;

            if (result.state !== 'proxy-offline') switchUrl(result.url);
            applyRemote(result.remote);

            if (result.state === 'connected') {
                saveTallyUrl(result.url);
                applyCompanies(result.companies);
                setError('');
                failStreakRef.current = 0;
            } else {
                setCompanies([]);
                setError(result.error || '');
                failStreakRef.current += 1;
            }
            updateStatus(result.state);
        } catch (err) {
            if (!stale()) {
                setError(err?.message || 'Connection check failed');
                failStreakRef.current += 1;
                if (statusRef.current === 'connected' || statusRef.current === 'searching') {
                    updateStatus('proxy-offline');
                }
            }
        } finally {
            if (gen === genRef.current) {
                inFlightRef.current = false;
                if (!disposedRef.current) {
                    setChecking(false);
                    setLastCheckedAt(new Date());
                    if (pendingRef.current) {
                        pendingRef.current = false;
                        clearTimeout(timerRef.current);
                        timerRef.current = setTimeout(() => checkRef.current?.(), 0);
                    } else {
                        schedule();
                    }
                }
            }
        }
    }, [applyCompanies, applyRemote, schedule, switchUrl, updateStatus]);

    // Keep the latest check() reachable from timers/listeners (must run before the loop effect below)
    useEffect(() => { checkRef.current = check; }, [check]);

    /** Check right now (button click, tab focus, network back). */
    const reconnectNow = useCallback(() => {
        clearTimeout(timerRef.current);
        failStreakRef.current = 0;
        checkRef.current?.();
    }, []);

    /** Manually point to a different proxy URL (config modal). */
    const setTallyUrl = useCallback((url) => {
        const clean = (url || '').trim();
        if (!clean) return;
        switchUrl(clean);
        saveTallyUrl(clean);
        if (statusRef.current === 'connected') updateStatus('searching');
        reconnectNow();
    }, [reconnectNow, switchUrl, updateStatus]);

    /** One-time pairing code for remote devices (copied from the Tally PC). */
    const setPairingCode = useCallback((code) => {
        savePairingCode(code);
        setPairingCodeState((code || '').trim());
        reconnectNow();
    }, [reconnectNow]);

    // Start the loop + wake-up listeners
    useEffect(() => {
        genRef.current += 1;
        disposedRef.current = false;
        inFlightRef.current = false;
        checkRef.current?.();

        const wake = () => {
            if (statusRef.current !== 'connected' || !isHidden()) reconnectNow();
        };
        const onVisibility = () => { if (!isHidden()) wake(); };
        window.addEventListener('focus', wake);
        window.addEventListener('online', wake);
        document.addEventListener('visibilitychange', onVisibility);

        return () => {
            disposedRef.current = true;
            clearTimeout(timerRef.current);
            window.removeEventListener('focus', wake);
            window.removeEventListener('online', wake);
            document.removeEventListener('visibilitychange', onVisibility);
        };
    }, [reconnectNow]);

    // Live endpoint info from Firestore: tunnel URL changes every time the proxy restarts.
    useEffect(() => {
        let unsub = () => {};
        try {
            unsub = onSnapshot(doc(db, 'system', 'metadata'), (snap) => {
                const data = snap.exists() ? snap.data() : {};
                sharedUrlRef.current = data.tallyEndpointUrl || '';
                const tunnel = data.tallyTunnelUrl || '';
                const changed = tunnel !== tunnelUrlRef.current;
                tunnelUrlRef.current = tunnel;
                setPublishedTunnelUrl(tunnel);
                if (!changed) return;

                // A remote device pointing at an old tunnel → jump straight to the new one
                if (tunnel && isTunnelUrl(urlRef.current) && urlRef.current !== tunnel) {
                    switchUrl(tunnel);
                    if (statusRef.current === 'connected') updateStatus('searching');
                }
                if (statusRef.current !== 'connected' || !isLoopbackUrl(urlRef.current)) reconnectNow();
            }, () => { /* offline or rules denied — ignore */ });
        } catch { /* Firestore unavailable */ }
        return () => unsub();
    }, [reconnectNow, switchUrl, updateStatus]);

    return {
        status,
        isConnected: status === 'connected',
        checking,
        error,
        companies,
        selectedCompany,
        setSelectedCompany: setSelected,
        tallyUrl,
        setTallyUrl,
        reconnectNow,
        lastCheckedAt,
        pairingCode,
        setPairingCode,
        remoteInfo,
        publishedTunnelUrl,
        isRemote: !isLoopbackUrl(tallyUrl),
    };
}
