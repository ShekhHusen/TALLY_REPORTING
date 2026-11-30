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
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const CONFIG_FILE = path.join(DIR, 'proxy-remote.json');
const BIN_DIR = path.join(DIR, 'bin');
const LOCAL_CLOUDFLARED = path.join(BIN_DIR, 'cloudflared.exe');
const CLOUDFLARED_DOWNLOAD_URL =
    'https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe';

// Same public Firebase web config the web app falls back to (src/firebase.js)
const DEFAULT_FIREBASE_PROJECT_ID = 'jbmt-reporting';
const DEFAULT_FIREBASE_API_KEY = 'AIzaSyDxUdNuacE9J08BoebrY4Ax63CD4phZXj4';

// ─────────────────────────────────────────────────────────
// Config + pairing token
// ─────────────────────────────────────────────────────────

export function loadRemoteConfig() {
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
    if (!cfg.firebaseProjectId) { cfg.firebaseProjectId = DEFAULT_FIREBASE_PROJECT_ID; changed = true; }
    if (!cfg.firebaseApiKey) { cfg.firebaseApiKey = DEFAULT_FIREBASE_API_KEY; changed = true; }

    if (changed) {
        try {
            fs.writeFileSync(CONFIG_FILE, JSON.stringify(cfg, null, 2));
        } catch (e) {
            console.error('[REMOTE] Could not save proxy-remote.json:', e.message);
        }
    }

    if (process.env.TALLY_TUNNEL === 'off') cfg.tunnelEnabled = false;
    return cfg;
}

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

async function publishTunnelUrl(cfg, url) {
    const pid = cfg.firebaseProjectId;
    const key = cfg.firebaseApiKey;
    const endpoint =
        `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(pid)}/databases/(default)/documents/system/metadata` +
        `?updateMask.fieldPaths=tallyTunnelUrl&updateMask.fieldPaths=tallyTunnelUpdatedAt&key=${encodeURIComponent(key)}`;

    for (let attempt = 1; attempt <= 5; attempt++) {
        try {
            const res = await fetch(endpoint, {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    fields: {
                        tallyTunnelUrl: { stringValue: url || '' },
                        tallyTunnelUpdatedAt: { stringValue: new Date().toISOString() },
                    },
                }),
                signal: AbortSignal.timeout(15000),
            });
            if (res.ok) {
                console.log(`[REMOTE] Tunnel URL published to Firestore: ${url || '(cleared)'}`);
                return true;
            }
            const text = await res.text().catch(() => '');
            console.error(`[REMOTE] Firestore publish failed (HTTP ${res.status}): ${text.slice(0, 200)}`);
            if (res.status === 403 || res.status === 401) return false; // rules deny — web app will publish instead
        } catch (e) {
            console.error(`[REMOTE] Firestore publish error (attempt ${attempt}):`, e.message);
        }
        await new Promise(r => setTimeout(r, attempt * 3000));
    }
    return false;
}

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
 * @returns {{ getState: () => { status: string, url: string|null, error: string|null } }}
 */
export function startTunnel({ cfg, port }) {
    const state = { status: 'disabled', url: null, error: null };
    if (!cfg.tunnelEnabled || process.platform !== 'win32') {
        return { getState: () => ({ ...state }) };
    }

    let child = null;
    let restartDelay = 5000;

    const setUrl = (url) => {
        if (state.url === url) return;
        state.url = url;
        publishTunnelUrl(cfg, url);
    };

    const run = (exe) => {
        state.status = 'starting';
        state.error = null;
        child = spawn(exe, ['tunnel', '--no-autoupdate', '--url', `http://127.0.0.1:${port}`], {
            windowsHide: true,
            stdio: ['ignore', 'pipe', 'pipe'],
        });

        const onData = (chunk) => {
            const m = chunk.toString().match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/i);
            if (m) {
                state.status = 'online';
                restartDelay = 5000;
                if (m[0] !== state.url) console.log(`[REMOTE] Tunnel online: ${m[0]}`);
                setUrl(m[0]);
            }
        };
        child.stdout.on('data', onData);
        child.stderr.on('data', onData);

        child.on('error', (e) => {
            state.status = 'error';
            state.error = e.message;
        });
        child.on('exit', (code) => {
            child = null;
            state.status = 'restarting';
            console.error(`[REMOTE] cloudflared exited (code ${code}). Restarting in ${restartDelay / 1000}s...`);
            setUrl(null);
            setTimeout(() => run(exe), restartDelay);
            restartDelay = Math.min(restartDelay * 2, 120000);
        });
    };

    const boot = async () => {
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
    for (const sig of ['SIGINT', 'SIGTERM', 'SIGBREAK']) {
        process.on(sig, () => { killChild(); process.exit(0); });
    }

    boot();
    return { getState: () => ({ ...state }) };
}
