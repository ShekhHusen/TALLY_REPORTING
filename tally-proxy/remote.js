/**
 * Remote access for the Tally proxy (office ke bahar se access).
 *
 * - A secret pairing token (stored in proxy-remote.json) protects every request that
 *   does not come from this PC itself.
 * - A Cloudflare quick tunnel (cloudflared) gives the proxy a public HTTPS URL, so the
 *   HTTPS web app (Vercel) can reach it from anywhere. cloudflared is downloaded
 *   automatically on first run if it is not installed.
 * - The current tunnel URL is published to Firestore (system/metadata.tallyTunnelUrl)
 *   so other devices find it without typing anything.
 */

import { spawn, execFileSync } from 'child_process';
import crypto from 'crypto';
import dns from 'dns';
import https from 'https';
import fs from 'fs';
import path from 'path';
import { APP_DIR } from './paths.js';
import { checkFirebaseConfig, firebaseHeaders, parseFirebaseConfig, signInToFirebase } from './firebase-config.js';

const configFile = (dir) => path.join(dir, 'proxy-remote.json');
const BIN_DIR = path.join(APP_DIR, 'bin');
const LOCAL_CLOUDFLARED = path.join(BIN_DIR, 'cloudflared.exe');
const CLOUDFLARED_DOWNLOAD_URL =
    'https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe';

// Used until another project is set (installer, firebase-config.txt or status page)
const DEFAULT_FIREBASE_PROJECT_ID = 'tally-reporting';
const OLD_DEFAULT_FIREBASE_PROJECT_ID = 'jbmt-reporting';
const DEFAULT_FIREBASE_API_KEY = 'AIzaSyCrqNgwRJ0RqZqZRJlETX7nTgwEltCO33g';

// ─────────────────────────────────────────────────────────
// Config + pairing token
// ─────────────────────────────────────────────────────────

/**
 * Settings file (proxy-remote.json) next to the proxy / exe.
 *  token         pairing code for remote devices
 *  tunnelEnabled Cloudflare quick tunnel on/off
 *  tallyPort     TallyPrime's HTTP port (installer reads it from tally.ini)
 *  firebase*      database the Tally link is saved in; firebaseSetByUser = chosen, never replaced by a default
 *  lanAccess     also listen on the office network (Wi-Fi URL); off = localhost only
 */
export function loadRemoteConfig(dir = APP_DIR) {
    const CONFIG_FILE = configFile(dir);
    let cfg = {};
    try {
        cfg = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
    } catch { /* first run */ }

    let changed = false;
    if (!cfg.token) {
        // 12 chars, URL-safe — easy to copy/paste as a pairing code
        cfg.token = crypto.randomBytes(9).toString('base64url');
        changed = true;
    }
    if (cfg.tunnelEnabled === undefined) { cfg.tunnelEnabled = true; changed = true; }
    // Installed PCs saved the previous project as the default — move them to the new one
    // (the pairing code stays). A project set by hand is left alone.
    if (!cfg.firebaseSetByUser && cfg.firebaseProjectId === OLD_DEFAULT_FIREBASE_PROJECT_ID) {
        cfg.firebaseProjectId = DEFAULT_FIREBASE_PROJECT_ID;
        cfg.firebaseApiKey = DEFAULT_FIREBASE_API_KEY;
        changed = true;
    }
    if (!cfg.firebaseProjectId) { cfg.firebaseProjectId = DEFAULT_FIREBASE_PROJECT_ID; changed = true; }
    if (!cfg.firebaseApiKey) { cfg.firebaseApiKey = DEFAULT_FIREBASE_API_KEY; changed = true; }

    if (changed) saveRemoteConfig(cfg, dir);

    if (process.env.TALLY_TUNNEL === 'off') cfg.tunnelEnabled = false;
    return cfg;
}

export function saveRemoteConfig(cfg, dir = APP_DIR) {
    try {
        fs.writeFileSync(configFile(dir), JSON.stringify(cfg, null, 2));
    } catch (e) {
        console.error('[REMOTE] Could not save proxy-remote.json:', e.message);
    }
}

// Result of the last attempt to save the link, for the status page: null | 'ok' | 'denied' | 'error'
let lastPublish = null;

/** Switch the settings to another project. A login belongs to one project, so it goes too. */
export function setFirebaseProject(cfg, { projectId, apiKey }) {
    if (cfg.firebaseProjectId !== projectId) {
        delete cfg.firebaseRefreshToken;
        delete cfg.firebaseLogin;
    }
    Object.assign(cfg, { firebaseProjectId: projectId, firebaseApiKey: apiKey, firebaseSetByUser: true });
}

/**
 * Save what was entered on the status page: a config, a login, or both. Everything is
 * checked first, so a mistake leaves the working settings alone.
 * @param {{ config?: string, username?: string, password?: string }} input
 */
export async function applyFirebaseSettings(cfg, input, { tunnel, dir = APP_DIR } = {}) {
    const next = (input.config || '').trim()
        ? parseFirebaseConfig(input.config)
        : { projectId: cfg.firebaseProjectId, apiKey: cfg.firebaseApiKey };
    await checkFirebaseConfig(next);
    const login = input.username || input.password ? await signInToFirebase(next, input.username, input.password) : null;

    const old = { ...cfg };
    const url = tunnel?.getState().url;
    setFirebaseProject(cfg, next);
    lastPublish = null;
    if (login) {
        cfg.firebaseLogin = login.username;
        cfg.firebaseRefreshToken = login.refreshToken;
    }
    saveRemoteConfig(cfg, dir);

    if (url) {
        // Leave no dead link in the old database, then tell devices of the new one
        if (old.firebaseProjectId !== next.projectId) await clearTunnelUrlIfOurs(old, [url]).catch(() => false);
        await publishTunnelUrl(cfg, url, { attempts: 2 });
    }
}

/** What the status page may show. Never the refresh token. */
export const firebaseStatus = (cfg) => ({ projectId: cfg.firebaseProjectId, login: cfg.firebaseLogin || null, publish: lastPublish });

export function tokenMatches(expected, given) {
    if (!expected || !given) return false;
    const a = Buffer.from(String(expected));
    const b = Buffer.from(String(given));
    return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/** True for requests that did not originate on this PC (LAN clients or anything via the tunnel). */
export function isRemoteRequest(req) {
    const ip = req.socket?.remoteAddress || '';
    const loopback = ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
    // cloudflared connects from localhost, but Cloudflare always adds these headers
    const viaTunnel = !!(req.headers['cf-ray'] || req.headers['cf-connecting-ip']);
    return !loopback || viaTunnel;
}

// ─────────────────────────────────────────────────────────
// Firestore publish (REST, no SDK needed)
// ─────────────────────────────────────────────────────────

const metadataUrl = (cfg) =>
    `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(cfg.firebaseProjectId)}/databases/(default)/documents/system/metadata`;

/**
 * Write the tunnel URL ('' = clear) to Firestore system/metadata.
 * @param {{ attempts?: number }} [opts] fewer attempts when shutting down
 */
export async function publishTunnelUrl(cfg, url, { attempts = 5 } = {}) {
    const endpoint = `${metadataUrl(cfg)}?updateMask.fieldPaths=tallyTunnelUrl&updateMask.fieldPaths=tallyTunnelUpdatedAt&key=${encodeURIComponent(cfg.firebaseApiKey)}`;

    for (let attempt = 1; attempt <= attempts; attempt++) {
        try {
            const res = await fetch(endpoint, {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json', ...(await firebaseHeaders(cfg)) },
                body: JSON.stringify({
                    fields: {
                        tallyTunnelUrl: { stringValue: url || '' },
                        tallyTunnelUpdatedAt: { stringValue: new Date().toISOString() },
                    },
                }),
                signal: AbortSignal.timeout(attempts > 1 ? 15000 : 4000),
            });
            if (res.ok) {
                lastPublish = 'ok';
                console.log(`[REMOTE] Tunnel URL published to Firestore: ${url || '(cleared)'}`);
                return true;
            }
            const text = await res.text().catch(() => '');
            console.error(`[REMOTE] Firestore publish failed (HTTP ${res.status}): ${text.slice(0, 200)}`);
            lastPublish = res.status === 403 || res.status === 401 ? 'denied' : 'error';
            if (lastPublish === 'denied') return false; // rules need a login — web app will publish instead
        } catch (e) {
            lastPublish = 'error';
            console.error(`[REMOTE] Firestore publish error (attempt ${attempt}):`, e.message);
        }
        if (attempt < attempts) await new Promise(r => setTimeout(r, attempt * 3000));
    }
    return false;
}

/** Current tunnel URL in Firestore; null if it can't be read. */
async function readPublishedUrl(cfg) {
    try {
        const res = await fetch(`${metadataUrl(cfg)}?mask.fieldPaths=tallyTunnelUrl&key=${encodeURIComponent(cfg.firebaseApiKey)}`, {
            headers: await firebaseHeaders(cfg),
            signal: AbortSignal.timeout(4000),
        });
        if (!res.ok) return null;
        const data = await res.json();
        return data?.fields?.tallyTunnelUrl?.stringValue || '';
    } catch {
        return null;
    }
}

/**
 * Clear the published URL, but only if it is one of ours — another Tally PC may have
 * published its own URL since.
 */
export async function clearTunnelUrlIfOurs(cfg, ourUrls, { attempts = 1 } = {}) {
    const mine = (ourUrls || []).filter(Boolean);
    if (mine.length === 0) return false;
    const current = await readPublishedUrl(cfg);
    if (current === '') return true;                        // already empty
    if (current !== null && !mine.includes(current)) return false; // someone else's
    return publishTunnelUrl(cfg, '', { attempts });
}

// ─────────────────────────────────────────────────────────
// New tunnel → wait until it really works before telling anyone
// ─────────────────────────────────────────────────────────

// Public resolvers: checking through them doesn't make the office router cache
// "name not found" for the brand-new hostname (that caused 1–2 minute failures).
const publicDns = new dns.promises.Resolver({ timeout: 3000, tries: 1 });
publicDns.setServers(['1.1.1.1', '8.8.8.8', '1.0.0.1']);

/** GET {url}/health through Cloudflare, connecting to a known IP (no local DNS lookup). */
function tunnelHealthOk(url, ip, token) {
    return new Promise((resolve) => {
        const lookup = (_host, opts, cb) => (opts && opts.all ? cb(null, [{ address: ip, family: 4 }]) : cb(null, ip, 4));
        const req = https.get(new URL('/health', url), {
            lookup,
            headers: { 'X-Tally-Token': token || '' },
            timeout: 8000,
        }, (res) => {
            res.resume();
            resolve(res.statusCode === 200);
        });
        req.on('timeout', () => { req.destroy(); resolve(false); });
        req.on('error', () => resolve(false));
    });
}

/**
 * Wait until the quick-tunnel hostname exists in public DNS and requests reach this proxy.
 * @returns {Promise<boolean>} false on timeout or when cancelled
 */
async function waitUntilReachable(url, token, isCancelled, timeoutMs = 180000) {
    const host = new URL(url).hostname;
    const end = Date.now() + timeoutMs;
    while (Date.now() < end && !isCancelled()) {
        try {
            const ips = await publicDns.resolve4(host);
            if (ips.length > 0 && await tunnelHealthOk(url, ips[0], token)) return true;
        } catch { /* not in DNS yet */ }
        await new Promise(r => setTimeout(r, 3000));
    }
    return false;
}

const withTimeout = (promise, ms) => Promise.race([promise, new Promise(r => setTimeout(() => r(false), ms))]);

// ─────────────────────────────────────────────────────────
// cloudflared discovery / download
// ─────────────────────────────────────────────────────────

function findCloudflared() {
    const candidates = [
        process.env.CLOUDFLARED_PATH,
        LOCAL_CLOUDFLARED,
        'C:\\Program Files (x86)\\cloudflared\\cloudflared.exe',
        'C:\\Program Files\\cloudflared\\cloudflared.exe',
    ].filter(Boolean);
    for (const p of candidates) {
        if (fs.existsSync(p)) return p;
    }
    try {
        const out = execFileSync('where', ['cloudflared'], { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
        const first = out.split(/\r?\n/).find(Boolean);
        if (first && fs.existsSync(first.trim())) return first.trim();
    } catch { /* not on PATH */ }
    return null;
}

async function downloadCloudflared() {
    console.log('[REMOTE] cloudflared not found — downloading official build from GitHub...');
    fs.mkdirSync(BIN_DIR, { recursive: true });
    const res = await fetch(CLOUDFLARED_DOWNLOAD_URL, { redirect: 'follow', signal: AbortSignal.timeout(180000) });
    if (!res.ok) throw new Error(`Download failed: HTTP ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length < 1_000_000 || buf[0] !== 0x4d || buf[1] !== 0x5a) {
        throw new Error('Downloaded file is not a Windows executable');
    }
    const tmp = `${LOCAL_CLOUDFLARED}.part`;
    fs.writeFileSync(tmp, buf);
    fs.renameSync(tmp, LOCAL_CLOUDFLARED);
    console.log(`[REMOTE] cloudflared saved to ${LOCAL_CLOUDFLARED}`);
    return LOCAL_CLOUDFLARED;
}

// ─────────────────────────────────────────────────────────
// Tunnel lifecycle
// ─────────────────────────────────────────────────────────

/**
 * Starts (and keeps restarting) a Cloudflare quick tunnel to the proxy.
 *
 *  - A new URL is published only after it resolves in public DNS and answers through
 *    Cloudflare (status 'verifying' until then), so other devices never try a link
 *    that doesn't work yet.
 *  - The URL is cleared from Firestore when the tunnel stops, when the proxy shuts down
 *    (shutdown()), and at the next start if the previous run ended without clearing
 *    (crash / power cut) — but only while it is still our URL.
 *
 * @returns {{ getState: () => { status: string, url: string|null, error: string|null }, shutdown: () => Promise<void> }}
 */
export function startTunnel({ cfg, port }) {
    const state = { status: 'disabled', url: null, error: null };
    if (!cfg.tunnelEnabled || process.platform !== 'win32') {
        return { getState: () => ({ ...state }), shutdown: async () => {} };
    }

    let child = null;
    let restartDelay = 5000;
    let generation = 0;     // bumps whenever the current tunnel is gone
    let stopping = false;
    let pendingUrl = null;

    // Leftover URL from a run that ended without cleaning up
    const startupClear = cfg.lastTunnelUrl
        ? clearTunnelUrlIfOurs(cfg, [cfg.lastTunnelUrl], { attempts: 2 }).catch(() => false)
        : Promise.resolve(true);

    const rememberUrl = (url) => {
        cfg.lastTunnelUrl = url || '';
        saveRemoteConfig(cfg);
    };

    const publish = async (url) => {
        await startupClear;
        state.url = url;
        rememberUrl(url);
        await publishTunnelUrl(cfg, url);
    };

    const unpublish = async () => {
        const old = state.url;
        state.url = null;
        if (!old) return;
        const cleared = await clearTunnelUrlIfOurs(cfg, [old]);
        if (cleared) rememberUrl('');
    };

    const run = (exe) => {
        if (stopping) return;
        state.status = 'starting';
        state.error = null;
        child = spawn(exe, ['tunnel', '--no-autoupdate', '--url', `http://127.0.0.1:${port}`], {
            windowsHide: true,
            stdio: ['ignore', 'pipe', 'pipe'],
        });

        const onData = (chunk) => {
            const m = chunk.toString().match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/i);
            if (!m || m[0] === state.url || m[0] === pendingUrl) return;
            const url = m[0];
            const gen = ++generation;
            pendingUrl = url;
            state.status = 'verifying';
            console.log(`[REMOTE] Tunnel created: ${url} — waiting until it is reachable...`);
            const t0 = Date.now();
            waitUntilReachable(url, cfg.token, () => gen !== generation || stopping).then(async (ok) => {
                if (gen !== generation || stopping) return;
                pendingUrl = null;
                state.status = 'online';
                restartDelay = 5000;
                const secs = Math.round((Date.now() - t0) / 1000);
                console.log(ok
                    ? `[REMOTE] Tunnel online after ${secs}s: ${url}`
                    : `[REMOTE] Tunnel not confirmed after ${secs}s — publishing anyway: ${url}`);
                await publish(url);
            });
        };
        child.stdout.on('data', onData);
        child.stderr.on('data', onData);

        child.on('error', (e) => {
            state.status = 'error';
            state.error = e.message;
        });
        child.on('exit', (code) => {
            child = null;
            generation++;
            pendingUrl = null;
            if (stopping) return;
            state.status = 'restarting';
            console.error(`[REMOTE] cloudflared exited (code ${code}). Restarting in ${restartDelay / 1000}s...`);
            unpublish();
            setTimeout(() => run(exe), restartDelay);
            restartDelay = Math.min(restartDelay * 2, 120000);
        });
    };

    const boot = async () => {
        if (stopping) return;
        try {
            let exe = findCloudflared();
            if (!exe) {
                state.status = 'downloading';
                exe = await downloadCloudflared();
            }
            run(exe);
        } catch (e) {
            state.status = 'error';
            state.error = e.message;
            console.error('[REMOTE] Tunnel could not start:', e.message, '— retrying in 60s');
            setTimeout(boot, 60000);
        }
    };

    const killChild = () => { try { child?.kill(); } catch { /* ignore */ } };
    process.on('exit', killChild);

    /** Stop cloudflared and clear our URL (max ~5 s). */
    const shutdown = async () => {
        if (stopping) return;
        stopping = true;
        generation++;
        killChild();
        state.status = 'stopped';
        await withTimeout(unpublish(), 5000);
    };

    boot();
    return { getState: () => ({ ...state }), shutdown };
}
