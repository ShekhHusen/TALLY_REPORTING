/**
 * Which Firebase project the connector uses, and its optional login there.
 *
 * Nothing about the project is fixed in the exe: the config can be pasted while installing,
 * put in firebase-config.txt next to the setup file, or changed later on the status page.
 *
 * The connector only writes the Tally link (system/metadata). When the database's rules need
 * a login, it uses a web app user's login; only Google's refresh token is kept, never the
 * password.
 */
const TIMEOUT = () => AbortSignal.timeout(15000);

/** Firebase console snippet, JSON, or plain "projectId: ... apiKey: ..." → { projectId, apiKey } */
export function parseFirebaseConfig(text) {
    const value = (name) => {
        const m = String(text || '').match(new RegExp(`(?<![A-Za-z])${name}["']?\\s*[:=]\\s*["'\`]?([^"'\`\\s,;}]+)`, 'i'));
        return m ? m[1] : '';
    };
    const projectId = value('projectId') || value('VITE_FIREBASE_PROJECT_ID');
    const apiKey = value('apiKey') || value('VITE_FIREBASE_API_KEY');
    if (!projectId || !apiKey) throw new Error('Config me projectId aur apiKey dono hone chahiye. Firebase → Project settings → Your apps se poora firebaseConfig copy karein.');
    if (!/^[a-z][a-z0-9-]{4,29}$/.test(projectId)) throw new Error(`projectId sahi nahi lagta: ${projectId.slice(0, 40)}`);
    if (!/^AIza[\w-]{35}$/.test(apiKey)) throw new Error('apiKey sahi nahi lagti ("AIza" se shuru, 39 akshar).');
    return { projectId, apiKey };
}

const docsUrl = (c, docPath) => `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(c.projectId)}/databases/(default)/documents/${docPath}`;

/** Does this project + key exist? Throws a readable error. A closed database (403) is fine. */
export async function checkFirebaseConfig(c) {
    let keyRes, dbRes;
    try {
        [keyRes, dbRes] = await Promise.all([
            fetch(`https://identitytoolkit.googleapis.com/v1/projects?key=${encodeURIComponent(c.apiKey)}`, { signal: TIMEOUT() }),
            fetch(`${docsUrl(c, 'system/metadata')}?mask.fieldPaths=tallyTunnelUrl&key=${encodeURIComponent(c.apiKey)}`, { signal: TIMEOUT() }),
        ]);
    } catch {
        throw new Error('Firebase tak nahi pahunch paye. Internet check karein.');
    }
    // Firestore itself does not reject a wrong key, so ask the login service
    const keyText = await keyRes.text().catch(() => '');
    if (/API_KEY_INVALID|API key not valid/i.test(keyText)) throw new Error('apiKey galat hai.');
    if (keyRes.ok) {
        const hosts = (JSON.parse(keyText).authorizedDomains || []).filter(d => d.endsWith('.firebaseapp.com'));
        if (hosts.length > 0 && !hosts.includes(`${c.projectId}.firebaseapp.com`)) throw new Error('projectId aur apiKey alag-alag project ke hain.');
    }
    if (dbRes.ok) return;
    const text = await dbRes.text().catch(() => '');
    if (dbRes.status === 404 && /Document .*not found/i.test(text)) return; // nothing saved yet
    if (dbRes.status === 403 && /insufficient permissions/i.test(text)) return; // rules are on
    if (dbRes.status === 404 || dbRes.status === 403) throw new Error(`Project "${c.projectId}" ya uska Firestore database nahi mila.`);
    throw new Error(`Firebase se jawab nahi mila (HTTP ${dbRes.status}). Thodi der baad koshish karein.`);
}

/** Web app username + password → refresh token. */
export async function signInToFirebase(c, username, password) {
    const bad = 'Username ya password galat hai.';
    const name = String(username || '').trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9._-]{2,39}$/.test(name) || !password) throw new Error(bad);
    const found = await fetch(`${docsUrl(c, `logins/${encodeURIComponent(name)}`)}?key=${encodeURIComponent(c.apiKey)}`, { signal: TIMEOUT() });
    const email = found.ok ? (await found.json())?.fields?.email?.stringValue : '';
    if (!email) throw new Error(bad);
    const res = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${encodeURIComponent(c.apiKey)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password, returnSecureToken: true }),
        signal: TIMEOUT(),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.refreshToken) {
        throw new Error(/TOO_MANY/.test(data?.error?.message || '') ? 'Bahut baar galat password. Kuch minute baad koshish karein.' : bad);
    }
    return { username: name, refreshToken: data.refreshToken };
}

let cached = { refreshToken: '', idToken: '', until: 0 };

/** Headers for Firestore requests: signed in when the connector has a login. */
export async function firebaseHeaders(cfg) {
    const rt = cfg.firebaseRefreshToken;
    if (!rt) return {};
    if (cached.refreshToken !== rt || Date.now() > cached.until) {
        const res = await fetch(`https://securetoken.googleapis.com/v1/token?key=${encodeURIComponent(cfg.firebaseApiKey)}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: rt }),
            signal: TIMEOUT(),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.id_token) {
            // 400 = login removed or password changed; anything else may pass on a retry
            if (res.status === 400) return {};
            throw new Error(`Firebase login failed (HTTP ${res.status})`);
        }
        cached = { refreshToken: rt, idToken: data.id_token, until: Date.now() + (Number(data.expires_in) - 300) * 1000 };
    }
    return { Authorization: `Bearer ${cached.idToken}` };
}
