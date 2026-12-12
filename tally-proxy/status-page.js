/**
 * Status page shown at http://localhost:3001/ on the Tally PC.
 * Plain HTML + a little JS that polls /health (no external files, works offline).
 */
import { APP_NAME } from './paths.js';

export function renderStatusPage() {
    return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${APP_NAME}</title>
<style>
  :root { --ok:#059669; --warn:#d97706; --bad:#dc2626; --muted:#64748b; --line:#e2e8f0; }
  * { box-sizing: border-box; }
  body { margin:0; font-family: Segoe UI, system-ui, sans-serif; background:#f1f5f9; color:#0f172a; }
  .wrap { max-width: 640px; margin: 32px auto; padding: 0 16px; }
  h1 { font-size: 20px; margin: 0 0 4px; }
  .sub { color: var(--muted); font-size: 13px; margin-bottom: 20px; }
  .card { background:#fff; border:1px solid var(--line); border-radius:14px; padding:16px 18px; margin-bottom:12px; }
  .row { display:flex; align-items:center; gap:12px; }
  .dot { width:12px; height:12px; border-radius:50%; background:#cbd5e1; flex:none; }
  .dot.ok { background:var(--ok); } .dot.warn { background:var(--warn); } .dot.bad { background:var(--bad); }
  .label { font-weight:700; font-size:15px; }
  .hint { color:var(--muted); font-size:13px; margin-top:4px; line-height:1.45; }
  .code { font: 700 28px/1.2 Consolas, monospace; letter-spacing: 2px; background:#f8fafc; border:1px dashed #94a3b8; border-radius:10px; padding:10px 14px; display:inline-block; margin-top:8px; }
  button { font: 700 13px Segoe UI, sans-serif; border:0; border-radius:9px; padding:8px 14px; background:#2563eb; color:#fff; cursor:pointer; margin-left:8px; }
  button.secondary { background:#e2e8f0; color:#0f172a; }
  ol { margin:8px 0 0; padding-left:20px; font-size:13px; line-height:1.6; color:#334155; }
  textarea, input { width:100%; font: 13px Consolas, monospace; border:1px solid #94a3b8; border-radius:9px; padding:8px 10px; margin-top:4px; }
  form label { display:block; font-size:13px; font-weight:600; margin-top:12px; }
  form button { margin:12px 0 0; } button:disabled { opacity:.6; cursor:default; }
  summary { cursor:pointer; font-size:13px; font-weight:700; color:#2563eb; margin-top:10px; }
  .msg { font-size:13px; font-weight:600; margin-top:10px; } .msg.bad { color:var(--bad); } .msg.ok { color:var(--ok); }
  .url { font: 12px Consolas, monospace; color: var(--muted); word-break: break-all; }
  .foot { color: var(--muted); font-size: 12px; text-align:center; margin-top: 18px; }
</style>
</head>
<body>
<div class="wrap">
  <h1>${APP_NAME}</h1>
  <div class="sub">TallyPrime ko web app se jodta hai — is PC pe aur internet ke through.</div>

  <div class="card"><div class="row"><span class="dot" id="d-proxy"></span><div>
    <div class="label" id="t-proxy">Connector check ho raha hai...</div>
    <div class="hint" id="h-proxy"></div></div></div></div>

  <div class="card"><div class="row"><span class="dot" id="d-tally"></span><div>
    <div class="label" id="t-tally">TallyPrime</div>
    <div class="hint" id="h-tally"></div></div></div></div>

  <div class="card"><div class="row"><span class="dot" id="d-tunnel"></span><div>
    <div class="label" id="t-tunnel">Internet access (Cloudflare)</div>
    <div class="hint" id="h-tunnel"></div>
    <div class="url" id="u-tunnel"></div></div></div></div>

  <div class="card">
    <div class="label">Pairing code</div>
    <div class="hint">Doosre device (mobile / ghar ka PC) pe web app → Tally Sync → Settings me yeh code ek baar daalein.</div>
    <div class="row"><span class="code" id="code">······</span><button id="copy" type="button">Copy</button></div>
  </div>

  <div class="card">
    <div class="row"><span class="dot" id="d-fb"></span><div>
      <div class="label" id="t-fb">Firebase database</div>
      <div class="hint" id="h-fb"></div></div></div>
    <details id="fb-box"><summary>Database ya login badlein</summary>
      <form id="fb-form">
        <label for="fb-config">Firebase config</label>
        <textarea id="fb-config" rows="7" spellcheck="false" placeholder="const firebaseConfig = { apiKey: &quot;...&quot;, projectId: &quot;...&quot; };"></textarea>
        <div class="hint">Firebase → Project settings → Your apps se poora config paste karein. Sirf login badalna ho to khaali chhodein.</div>
        <label for="fb-user">Web app username (zaroori nahi)</label>
        <input id="fb-user" autocomplete="off" spellcheck="false">
        <label for="fb-pass">Password</label>
        <input id="fb-pass" type="password" autocomplete="new-password">
        <div class="hint">Database me login zaroori ho to aisa user dein jise "Tally Entry" tab mila ho. Password save nahi hota.</div>
        <button type="submit" id="fb-save">Save</button>
      </form></details>
    <div class="msg" id="fb-msg" role="status"></div>
  </div>

  <div class="card">
    <div class="label">Kaise use karein</div>
    <ol>
      <li>TallyPrime kholo aur company load karo — connector khud jud jayega.</li>
      <li>Is PC pe web app kholo → Tally Sync. Status "Connected" dikhega.</li>
      <li>Bahar se: web app me upar wala pairing code ek baar daalo.</li>
    </ol>
  </div>

  <div class="foot" id="foot"></div>
</div>
<script>
  const $ = (id) => document.getElementById(id);
  const set = (key, cls, title, hint) => {
    $('d-' + key).className = 'dot ' + cls;
    $('t-' + key).textContent = title;
    $('h-' + key).textContent = hint || '';
  };
  let token = '';
  $('copy').onclick = () => {
    if (!token) return;
    navigator.clipboard.writeText(token).then(() => {
      $('copy').textContent = 'Copied ✓';
      setTimeout(() => { $('copy').textContent = 'Copy'; }, 1500);
    });
  };
  $('fb-form').onsubmit = async (e) => {
    e.preventDefault();
    const msg = (cls, text) => { $('fb-msg').className = 'msg ' + cls; $('fb-msg').textContent = text; };
    const body = { config: $('fb-config').value, username: $('fb-user').value, password: $('fb-pass').value };
    if (!body.config.trim() && !body.username.trim()) return msg('bad', 'Config ya login bharein.');
    $('fb-save').disabled = true;
    msg('', 'Check ho raha hai...');
    try {
      const r = await fetch('/__firebase', { method: 'POST', headers: { 'X-JBT-Control': 'firebase' }, body: JSON.stringify(body) });
      const d = await r.json();
      if (!r.ok) throw new Error(d.error);
      $('fb-form').reset();
      $('fb-box').open = false;
      msg('ok', 'Save ho gaya. Project: ' + d.firebase.projectId);
      refresh();
    } catch (err) {
      msg('bad', err.message || 'Save nahi hua');
    }
    $('fb-save').disabled = false;
  };
  function showFirebase(fb) {
    if (!fb) return;
    const who = fb.login ? ' · login: ' + fb.login : '';
    if (fb.publish === 'denied') {
      set('fb', 'warn', 'Firebase: ' + fb.projectId, 'Link save karne ke liye login chahiye. Neeche web app ka username/password dein, ya is PC par web app me Tally Sync kholein.' + who);
    } else if (fb.publish === 'error') {
      set('fb', 'bad', 'Firebase: ' + fb.projectId, 'Link save nahi hua. Config ya internet check karein.' + who);
    } else {
      set('fb', fb.publish === 'ok' ? 'ok' : '', 'Firebase: ' + fb.projectId, (fb.publish === 'ok' ? 'Doosre devices ko link yahin se milta hai.' : 'Web app bhi isi project par honi chahiye.') + who);
    }
  }
  async function refresh() {
    try {
      const r = await fetch('/health', { cache: 'no-store' });
      const h = await r.json();
      set('proxy', 'ok', 'Connector chal raha hai', 'Windows start hote hi yeh apne aap chalu ho jata hai.');
      if (h.tallyReachable) {
        set('tally', 'ok', 'TallyPrime connected', 'Port ' + h.tallyPort + ' pe Tally jawab de raha hai.');
      } else {
        set('tally', 'warn', 'TallyPrime nahi mila', 'TallyPrime kholo. Agar khula hai: F1 → Settings → Connectivity → "TallyPrime acts as" = Both, Port = ' + h.tallyPort + ', phir Tally restart karo.');
      }
      const rm = h.remote || {};
      showFirebase(rm.firebase);
      token = rm.token || '';
      $('code').textContent = token || '—';
      if (rm.status === 'online') {
        set('tunnel', 'ok', 'Internet access ON', 'Doosre devices web app se pairing code daal ke jud sakte hain.');
        $('u-tunnel').textContent = rm.url || '';
      } else if (rm.status === 'verifying') {
        set('tunnel', 'warn', 'Internet link ban raha hai...', 'Naya link internet pe ready hone ka intezaar (aam taur pe 1–2 minute). Ready hote hi doosre devices khud jud jayenge.');
        $('u-tunnel').textContent = '';
      } else if (rm.status === 'disabled') {
        set('tunnel', 'warn', 'Internet access OFF', 'Sirf is PC se kaam karega.');
        $('u-tunnel').textContent = '';
      } else if (rm.status === 'stopped') {
        set('tunnel', 'warn', 'Connector band ho raha hai', '');
        $('u-tunnel').textContent = '';
      } else {
        set('tunnel', rm.status === 'error' ? 'bad' : 'warn', 'Internet access shuru ho raha hai...', rm.error ? ('Error: ' + rm.error) : 'Internet check karo; yeh apne aap dobara koshish karta rahega.');
        $('u-tunnel').textContent = '';
      }
      $('foot').textContent = 'v' + (h.connectorVersion || h.version) + ' · updated ' + new Date().toLocaleTimeString();
    } catch (e) {
      set('proxy', 'bad', 'Connector band hai', 'Start menu se "JBT Tally Connector" kholo.');
    }
  }
  refresh();
  setInterval(refresh, 3000);
</script>
</body>
</html>`;
}
