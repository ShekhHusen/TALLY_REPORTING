/**
 * Find TallyPrime installations and add our TDL + HTTP port to their tally.ini.
 *
 * tally.ini (TallyPrime folder) keys we care about:
 *   User TDL=Yes                ← load user TDLs
 *   TDL=<path>.tdl              ← one line per TDL
 *   Client Server=Both          ← Tally answers HTTP/XML requests
 *   ServerPort=9000             ← that port
 */
import fs from 'fs';
import path from 'path';
import { execFileSync } from 'child_process';

/** Matches our TDL lines (old dev name and the installed one). */
const OUR_TDL_RE = /(JayBaudhimaiWebSync|JBTTallyConnector)\.tdl\s*$/i;

const keyRe = (key) => new RegExp(`^\\s*${key.replace(/ /g, '\\s*')}\\s*=`, 'i');
const valueOf = (line) => line.slice(line.indexOf('=') + 1).trim();

/**
 * @param {string} text  current tally.ini
 * @param {string} tdlPath  absolute path of our TDL
 * @returns {{ text: string, changed: boolean, port: number, changes: string[] }}
 */
export function patchTallyIni(text, tdlPath) {
    const eol = /\r\n/.test(text) ? '\r\n' : '\n';
    const lines = text.split(/\r?\n/);
    const changes = [];
    const findKey = (k) => lines.findIndex(l => keyRe(k).test(l));

    // Drop any old line pointing to our TDL (e.g. the dev copy in the GitHub folder)
    for (let i = lines.length - 1; i >= 0; i--) {
        if (keyRe('TDL').test(lines[i]) && OUR_TDL_RE.test(lines[i])) lines.splice(i, 1);
    }

    let section = lines.findIndex(l => /^\s*\[\s*tally\s*\]\s*$/i.test(l));
    if (section < 0) { lines.unshift('[TALLY]'); section = 0; }

    let userTdl = findKey('User TDL');
    if (userTdl < 0) {
        lines.splice(section + 1, 0, 'User TDL=Yes');
        userTdl = section + 1;
        changes.push('User TDL=Yes');
    } else if (!/^yes$/i.test(valueOf(lines[userTdl]))) {
        lines[userTdl] = 'User TDL=Yes';
        changes.push('User TDL=Yes');
    }

    // Our TDL goes after the existing TDL= lines that follow "User TDL"
    let at = userTdl + 1;
    while (at < lines.length && keyRe('TDL').test(lines[at])) at++;
    lines.splice(at, 0, `TDL=${tdlPath}`);

    const cs = findKey('Client Server');
    if (cs < 0) {
        lines.splice(at + 1, 0, 'Client Server=Both');
        changes.push('Client Server=Both');
    } else if (!/^(both|server)$/i.test(valueOf(lines[cs]))) {
        lines[cs] = 'Client Server=Both';
        changes.push('Client Server=Both');
    }

    let port = 9000;
    const sp = findKey('ServerPort');
    if (sp < 0) {
        const after = findKey('Client Server');
        lines.splice(after + 1, 0, 'ServerPort=9000');
        changes.push('ServerPort=9000');
    } else {
        port = parseInt(valueOf(lines[sp]), 10) || 9000;
    }

    const out = lines.join(eol);
    if (out !== text && !changes.includes(`TDL=${tdlPath}`)) changes.unshift(`TDL=${tdlPath}`);
    return { text: out, changed: out !== text, port, changes };
}

/** Remove our TDL line(s); everything else (port etc.) is left as the user has it. */
export function unpatchTallyIni(text) {
    const eol = /\r\n/.test(text) ? '\r\n' : '\n';
    const lines = text.split(/\r?\n/).filter(l => !(keyRe('TDL').test(l) && OUR_TDL_RE.test(l)));
    const out = lines.join(eol);
    return { text: out, changed: out !== text };
}

/** tally.ini is plain ANSI text — read/write it byte for byte. */
export const readIni = (file) => fs.readFileSync(file, 'latin1');

export function writeIni(file, text) {
    const backup = `${file}.jbt-backup`;
    if (!fs.existsSync(backup)) fs.copyFileSync(file, backup);
    fs.writeFileSync(file, text, 'latin1');
}

/** TallyPrime folders: running tally.exe + any "*tally*" folder in the usual places. */
export function findTallyInstalls() {
    const dirs = new Map(); // lower-case path → path
    const add = (d) => { if (d) dirs.set(d.toLowerCase(), d); };

    try {
        const out = execFileSync('powershell', ['-NoProfile', '-Command',
            'Get-Process tally -ErrorAction SilentlyContinue | ForEach-Object { $_.Path }'],
        { encoding: 'utf8', windowsHide: true, timeout: 20000, stdio: ['ignore', 'pipe', 'ignore'] });
        out.split(/\r?\n/).map(s => s.trim()).filter(Boolean).forEach(p => add(path.dirname(p)));
    } catch { /* ignore */ }

    const roots = [process.env.ProgramW6432, process.env.ProgramFiles, process.env['ProgramFiles(x86)'], 'C:\\', 'D:\\', 'E:\\']
        .filter(Boolean);
    for (const root of new Set(roots)) {
        let entries = [];
        try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { continue; }
        for (const e of entries) {
            if (e.isDirectory() && /tally/i.test(e.name)) add(path.join(root, e.name));
        }
    }

    return [...dirs.values()]
        .filter(d => fs.existsSync(path.join(d, 'tally.exe')) && fs.existsSync(path.join(d, 'tally.ini')))
        .map(d => ({ dir: d, ini: path.join(d, 'tally.ini') }));
}

export function isTallyRunning() {
    try {
        const out = execFileSync('tasklist', ['/FI', 'IMAGENAME eq tally.exe', '/NH'],
            { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
        return /tally\.exe/i.test(out);
    } catch {
        return false;
    }
}

/**
 * Patch every TallyPrime found. Returns per-install results; `needsAdmin` lists the
 * ones that could not be written without elevation.
 */
export function configureAll(tdlPath, { unpatch = false } = {}) {
    const results = [];
    for (const inst of findTallyInstalls()) {
        const r = { ini: inst.ini, ok: false, changed: false, port: 9000, changes: [], error: null, needsAdmin: false };
        try {
            const text = readIni(inst.ini);
            const p = unpatch ? unpatchTallyIni(text) : patchTallyIni(text, tdlPath);
            r.port = p.port || 9000;
            r.changes = p.changes || [];
            r.changed = p.changed;
            if (p.changed) writeIni(inst.ini, p.text);
            r.ok = true;
        } catch (e) {
            r.error = e.message;
            r.needsAdmin = e.code === 'EPERM' || e.code === 'EACCES';
        }
        results.push(r);
    }
    return results;
}
