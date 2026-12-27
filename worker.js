// Uptime monitor for Samrudh's live projects.
// Cron Trigger -> scheduled() runs every check; GET / serves the status page;
// GET /status.json returns the latest result; GET /run forces a check now.
// Alerts go out through ALERT_URL (a Google Apps Script web app that emails him).

const TARGETS = [
  { name: "omnirevive-web", group: "OmniRevive", url: "https://omnirevive-os.onrender.com/", contains: ["OmniRevive-OS"], timeout: 25000, every: 10 },
  { name: "omnirevive-health", group: "OmniRevive", url: "https://omnirevive-os.onrender.com/health", contains: ["\"status\":\"healthy\""], timeout: 25000, every: 10 },
  { name: "farm-intellect-web", group: "Farm Intellect", url: "https://farminggamma.vercel.app/", contains: ["Farm Intellect"], timeout: 20000 },
  { name: "curecoders-web", group: "CureCoders", url: "https://curecoders-ai.vercel.app/", contains: ["CureCoders"], timeout: 20000 },
  { name: "ayuswar-web", group: "AyuSwar AI", url: "https://ayuswar-ai.vercel.app/", contains: ["AyuSwar"], timeout: 20000 },
  { name: "annavaram-web", group: "Annavaram", url: "https://samrudh2006.github.io/Annavaram-website/", contains: ["Annavaram"], timeout: 20000 },
  { name: "brahma-web", group: "Brahma", url: "https://brahma-web.antideploy.com/", contains: ["BRAHMA"], timeout: 20000 },
  { name: "brahma-api-health", group: "Brahma", url: "https://brahma-ai-hmcd.onrender.com/api/health", contains: ["\"status\":\"ok\""], timeout: 25000, every: 120 },
  { name: "brahma-api-secret-leak-guard", group: "Brahma", url: "https://brahma-ai-hmcd.onrender.com/api/whatsapp/status", contains: ["verifyTokenConfigured"], absent: ["\"verifyToken\":"], timeout: 25000, every: 120 },
  { name: "farm-intellect-api", group: "Farm Intellect", url: "https://farm-intellect.onrender.com/health", contains: ["\"status\":\"OK\""], timeout: 60000, every: 120 },
];

const SELF_TEST_TARGET = {
  name: "self-test-dead-url",
  group: "self-test",
  url: "https://self-test-target.invalid/",
  contains: [],
  timeout: 10000,
};

const ATTEMPTS = 2;
const DUE_GRACE_MS = 30000; // cron fires on a fixed phase; without slack a 5-minute target slips to every other run
const RE_ALERT_HOURS = 6; // re-alert a target still down after this long, whatever its interval
const HISTORY_KEEP = 96;

async function checkOne(t) {
  let out = { status: null, latency_ms: 0, attempts: 0, detail: "not run", ok: false };
  for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
    const started = Date.now();
    let status = null, body = "", error = "";
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), t.timeout || 25000);
      const res = await fetch(t.url, {
        signal: ctrl.signal,
        redirect: "follow",
        headers: { "user-agent": "samrudh-uptime/1.0", "cache-control": "no-cache", pragma: "no-cache" },
      });
      clearTimeout(timer);
      status = res.status;
      body = (await res.text()).slice(0, 65536);
    } catch (e) {
      error = String((e && e.message) || e);
    }
    const problems = [];
    if (status === null) problems.push("no response (" + error + ")");
    else if (status !== 200) problems.push("status " + status);
    for (const s of t.contains || []) if (!body.toLowerCase().includes(s.toLowerCase())) problems.push('body missing "' + s + '"');
    for (const s of t.absent || []) if (body.toLowerCase().includes(s.toLowerCase())) problems.push('body contains "' + s + '"');
    out = { status, latency_ms: Date.now() - started, attempts: attempt, detail: problems.join("; "), ok: problems.length === 0 };
    if (out.ok) break;
  }
  return Object.assign({ name: t.name, url: t.url, group: t.group }, out);
}

async function notify(env, subject, text) {
  if (!env.ALERT_URL) return { sent: false, reason: "ALERT_URL not set" };
  try {
    const res = await fetch(env.ALERT_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ subject, text, to: env.ALERT_TO || "" }),
    });
    return { sent: res.ok, status: res.status };
  } catch (e) {
    return { sent: false, reason: String((e && e.message) || e) };
  }
}

function istStamp(d) {
  return new Date(d).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", hour12: false }) + " IST";
}

const DEFAULT_EVERY_MINUTES = 5;

async function runChecks(env, overrides) {
  const opts = overrides || {};
  const targets = (opts.targets || TARGETS).slice();
  if (opts.self_test) targets.push(SELF_TEST_TARGET);

  let prev = null;
  try { prev = await env.STATUS.get("status", "json"); } catch (e) { prev = null; }
  const prevMap = {};
  for (const p of (prev && prev.targets) || []) prevMap[p.name] = p;

  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const due = [];
  const carried = [];
  for (const t of targets) {
    const every = (t.every || DEFAULT_EVERY_MINUTES) * 60000;
    const p = prevMap[t.name];
    const last = p && p.checked_at ? Date.parse(p.checked_at) : 0;
    if (opts.force || !p || (nowMs - last) >= every - DUE_GRACE_MS) due.push(t);
    else carried.push(Object.assign({}, p, { every_minutes: t.every || DEFAULT_EVERY_MINUTES, due: false }));
  }

  const fresh = await Promise.all(due.map(checkOne));
  const results = [];
  for (const r of fresh) {
    const t = targets.find((x) => x.name === r.name) || {};
    const p = prevMap[r.name] || {};
    r.every_minutes = t.every || DEFAULT_EVERY_MINUTES;
    r.due = true;
    r.checked_at = nowIso;
    r.consecutive = r.ok ? 0 : (p.consecutive || 0) + 1;
    r.wasOk = p.ok === undefined ? true : p.ok;
    results.push(r);
  }
  for (const c of carried) results.push(c);
  results.sort((a, b) => targets.findIndex((x) => x.name === a.name) - targets.findIndex((x) => x.name === b.name));

  const down = results.filter((r) => !r.ok);
  const status = {
    generated_at: nowIso,
    generated_at_ist: istStamp(nowIso),
    overall: down.length === 0 ? "operational" : down.length === results.length ? "down" : "degraded",
    schedule: {
      cron_minutes: 5,
      note: "OmniRevive runs every 10 minutes so its free Render instance never reaches the 15-minute spin-down; other Render targets run every 2 hours so theirs can sleep; everything else runs every 5 minutes.",
      targets: results.map((r) => ({
        name: r.name,
        every_minutes: r.every_minutes,
        checked_at: r.checked_at,
        next_due_at: new Date(Date.parse(r.checked_at) + r.every_minutes * 60000).toISOString(),
        checked_this_run: r.due === true,
      })),
    },
    targets: results,
  };

  const alerts = [];
  for (const r of fresh) {
    const p = prevMap[r.name] || {};
    const lastAlertMs = p.last_alert_at ? Date.parse(p.last_alert_at) : nowMs;
    const reAlert = r.consecutive > 1 && (nowMs - lastAlertMs) >= RE_ALERT_HOURS * 3600000;
    if (!r.ok && (r.consecutive === 1 || reAlert)) {
      r.last_alert_at = nowIso;
      alerts.push(await notify(env,
        "[uptime] " + r.name + " is down (" + (r.status === null ? "no response" : r.status) + ")",
        r.name + " failed its check.\n\nURL: " + r.url + "\nStatus: " + (r.status === null ? "no response" : r.status) +
        "\nWhat went wrong: " + (r.detail || "unknown") + "\nChecked: " + istStamp(nowIso) +
        "\nConsecutive failing checks: " + r.consecutive +
        "\nStatus page: " + (env.PUBLIC_URL || "https://uptime.samrudhdwivedula12.workers.dev/")));
    } else if (r.ok && r.wasOk === false) {
      alerts.push(await notify(env,
        "[uptime] " + r.name + " is back up",
        r.name + " is responding again.\n\nURL: " + r.url + "\nStatus: " + r.status + " in " + r.latency_ms + " ms" +
        "\nChecked: " + istStamp(nowIso)));
    }
  }
  status.alerts = alerts;

  let history = { runs: [] };
  try { history = (await env.STATUS.get("history", "json")) || history; } catch (e) {}
  const runs = (history.runs || []).concat([{ t: nowIso, overall: status.overall, down: down.map((r) => r.name), checked: fresh.length }]).slice(-HISTORY_KEEP);

  try {
    await env.STATUS.put("status", JSON.stringify(status));
    await env.STATUS.put("history", JSON.stringify({ runs }));
  } catch (e) {
    status.store_error = String((e && e.message) || e);
  }
  return status;
}

const PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Project status</title>
<style>
:root{--bg:#0b0f14;--panel:#121821;--line:#1e2733;--text:#e6edf3;--muted:#8b98a5;--up:#3fb950;--down:#f85149}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--text);font:15px/1.5 ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,Helvetica,Arial,sans-serif}
main{max-width:900px;margin:0 auto;padding:40px 20px 64px}
header{display:flex;align-items:baseline;justify-content:space-between;gap:16px;flex-wrap:wrap;margin-bottom:24px}
h1{font-size:20px;font-weight:600;margin:0;letter-spacing:-.01em}
.sub{color:var(--muted);font-size:13px}
.banner{display:flex;align-items:center;gap:12px;padding:16px 18px;border-radius:12px;border:1px solid var(--line);background:var(--panel);margin-bottom:28px}
.banner .dot{width:10px;height:10px;border-radius:50%;flex:none}
.grid{display:grid;gap:10px}
.card{border:1px solid var(--line);background:var(--panel);border-radius:12px;padding:14px 16px}
.row{display:flex;align-items:center;gap:12px;flex-wrap:wrap}
.dot{width:9px;height:9px;border-radius:50%;flex:none;background:var(--muted)}
.dot.up{background:var(--up);box-shadow:0 0 0 3px rgba(63,185,80,.15)}
.dot.down{background:var(--down);box-shadow:0 0 0 3px rgba(248,81,73,.15)}
.name{font-weight:600}
.group{color:var(--muted);font-size:12px;text-transform:uppercase;letter-spacing:.06em}
.url{color:var(--muted);font-size:13px;text-decoration:none;word-break:break-all}
.url:hover{color:var(--text)}
.meta{margin-left:auto;display:flex;gap:16px;color:var(--muted);font-size:13px;font-variant-numeric:tabular-nums;flex-wrap:wrap}
.meta b{color:var(--text);font-weight:500}
.detail{margin-top:8px;color:var(--down);font-size:13px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;word-break:break-word}
.strip{display:flex;gap:2px;margin-top:12px;height:18px;align-items:stretch}
.strip span{flex:1;border-radius:2px;background:#1e2733;min-width:2px}
.strip span.ok{background:rgba(63,185,80,.55)}
.strip span.bad{background:var(--down)}
footer{margin-top:32px;color:var(--muted);font-size:12px;display:flex;gap:16px;flex-wrap:wrap}
a{color:inherit}
</style></head><body><main>
<header><div><h1>Project status</h1><div class="sub">Cloudflare Worker, always on. OmniRevive every 10 minutes so it never sleeps; static sites every 5 minutes; other free Render services every 2 hours. A failure emails Samrudh.</div></div>
<div class="sub" id="updated">loading&hellip;</div></header>
<div class="banner" id="banner"><span class="dot"></span><div><strong id="overall">Checking&hellip;</strong><div class="sub" id="counts"></div></div></div>
<div class="grid" id="grid"><div class="card sub">Loading the latest check&hellip;</div></div>
<footer><a href="/status.json">status.json</a><a href="/run">force a check</a><span>Refreshes every 60s</span></footer>
</main>
<script>
const IST={timeZone:'Asia/Kolkata',year:'numeric',month:'short',day:'2-digit',hour:'2-digit',minute:'2-digit',hour12:false};
const ist=s=>{try{return new Date(s).toLocaleString('en-IN',IST)+' IST'}catch(e){return s}};
const el=(t,c,x)=>{const n=document.createElement(t);if(c)n.className=c;if(x!=null)n.textContent=x;return n};
async function load(){
 let s,h={runs:[]};
 try{const b='?t='+Date.now();s=await (await fetch('/status.json'+b,{cache:'no-store'})).json();
  try{h=await (await fetch('/history.json'+b,{cache:'no-store'})).json()}catch(e){}}catch(e){
  document.getElementById('grid').innerHTML='<div class="card">No check has run yet.</div>';return}
 const ts=s.targets||[],down=ts.filter(t=>!t.ok);
 document.querySelector('#banner .dot').className='dot '+(down.length?'down':'up');
 document.getElementById('overall').textContent=down.length===0?'All systems operational':(down.length===ts.length?'Everything is down':down.length+' of '+ts.length+' checks failing');
 document.getElementById('counts').textContent=(ts.length-down.length)+' up \\u00b7 '+down.length+' down \\u00b7 checked '+ist(s.generated_at);
 document.getElementById('updated').textContent='Last check '+ist(s.generated_at);
 const g=document.getElementById('grid');g.innerHTML='';
 for(const t of ts){const c=el('div','card'),r=el('div','row');
  r.appendChild(el('span','dot '+(t.ok?'up':'down')));
  const ti=el('div');ti.appendChild(el('div','group',t.group||''));
  const nl=el('div','name');const a=el('a','url',t.name);a.href=t.url;a.target='_blank';a.rel='noopener';nl.appendChild(a);ti.appendChild(nl);r.appendChild(ti);
  const m=el('div','meta');
  const c1=el('span');c1.innerHTML='HTTP <b>'+(t.status==null?'&mdash;':t.status)+'</b>';m.appendChild(c1);
  const c2=el('span');c2.innerHTML='<b>'+(t.latency_ms!=null?t.latency_ms+' ms':'&mdash;')+'</b>';m.appendChild(c2);
  m.appendChild(el('span',null,ist(t.generated_at||s.generated_at)));r.appendChild(m);c.appendChild(r);
  if(!t.ok)c.appendChild(el('div','detail',t.detail||'failed'));
  if(!t.ok&&t.consecutive>1)c.appendChild(el('div','detail','failing for '+t.consecutive+' checks'));
  g.appendChild(c)}
 const runs=(h.runs||[]).slice(-96);
 if(runs.length){const w=el('div','card');w.appendChild(el('div','sub','Last '+runs.length+' checks (oldest left, newest right)'));
  const st=el('div','strip');for(const x of runs){const sp=el('span',x.overall==='operational'?'ok':'bad');sp.title=ist(x.t)+(x.down&&x.down.length?' - down: '+x.down.join(', '):' - all up');st.appendChild(sp)}
  w.appendChild(st);g.appendChild(w)}
}
load();setInterval(load,60000);
</script></body></html>`;

export default {
  async scheduled(controller, env, ctx) {
    ctx.waitUntil(runChecks(env));
  },
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === "/status.json") {
      const s = (await env.STATUS.get("status", "json")) || { overall: "unknown", targets: [] };
      return new Response(JSON.stringify(s), { headers: { "content-type": "application/json", "cache-control": "no-store" } });
    }
    if (url.pathname === "/history.json") {
      const h = (await env.STATUS.get("history", "json")) || { runs: [] };
      return new Response(JSON.stringify(h), { headers: { "content-type": "application/json", "cache-control": "no-store" } });
    }
    if (url.pathname === "/run") {
      const selfTest = url.searchParams.get("self_test") === "1";
      const s = await runChecks(env, { self_test: selfTest, force: true });
      return new Response(JSON.stringify(s, null, 2), { headers: { "content-type": "application/json", "cache-control": "no-store" } });
    }
    return new Response(PAGE, { headers: { "content-type": "text/html;charset=utf-8", "cache-control": "no-store" } });
  },
};
