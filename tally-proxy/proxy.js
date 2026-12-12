/**
 * Tally CORS Proxy Server — startProxy() is used by both `node server.js` (dev) and
 * the single-file JBTTallyConnector.exe (see connector.js).
 *
 * A robust Express proxy that forwards XML requests to TallyPrime on port 9000
 * while enforcing:
 * 1. Single-flight sequential request queue (prevents Tally c0000005 Memory Access Violation crashes from concurrent requests).
 * 2. Connection: close (prevents hanging persistent sockets when companies are opened or closed in Tally).
 * 3. 40ms breathing delay between requests for Tally's single-threaded C++ engine.
 * 4. Full CORS support for web browsers.
 */

import express from 'express';
import cors from 'cors';
import os from 'os';
import { applyFirebaseSettings, firebaseStatus, loadRemoteConfig, startTunnel, isRemoteRequest, tokenMatches } from './remote.js';
import { IS_SEA, CONNECTOR_VERSION } from './paths.js';
import { renderStatusPage } from './status-page.js';

export const PROXY_PORT = parseInt(process.env.PROXY_PORT || '3001', 10);
const PROXY_VERSION = '2.5.0';

export function startProxy() {
    const remoteCfg = loadRemoteConfig();
    // The exe listens on this PC only by default (no Windows Firewall popup); remote devices
    // come in through the Cloudflare tunnel. Set "lanAccess": true to also allow the Wi-Fi URL.
    const lanAccess = remoteCfg.lanAccess !== undefined ? !!remoteCfg.lanAccess : !IS_SEA;
    const PROXY_HOST = process.env.PROXY_HOST || (lanAccess ? '0.0.0.0' : '127.0.0.1');
    const TALLY_HOST = process.env.TALLY_HOST || 'localhost';
    const TALLY_PORT = parseInt(process.env.TALLY_PORT || remoteCfg.tallyPort || '9000', 10);
    const TALLY_URL = `http://${TALLY_HOST}:${TALLY_PORT}`;
    let tunnel = { getState: () => ({ status: 'disabled', url: null, error: null }) };

    const app = express();

    // Chrome Private / Local Network Access: an HTTPS public site (e.g. Vercel) calling
    // http://localhost needs this header on the preflight, otherwise the browser blocks it.
    app.use((req, res, next) => {
        if (req.headers['access-control-request-private-network']) {
            res.setHeader('Access-Control-Allow-Private-Network', 'true');
        }
        next();
    });

    // Enable CORS for all origins
    app.use(cors({
        origin: '*',
        methods: ['GET', 'POST', 'OPTIONS'],
        allowedHeaders: ['Content-Type', 'Accept', 'X-Tally-Token'],
    }));

    // Remote callers (LAN or Cloudflare tunnel) must send the pairing token.
    // Requests made on this PC itself (localhost) don't need it.
    app.use((req, res, next) => {
        if (req.method === 'OPTIONS' || !isRemoteRequest(req)) return next();
        if (tokenMatches(remoteCfg.token, req.headers['x-tally-token'])) return next();
        res.status(401).json({
            error: 'unauthorized',
            authRequired: true,
            detail: 'Pairing code missing or wrong. Copy it from the Tally PC (Tally Sync → Configure).',
        });
    });

    // Parse request body as raw text (XML)
    app.use(express.text({ type: '*/*', limit: '50mb' }));

    // Sequential queue to guarantee Tally receives ONLY 1 request at a time
    let requestQueue = Promise.resolve();

    function runSequentially(task) {
        const result = requestQueue.then(async () => {
            try {
                return await task();
            } finally {
                // Brief 40ms breathing gap between requests allows Tally's engine
                // to flush file buffers and avoid memory access conflicts
                await new Promise(resolve => setTimeout(resolve, 40));
            }
        });
        // Keep queue chain alive even if a task rejects
        requestQueue = result.catch(() => {});
        return result;
    }

    // Timestamp of the last successful Tally response (any request). Lets /health answer
    // instantly without sending Tally an extra request while it is busy.
    let lastTallyOkAt = 0;
    const HEALTH_FRESH_MS = 5000;

    function getNetworkIps() {
        const ips = [];
        for (const list of Object.values(os.networkInterfaces())) {
            for (const iface of list || []) {
                if (iface.family === 'IPv4' && !iface.internal) ips.push(iface.address);
            }
        }
        return ips;
    }

    // Health check endpoint with Tally reachability test (goes through the safe queue)
    app.get('/health', async (req, res) => {
        let tallyReachable = false;
        let latencyMs = null;

        if (Date.now() - lastTallyOkAt < HEALTH_FRESH_MS) {
            tallyReachable = true;
        } else {
            try {
                const start = Date.now();
                const ok = await runSequentially(async () => {
                    const testRes = await fetch(TALLY_URL, {
                        method: 'GET',
                        headers: { 'Connection': 'close' },
                        signal: AbortSignal.timeout(2500),
                    });
                    await testRes.text().catch(() => '');
                    return testRes.ok;
                });
                if (ok) {
                    tallyReachable = true;
                    latencyMs = Date.now() - start;
                    lastTallyOkAt = Date.now();
                }
            } catch {
                tallyReachable = false;
            }
        }

        res.json({
            status: 'ok',
            service: 'tally-proxy',
            version: PROXY_VERSION,
            runtime: IS_SEA ? 'exe' : 'node',
            connectorVersion: IS_SEA ? CONNECTOR_VERSION : null,
            tallyPort: TALLY_PORT,
            pid: process.pid,
            proxy: `http://localhost:${PROXY_PORT}`,
            tallyTarget: TALLY_URL,
            tallyReachable,
            latencyMs,
            networkIps: getNetworkIps(),
            // Pairing code + tunnel URL are only revealed to the browser on this PC
            remote: isRemoteRequest(req)
                ? { authorized: true }
                : { ...tunnel.getState(), token: remoteCfg.token, firebase: firebaseStatus(remoteCfg) },
            timestamp: new Date().toISOString(),
        });
    });

    // Forward POST requests to Tally sequentially with Connection: close
    app.post(['/', '/tally'], (req, res) => {
        // Older web app versions ask for the TDL's own collection. If the TDL isn't loaded,
        // Tally pops "Could not find description!" and quits — so answer it here instead.
        if (typeof req.body === 'string' && /<ID>\s*JBTWebSyncInfo\s*<\/ID>/i.test(req.body)) {
            res.set('Content-Type', 'text/xml; charset=utf-8');
            return res.send('<ENVELOPE></ENVELOPE>');
        }
        runSequentially(async () => {
            const controller = new AbortController();
            const timeoutId = setTimeout(() => controller.abort(), 35000);

            try {
                const response = await fetch(TALLY_URL, {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'text/xml',
                        'Connection': 'close', // Do not hold persistent Keep-Alive socket in Tally
                    },
                    body: req.body,
                    signal: controller.signal,
                });

                clearTimeout(timeoutId);

                if (!response.ok) {
                    console.error(`[PROXY] Tally returned HTTP ${response.status}`);
                    return res.status(response.status).send(`Tally error: ${response.status} ${response.statusText}`);
                }

                const contentType = response.headers.get('content-type') || 'text/xml';
                const data = await response.text();
                lastTallyOkAt = Date.now();

                res.set('Content-Type', contentType);
                res.send(data);

                const size = Buffer.byteLength(data, 'utf-8');
                const sizeStr = size > 1024 ? `${(size / 1024).toFixed(1)} KB` : `${size} B`;
                console.log(`[PROXY] ✓ ${req.method} → Tally | Response: ${sizeStr}`);
            } catch (error) {
                clearTimeout(timeoutId);
                console.error(`[PROXY] ✗ Error forwarding to Tally:`, error.message);

                if (error.name === 'AbortError') {
                    return res.status(504).json({
                        error: 'Tally request timed out',
                        detail: 'TallyPrime took too long to respond. It may be showing a modal or busy.',
                        tallyUrl: TALLY_URL,
                    });
                }

                if (error.message.includes('ECONNREFUSED') || error.message.includes('fetch failed')) {
                    return res.status(502).json({
                        error: 'Cannot connect to TallyPrime',
                        detail: `Failed to reach ${TALLY_URL}. Is TallyPrime running?`,
                        tallyUrl: TALLY_URL,
                    });
                }

                res.status(500).json({
                    error: 'Proxy internal error',
                    detail: error.message,
                });
            }
        });
    });

    // GET request handler — on this PC a browser gets the status page, everything else JSON
    app.get('/', (req, res) => {
        if (!isRemoteRequest(req) && req.accepts(['json', 'html']) === 'html') {
            res.set('Content-Type', 'text/html; charset=utf-8');
            res.set('Cache-Control', 'no-store');
            return res.send(renderStatusPage());
        }
        res.json({
            service: 'Tally CORS Proxy',
            status: 'running',
            queueMode: 'sequential-safe',
            usage: 'Send POST requests with XML body to this URL',
            tallyTarget: TALLY_URL,
            healthEndpoint: '/health',
        });
    });

    // Clean stop: close cloudflared and clear our tunnel URL from Firestore, so other
    // devices don't keep trying a dead link. Used by Ctrl+C, the exe's --stop/update/uninstall.
    let shuttingDown = false;
    const shutdownAndExit = async (why) => {
        if (shuttingDown) return;
        shuttingDown = true;
        console.log(`[PROXY] Stopping (${why})...`);
        try { server.close(); } catch { /* ignore */ }
        await Promise.race([
            tunnel.shutdown?.(),
            new Promise(r => setTimeout(r, 6000)),
        ]).catch(() => {});
        process.exit(0);
    };

    // Only from this PC, and only with a header browsers can't send cross-origin
    // (it is not in the CORS allow list), so no web page can stop the connector.
    app.post('/__shutdown', (req, res) => {
        if (isRemoteRequest(req) || req.headers['x-jbt-control'] !== 'shutdown') {
            return res.status(403).json({ error: 'forbidden' });
        }
        res.json({ ok: true });
        setImmediate(() => shutdownAndExit('shutdown request'));
    });

    // Change the Firebase project / login from the status page. Same guard as above, plus the
    // Host check: a page on another name that resolves to this PC must not get in.
    app.post('/__firebase', async (req, res) => {
        const localHost = /^(localhost|127\.0\.0\.1)(:\d+)?$/i.test(req.headers.host || '');
        if (isRemoteRequest(req) || !localHost || req.headers['x-jbt-control'] !== 'firebase') {
            return res.status(403).json({ error: 'forbidden' });
        }
        try {
            await applyFirebaseSettings(remoteCfg, JSON.parse(req.body), { tunnel });
            res.json({ ok: true, firebase: firebaseStatus(remoteCfg) });
        } catch (e) {
            res.status(400).json({ error: e.message });
        }
    });

    for (const sig of ['SIGINT', 'SIGTERM', 'SIGBREAK', 'SIGHUP']) {
        process.on(sig, () => shutdownAndExit(sig));
    }

    const server = app.listen(PROXY_PORT, PROXY_HOST, (err) => {
        if (err) return; // Express 5 also calls back on errors; handled by server.on('error')
        const networkIps = getNetworkIps();

        console.log('');
        console.log('  ╔══════════════════════════════════════════════════╗');
        console.log(`  ║   Tally CORS Proxy Server v${PROXY_VERSION} (Safe Queue)`.padEnd(53, ' ') + '║');
        console.log('  ╠══════════════════════════════════════════════════╣');
        console.log(`  ║  Local:   http://localhost:${PROXY_PORT}`.padEnd(53, ' ') + '║');
        (lanAccess ? networkIps : []).forEach(ip => {
            const line = `  ║  Wi-Fi:   http://${ip}:${PROXY_PORT}`;
            console.log(line.padEnd(53, ' ') + '║');
        });
        console.log(`  ║  Tally:   ${TALLY_URL.padEnd(39, ' ')}║`);
        console.log('  ║  Mode:    Single-Flight Sequential Queue         ║');
        console.log(`  ║  Remote:  ${remoteCfg.tunnelEnabled ? 'Cloudflare tunnel ON' : 'tunnel OFF'}`.padEnd(53, ' ') + '║');
        console.log('  ╚══════════════════════════════════════════════════╝');
        console.log('');

        // Only the instance that actually owns the port starts the tunnel
        tunnel = startTunnel({ cfg: remoteCfg, port: PROXY_PORT });
    });

    // Single instance: Tally TDL may launch us on every company load. If the port is
    // already taken, another proxy is running — exit quietly instead of crashing.
    server.on('error', (err) => {
        if (err.code === 'EADDRINUSE') {
            console.log(`[PROXY] Port ${PROXY_PORT} already in use — proxy is already running. Exiting.`);
            process.exit(0);
        }
        console.error('[PROXY] Server error:', err);
        process.exit(1);
    });

    return server;
}
