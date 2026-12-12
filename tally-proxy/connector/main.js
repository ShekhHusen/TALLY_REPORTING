/**
 * JBTTallyConnector.exe — single-file setup + Tally proxy.
 *
 *   (double-click)            install / update, configure TallyPrime, start, show status
 *   --background              run the proxy + Cloudflare tunnel (hidden; Windows start-up, TDL)
 *   --open                    make sure it runs, open the status page (Start menu shortcut)
 *   --stop                    stop the running connector
 *   --uninstall [--quiet]     remove everything (Apps & features → Uninstall)
 *   --configure-tally <tdl> <result.json>   (internal, runs elevated) patch tally.ini
 *   --unconfigure-tally <result.json>       (internal, runs elevated) remove our TDL line
 */
import fs from 'fs';
import path from 'path';
import zlib from 'zlib';
import readline from 'readline';
import sea from 'node:sea';
import { IS_SEA, APP_NAME, EXE_NAME, CONNECTOR_VERSION, INSTALL_DIR } from '../paths.js';
import { loadRemoteConfig, saveRemoteConfig, setFirebaseProject } from '../remote.js';
import { checkFirebaseConfig, parseFirebaseConfig } from '../firebase-config.js';
import { configureAll, findTallyInstalls, isTallyRunning } from './tally-ini.js';
import { registerApp, unregisterApp, stopConnectors, runElevated, startDetached, openUrl, deleteFolderLater } from './windows.js';
import { START_HIDDEN_VBS, OPEN_STATUS_VBS, STOP_BAT, buildInstalledTdl } from './files.js';

const PORT = 3001;
const STATUS_URL = `http://localhost:${PORT}/`;
const LOG_FILE = 'connector.log';
const LOG_MAX_BYTES = 5 * 1024 * 1024;

// ─────────────────────────────────────────────────────────
// Small helpers
// ─────────────────────────────────────────────────────────

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const samePath = (a, b) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();

function getArgs() {
    let a = process.argv.slice(1);
    if (a[0] && samePath(a[0], process.execPath)) a = a.slice(1);
    return a;
}

async function getHealth(timeoutMs = 1500) {
    try {
        const res = await fetch(`http://127.0.0.1:${PORT}/health`, { signal: AbortSignal.timeout(timeoutMs) });
        return res.ok ? await res.json() : null;
    } catch {
        return null;
    }
}

/**
 * Ask the running connector to stop itself (it closes the tunnel and clears its URL from
 * Firestore), then force-stop whatever is left — e.g. older versions without /__shutdown.
 */
async function gracefulStop() {
    try {
        const res = await fetch(`http://127.0.0.1:${PORT}/__shutdown`, {
            method: 'POST',
            headers: { 'X-JBT-Control': 'shutdown' },
            signal: AbortSignal.timeout(3000),
        });
        if (res.ok) await waitFor(async () => !(await getHealth(800)), 8000);
    } catch { /* not running, or an older version */ }
    stopConnectors({ port: PORT });
}

async function waitFor(check, timeoutMs, everyMs = 500) {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
        const v = await check();
        if (v) return v;
        await sleep(everyMs);
    }
    return null;
}

function asset(name) {
    return Buffer.from(sea.getAsset(name));
}

function ask(question) {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    return new Promise(resolve => rl.question(question, (ans) => { rl.close(); resolve((ans || '').trim()); }));
}

/** Read a pasted block of any length: done when no new line came for a moment. Just Enter = ''. */
function askBlock(question) {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    process.stdout.write(question);
    return new Promise(resolve => {
        const lines = [];
        let timer;
        rl.on('line', (line) => {
            lines.push(line);
            clearTimeout(timer);
            timer = setTimeout(() => rl.close(), 700);
        });
        rl.on('close', () => resolve(lines.join('\n').trim()));
    });
}

const CONFIG_TXT = 'firebase-config.txt';

/**
 * Which Firebase project? firebase-config.txt next to the setup file wins, otherwise ask.
 * Enter keeps the current project.
 */
async function chooseFirebase(cfg) {
    const file = path.join(path.dirname(process.execPath), CONFIG_TXT);
    let text = '';
    try { text = fs.readFileSync(file, 'utf8'); } catch { /* not given */ }
    let fromFile = !!text.trim();
    if (!fromFile && !process.stdin.isTTY) return;

    for (;;) {
        if (!fromFile) {
            out.line('');
            out.line(`Firebase database: ${cfg.firebaseProjectId}`);
            out.line('Yahi rakhna hai to Enter dabayein. Doosra chahiye to Firebase config yahan paste karke Enter dabayein:');
            text = await askBlock('  > ');
            if (!text) return;
        }
        try {
            const next = parseFirebaseConfig(text);
            await checkFirebaseConfig(next);
            setFirebaseProject(cfg, next);
            out.line(`✓ Firebase database: ${next.projectId}${fromFile ? ` (${CONFIG_TXT} se)` : ''}`);
            return;
        } catch (e) {
            out.line(`! ${fromFile ? `${CONFIG_TXT}: ` : ''}${e.message}`);
            if (!process.stdin.isTTY) return;
            fromFile = false;
        }
    }
}

const out = {
    title: (t) => console.log(`\n  ${t}\n  ${'─'.repeat(t.length)}`),
    step: (n, total, t) => process.stdout.write(`  [${n}/${total}] ${t} ... `),
    ok: (t = 'ho gaya') => console.log(`✓ ${t}`),
    warn: (t) => console.log(`! ${t}`),
    line: (t = '') => console.log(`  ${t}`),
};

/** Copy a file, retrying while Windows still holds a lock on the old copy. */
async function copyWithRetry(from, to, tries = 20) {
    for (let i = 1; ; i++) {
        try { fs.copyFileSync(from, to); return; } catch (e) {
            if (i >= tries) throw e;
            await sleep(500);
        }
    }
}

async function writeWithRetry(file, data, tries = 20) {
    for (let i = 1; ; i++) {
        try { fs.writeFileSync(file, data); return; } catch (e) {
            if (i >= tries) throw e;
            await sleep(500);
        }
    }
}

// ─────────────────────────────────────────────────────────
// Background mode: the actual proxy
// ─────────────────────────────────────────────────────────

function logToFile(dir) {
    const file = path.join(dir, LOG_FILE);
    try {
        if (fs.statSync(file).size > LOG_MAX_BYTES) fs.renameSync(file, `${file}.old`);
    } catch { /* no log yet */ }
    // Synchronous appends: nothing is lost when the process exits right after logging
    const write = (level) => (...args) => {
        const text = args.map(a => (a instanceof Error ? a.stack : typeof a === 'string' ? a : JSON.stringify(a))).join(' ');
        try { fs.appendFileSync(file, `${new Date().toISOString()} ${level} ${text}\n`); } catch { /* disk full / locked */ }
    };
    console.log = write('INFO');
    console.info = write('INFO');
    console.warn = write('WARN');
    console.error = write('ERROR');
    process.on('uncaughtException', (e) => { console.error('Uncaught:', e); setTimeout(() => process.exit(1), 200); });
    process.on('unhandledRejection', (e) => { console.error('Unhandled rejection:', e); });
}

async function runBackground() {
    logToFile(path.dirname(process.execPath));
    console.log(`${APP_NAME} v${CONNECTOR_VERSION} starting (pid ${process.pid})`);
    const { startProxy } = await import('../proxy.js');
    startProxy();
}

// ─────────────────────────────────────────────────────────
// --open / --stop
// ─────────────────────────────────────────────────────────

async function ensureRunning(exe = path.join(INSTALL_DIR, EXE_NAME)) {
    if (await getHealth()) return true;
    startDetached(exe, ['--background']);
    return !!(await waitFor(() => getHealth(), 15000));
}

async function runOpen() {
    await ensureRunning(process.execPath);
    openUrl(STATUS_URL);
}

function runStop() {
    return gracefulStop();
}

// ─────────────────────────────────────────────────────────
// tally.ini (elevated helpers + flow)
// ─────────────────────────────────────────────────────────

function runConfigureTally(args, { unpatch }) {
    const [tdlPath, resultFile] = unpatch ? [null, args[0]] : args;
    let results;
    try {
        results = configureAll(tdlPath, { unpatch });
    } catch (e) {
        results = [{ ok: false, error: e.message }];
    }
    if (resultFile) fs.writeFileSync(resultFile, JSON.stringify(results));
}

/** Patch tally.ini for every TallyPrime found, asking for admin rights only if needed. */
function configureTally(tdlPath, { unpatch = false } = {}) {
    let results = configureAll(tdlPath, { unpatch });
    if (results.some(r => r.needsAdmin)) {
        const resultFile = path.join(INSTALL_DIR, 'tally-config-result.json');
        try { fs.unlinkSync(resultFile); } catch { /* none */ }
        const exe = path.join(INSTALL_DIR, EXE_NAME);
        const args = unpatch ? ['--unconfigure-tally', resultFile] : ['--configure-tally', tdlPath, resultFile];
        runElevated(exe, args);
        try {
            results = JSON.parse(fs.readFileSync(resultFile, 'utf8'));
            fs.unlinkSync(resultFile);
        } catch {
            results = results.map(r => (r.needsAdmin ? { ...r, error: 'Admin permission nahi mili' } : r));
        }
    }
    return results;
}

// ─────────────────────────────────────────────────────────
// Install
// ─────────────────────────────────────────────────────────

async function runInstall() {
    process.title = `${APP_NAME} Setup`;
    const total = 6;
    out.title(`${APP_NAME} v${CONNECTOR_VERSION} — Setup`);
    out.line(`Install folder: ${INSTALL_DIR}`);
    out.line('');

    const exeDest = path.join(INSTALL_DIR, EXE_NAME);
    const tdlDest = path.join(INSTALL_DIR, 'JayBaudhimaiWebSync.tdl');

    // Keep the pairing code of an older proxy so already-paired devices keep working
    const before = await getHealth();
    const oldToken = before?.remote?.token || null;

    // 1. Stop old copies and copy files
    out.step(1, total, 'Purana connector band karke files copy');
    await gracefulStop();
    fs.mkdirSync(path.join(INSTALL_DIR, 'bin'), { recursive: true });
    if (!samePath(process.execPath, exeDest)) await copyWithRetry(process.execPath, exeDest);
    fs.writeFileSync(path.join(INSTALL_DIR, 'start-hidden.vbs'), START_HIDDEN_VBS);
    fs.writeFileSync(path.join(INSTALL_DIR, 'open-status.vbs'), OPEN_STATUS_VBS);
    fs.writeFileSync(path.join(INSTALL_DIR, 'stop-proxy.bat'), STOP_BAT);
    fs.writeFileSync(tdlDest, buildInstalledTdl(asset('tdl').toString('utf8'), INSTALL_DIR));
    out.ok();

    // 2. Cloudflare tunnel program
    out.step(2, total, 'Cloudflare (internet access) program');
    await writeWithRetry(path.join(INSTALL_DIR, 'bin', 'cloudflared.exe'), zlib.brotliDecompressSync(asset('cloudflared.exe.br')));
    out.ok();

    // 3. Settings (pairing code)
    out.step(3, total, 'Settings aur pairing code');
    const cfg = loadRemoteConfig(INSTALL_DIR);
    if (oldToken && !fs.existsSync(path.join(INSTALL_DIR, '.installed'))) cfg.token = oldToken;
    saveRemoteConfig(cfg, INSTALL_DIR);
    out.ok();
    await chooseFirebase(cfg);
    saveRemoteConfig(cfg, INSTALL_DIR);

    // 4. TallyPrime: load our TDL + make sure the HTTP port is on
    out.step(4, total, 'TallyPrime setup (TDL + port)');
    const installs = findTallyInstalls();
    let tallyNote = '';
    if (installs.length === 0) {
        out.warn('TallyPrime nahi mila');
        tallyNote = 'manual';
    } else {
        if (isTallyRunning()) {
            console.log('');
            out.line('TallyPrime abhi khula hai. Setup ke baad Tally ek baar band karke dobara kholna hoga.');
            process.stdout.write('        ');
        }
        const results = configureTally(tdlDest);
        const okOnes = results.filter(r => r.ok);
        const failed = results.filter(r => !r.ok);
        if (okOnes.length > 0) {
            cfg.tallyPort = okOnes[0].port;
            saveRemoteConfig(cfg, INSTALL_DIR);
        }
        if (failed.length === 0) {
            out.ok(`${okOnes.length} TallyPrime set (port ${cfg.tallyPort || 9000})`);
        } else {
            out.warn(`${failed.length} TallyPrime set nahi hua (${failed[0].error})`);
            tallyNote = 'manual';
        }
        okOnes.filter(r => r.changed).forEach(r => out.line(`        ${r.ini}: ${r.changes.join(', ')}`));
    }

    // 5. Start with Windows, shortcuts, Apps & features entry
    out.step(5, total, 'Windows start pe auto-start + shortcuts');
    let sizeKb = 0;
    try { sizeKb = (fs.statSync(exeDest).size + fs.statSync(path.join(INSTALL_DIR, 'bin', 'cloudflared.exe')).size) / 1024; } catch { /* ignore */ }
    registerApp({ exe: exeDest, dir: INSTALL_DIR, version: CONNECTOR_VERSION, sizeKb });
    fs.writeFileSync(path.join(INSTALL_DIR, '.installed'), CONNECTOR_VERSION);
    out.ok();

    // 6. Start
    out.step(6, total, 'Connector start');
    startDetached(exeDest, ['--background']);
    const health = await waitFor(() => getHealth(), 20000);
    if (!health) {
        out.warn(`start nahi hua — log dekho: ${path.join(INSTALL_DIR, LOG_FILE)}`);
    } else {
        out.ok();
        process.stdout.write('        Internet access (Cloudflare) shuru ho raha hai ... ');
        const online = await waitFor(async () => {
            const h = await getHealth();
            return h?.remote?.status === 'online' ? h : null;
        }, 45000, 1000);
        console.log(online ? '✓ ON' : '! abhi nahi — yeh khud dobara koshish karta rahega');
    }

    const finalHealth = await getHealth();
    out.line('');
    out.title('Setup poora ho gaya');
    out.line(`Pairing code:  ${finalHealth?.remote?.token || cfg.token}`);
    out.line('(Doosre device pe web app → Tally Sync → Settings me yeh code ek baar daalein)');
    out.line('');
    out.line(finalHealth?.tallyReachable
        ? 'TallyPrime: connected ✓'
        : 'TallyPrime: abhi nahi mila — Tally kholo aur company load karo.');
    if (tallyNote === 'manual') {
        out.line('');
        out.line('TallyPrime me yeh ek baar khud karein:');
        out.line(`  1. F1 → TDLs & Add-ons → Manage Local TDLs → "Load TDL on startup" = Yes, file: ${tdlDest}`);
        out.line('  2. F1 → Settings → Connectivity → "TallyPrime acts as" = Both, Port = 9000');
    }
    out.line('');
    out.line(`Firebase database: ${cfg.firebaseProjectId} (badalna ho to status page se, dobara install nahi karna)`);
    out.line('Status page browser me khul raha hai. Baad me: Start menu → "JBT Tally Connector".');
    openUrl(STATUS_URL);
    await ask('\n  Band karne ke liye Enter dabayein...');
}

// ─────────────────────────────────────────────────────────
// Uninstall
// ─────────────────────────────────────────────────────────

async function runUninstall(quiet) {
    process.title = `${APP_NAME} — Uninstall`;
    out.title(`${APP_NAME} — Uninstall`);
    if (!quiet) {
        const ans = await ask('  Connector ko is PC se hatana hai? (Y/N): ');
        if (!/^y/i.test(ans)) return;
    }
    await gracefulStop();
    out.line('✓ Connector band');
    const results = configureTally(null, { unpatch: true });
    if (results.length > 0) out.line(results.every(r => r.ok) ? '✓ TallyPrime se TDL hataya' : '! TallyPrime se TDL nahi hata (F1 → TDLs se khud hata dein)');
    try { unregisterApp(); out.line('✓ Auto-start aur shortcuts hataye'); } catch (e) { out.line(`! ${e.message}`); }
    deleteFolderLater(INSTALL_DIR);
    out.line('✓ Files kuch second me delete ho jayengi');
    if (!quiet) await ask('\n  Band karne ke liye Enter dabayein...');
}

// ─────────────────────────────────────────────────────────

async function main() {
    const args = getArgs();
    const cmd = args[0] || '';

    if (!IS_SEA && cmd !== '--background') {
        console.error('Yeh commands sirf build kiye hue JBTTallyConnector.exe me chalti hain. Dev ke liye: npm start');
        process.exit(1);
    }

    switch (cmd) {
        case '--background': return runBackground();
        case '--open': return runOpen();
        case '--stop': return runStop();
        case '--uninstall': return runUninstall(args.includes('--quiet'));
        case '--configure-tally': return runConfigureTally(args.slice(1), { unpatch: false });
        case '--unconfigure-tally': return runConfigureTally(args.slice(1), { unpatch: true });
        case '':
            break;
        default:
            console.log(`${APP_NAME} v${CONNECTOR_VERSION}\n\nUsage: ${EXE_NAME} [--open | --stop | --background | --uninstall [--quiet]]\n(no option = install / update)`);
            process.exit(cmd === '--help' || cmd === '-h' ? 0 : 1);
    }

    // No option: the installed copy (double-clicked) just opens the status page,
    // any other copy (the downloaded setup file) installs / updates.
    if (samePath(path.dirname(process.execPath), INSTALL_DIR) && fs.existsSync(path.join(INSTALL_DIR, '.installed'))) {
        return runOpen();
    }
    return runInstall();
}

main().catch(async (e) => {
    console.error(`\n  ✗ Error: ${e?.message || e}`);
    if (process.stdin.isTTY) await ask('\n  Band karne ke liye Enter dabayein...');
    process.exit(1);
});
