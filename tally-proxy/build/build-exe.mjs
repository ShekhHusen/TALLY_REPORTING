/**
 * Builds dist/JBTTallyConnector.exe — one file with Node, the proxy, cloudflared and the TDL.
 *
 *   cd tally-proxy && npm run build:exe
 *
 * Steps: bundle (esbuild) → assets (TDL, brotli-compressed cloudflared) → Node SEA blob
 *        → copy node.exe → icon + version info (rcedit) → inject blob (postject).
 * Uses the Node that runs this script, so build with the Node version you want to ship.
 */
import fs from 'fs';
import path from 'path';
import zlib from 'zlib';
import { execFileSync } from 'child_process';
import { fileURLToPath } from 'url';
import { build } from 'esbuild';
import { inject } from 'postject';
import { buildInstalledTdl } from '../connector/files.js';
import { CONNECTOR_VERSION } from '../paths.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP = path.join(ROOT, 'build-tmp');
const DIST = path.join(ROOT, 'dist');
const EXE = path.join(DIST, 'JBTTallyConnector.exe');
const TDL_SRC = path.resolve(ROOT, '..', 'tally-tdl', 'JayBaudhimaiWebSync.tdl');
const CLOUDFLARED_SRC = path.join(ROOT, 'bin', 'cloudflared.exe');
const RCEDIT = path.join(ROOT, 'node_modules', 'rcedit', 'bin', 'rcedit-x64.exe');
const ICON = path.join(ROOT, 'connector', 'app.ico');

const t0 = Date.now();
const log = (s) => console.log(`[build] ${s}`);
fs.mkdirSync(TMP, { recursive: true });
fs.mkdirSync(DIST, { recursive: true });

if (process.platform !== 'win32') throw new Error('Build on Windows (the exe is a Windows program).');

// 1. Bundle everything into one CommonJS file (SEA runs CommonJS)
log('bundling...');
const bundle = path.join(TMP, 'connector.cjs');
await build({
    entryPoints: [path.join(ROOT, 'connector', 'main.js')],
    outfile: bundle,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    minify: true,
    keepNames: true,
    legalComments: 'none',
    // paths.js only reads import.meta.url outside the exe
    define: { 'import.meta.url': '"file:///C:/sea/main.js"' },
    logLevel: 'warning',
});

// 2. Assets
log('checking TDL template...');
const tdl = fs.readFileSync(TDL_SRC, 'utf8');
buildInstalledTdl(tdl, 'C:\\Test\\JBTTallyConnector'); // throws if the TDL no longer matches

const cfBr = path.join(TMP, 'cloudflared.exe.br');
const cfStat = fs.statSync(CLOUDFLARED_SRC);
const cfStamp = `${cfStat.size}-${cfStat.mtimeMs}`;
const stampFile = `${cfBr}.stamp`;
if (!fs.existsSync(cfBr) || !fs.existsSync(stampFile) || fs.readFileSync(stampFile, 'utf8') !== cfStamp) {
    log('compressing cloudflared (about a minute, cached afterwards)...');
    const raw = fs.readFileSync(CLOUDFLARED_SRC);
    fs.writeFileSync(cfBr, zlib.brotliCompressSync(raw, {
        params: {
            [zlib.constants.BROTLI_PARAM_QUALITY]: 9,
            [zlib.constants.BROTLI_PARAM_LGWIN]: 24,
            [zlib.constants.BROTLI_PARAM_SIZE_HINT]: raw.length,
        },
    }));
    fs.writeFileSync(stampFile, cfStamp);
}

// 3. SEA blob
log('creating SEA blob...');
const seaConfig = path.join(TMP, 'sea-config.json');
const blob = path.join(TMP, 'sea-prep.blob');
fs.writeFileSync(seaConfig, JSON.stringify({
    main: bundle,
    output: blob,
    disableExperimentalSEAWarning: true,
    useCodeCache: true,
    assets: {
        tdl: TDL_SRC,
        'cloudflared.exe.br': cfBr,
    },
}, null, 2));
execFileSync(process.execPath, ['--experimental-sea-config', seaConfig], { stdio: 'inherit' });

// 4. Copy node.exe, set icon + file details, inject the blob
log(`copying ${process.execPath} (Node ${process.version})...`);
try { fs.unlinkSync(EXE); } catch { /* not there */ }
fs.copyFileSync(process.execPath, EXE);

log('setting icon and version info...');
const v4 = `${CONNECTOR_VERSION}.0`;
execFileSync(RCEDIT, [
    EXE,
    '--set-icon', ICON,
    '--set-file-version', v4,
    '--set-product-version', v4,
    '--set-version-string', 'ProductName', 'JBT Tally Connector',
    '--set-version-string', 'FileDescription', 'JBT Tally Connector - TallyPrime to web app',
    '--set-version-string', 'CompanyName', 'Jay Baudhimai Traders',
    '--set-version-string', 'LegalCopyright', 'Jay Baudhimai Traders',
    '--set-version-string', 'OriginalFilename', 'JBTTallyConnector.exe',
    '--set-version-string', 'InternalName', 'JBTTallyConnector',
], { stdio: 'inherit' });

log('injecting app into the exe...');
await inject(EXE, 'NODE_SEA_BLOB', fs.readFileSync(blob), {
    sentinelFuse: 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2',
});

const mb = (fs.statSync(EXE).size / 1024 / 1024).toFixed(1);
log(`done: ${EXE} (${mb} MB) in ${((Date.now() - t0) / 1000).toFixed(0)}s`);
