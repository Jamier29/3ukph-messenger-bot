// greeting.js
//
// One-time "Happy New Year 2027" thank-you email to people who bought an eSIM from 3UK.
// Nothing is ever sent by itself: the owner presses the button in the console.
//   Who gets it: every email with a delivered eSIM bought directly from 3UK.
//   Left out: unsubscribed people, customers of resellers, and people who already got it.
//   GET  /admin/api/greeting            counts, progress
//   GET  /admin/api/greeting?list=1      who is next (sends nothing)
//   GET  /admin/api/greeting?preview=1   the email, as the customer sees it (HTML)
//   POST /admin/api/greeting {test:true}   send one copy to the owner
//   POST /admin/api/greeting {send:true}   send the next batch (max BATCH a day, so eSIM
//                                          delivery emails never run out of the daily email limit)

const path = require("path");
const ID = "ny2027";
const BATCH = Math.max(1, Number(process.env.GREETING_BATCH || 60));
const GAP_MS = 700; // stay under Resend's per-second limit
const IMG = "https://3ukph.com/greet/newyear-2027.jpg";
const SUBJECT = "Happy New Year from your 3UK Philippines Family! 🎉";
const esc = (s) => String(s == null ? "" : s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const day = () => new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
let d = null;
let job = { running: false, sent: 0, failed: 0, error: "" };
function init(deps) { d = deps; }

const firstName = (n) => { const f = String(n || "").trim().split(/\s+/)[0] || ""; return /^[\p{L}'’.-]{2,20}$/u.test(f) ? f : ""; };

function emailHtml({ name, unsub }) {
  const f = firstName(name);
  return `<!doctype html><html><body style="margin:0;padding:0;background:#dff0fc;font-family:Arial,Helvetica,sans-serif">
<div style="display:none;max-height:0;overflow:hidden">Thank you for every trip, every port and every call home.</div>
<table role="presentation" width="100%" style="background:#dff0fc;padding:20px 10px"><tr><td align="center">
<table role="presentation" width="100%" style="max-width:600px;background:#ffffff;border-radius:16px;overflow:hidden">
<tr><td><a href="https://3ukph.com"><img src="${IMG}" width="600" alt="Happy New Year 2027! Thank you for travelling with us. From the 3UK Philippines Family to you." style="display:block;width:100%;height:auto;border:0"></a></td></tr>
<tr><td style="padding:26px 28px 8px;color:#0b1233;font-size:16px;line-height:1.6">
<p style="margin:0 0 14px">Hi${f ? " " + esc(f) : ""}!</p>
<p style="margin:0 0 14px"><b>Thank you for choosing 3UK Philippines.</b> You trusted us to keep you connected, and that means a lot to our small team.</p>
<p style="margin:0 0 14px">Our promise for 2027: 5-star service, 24/7, all year round. Wherever this year takes you, on land or in port, we're one message away.</p>
<p style="margin:0 0 4px">Wishing you and your family good health, safe travels and many happy calls home.</p>
<p style="margin:18px 0 0"><b style="color:#00166a">The 3UK Philippines Family</b></p></td></tr>
<tr><td style="padding:18px 28px 26px"><a href="https://wa.me/639347069356" style="display:inline-block;background:#128c4a;color:#ffffff;text-decoration:none;font-weight:700;font-size:15px;padding:12px 20px;border-radius:10px;margin:0 8px 8px 0">WhatsApp us</a><a href="https://3ukph.com" style="display:inline-block;background:#cf0507;color:#ffffff;text-decoration:none;font-weight:700;font-size:15px;padding:12px 20px;border-radius:10px">Visit 3ukph.com</a></td></tr>
<tr><td style="background:#0e2578;padding:16px 28px;color:#cfdcff;font-size:12px;line-height:1.6">3UK Philippines · Taguig City, Metro Manila, Philippines<br>You got this because you bought an eSIM from us. <a href="${esc(unsub)}" style="color:#ffffff">Unsubscribe from greetings and promos</a>.</td></tr>
</table></td></tr></table></body></html>`;
}
function emailText({ name, unsub }) {
  const f = firstName(name);
  return `Happy New Year${f ? ", " + f : ""}!\n\nThank you for choosing 3UK Philippines. You trusted us to keep you connected, and that means a lot to our small team.\n\nOur promise for 2027: 5-star service, 24/7, all year round. Wherever this year takes you, on land or in port, we're one message away.\n\nWishing you and your family good health, safe travels and many happy calls home.\n\nThe 3UK Philippines Family\nhttps://3ukph.com | WhatsApp +63 934 706 9356\n\nUnsubscribe: ${unsub}`;
}

// Direct buyers only. Reseller orders carry the reseller's own customer's email, so they are skipped.
async function buyers() {
  const map = new Map(), resellerIccids = new Set();
  let resellerSkipped = 0;
  const add = (email, name) => { const e = String(email || "").trim().toLowerCase(); if (!d.mailer.validEmail(e)) return; const c = map.get(e) || { email: e, name: "" }; if (!c.name && name) c.name = name; map.set(e, c); };
  for (const r of await d.salesRows()) { if (r.reseller) { resellerSkipped++; if (r.iccid) resellerIccids.add(r.iccid); } else add(r.email, r.name); }
  const keys = ((await d.redis(["KEYS", "esims:*"])) || []).filter((k) => !k.startsWith("esims:email:"));
  for (const k of keys) {
    if (await d.isReseller(k.slice(6))) { resellerSkipped++; continue; }
    let list = []; try { list = JSON.parse(await d.redis(["GET", k])) || []; } catch { list = []; }
    for (const r of list) if (!resellerIccids.has(r.iccid)) add(r.email, "");
  }
  return { list: [...map.values()], resellerSkipped };
}
async function plan() {
  const { list, resellerSkipped } = await buyers();
  const low = (a) => new Set((a || []).map((x) => String(x).toLowerCase()));
  // If either list can't be read we stop (an error), rather than email someone who opted out.
  const unsub = low(await d.redis(["SMEMBERS", "mkt:unsub"])), done = low(await d.redis(["SMEMBERS", `greet:${ID}:sent`]));
  const todo = list.filter((c) => !unsub.has(c.email) && !done.has(c.email));
  const today = Number((await d.redis(["GET", `greet:${ID}:day:${day()}`])) || 0);
  return { buyers: list.length, unsubscribed: list.filter((c) => unsub.has(c.email)).length, alreadySent: list.filter((c) => done.has(c.email)).length, todo, sentToday: today, leftToday: Math.max(0, BATCH - today), resellerSkipped };
}
async function deliver(c) {
  const unsub = d.unsubLink(c.email);
  return d.mailer.sendRaw({ to: c.email, subject: SUBJECT, html: emailHtml({ name: c.name, unsub }), text: emailText({ name: c.name, unsub }), headers: { "List-Unsubscribe": `<${unsub}>` } });
}
async function sendBatch() {
  const p = await plan();
  for (const c of p.todo.slice(0, p.leftToday)) {
    // Claim the address first, so nobody can get it twice.
    if (Number(await d.redis(["SADD", `greet:${ID}:sent`, c.email])) !== 1) continue;
    try {
      await deliver(c);
      job.sent++;
      await d.redis(["INCR", `greet:${ID}:day:${day()}`]); await d.redis(["EXPIRE", `greet:${ID}:day:${day()}`, String(3 * 86400)]);
    } catch (e) {
      await d.redis(["SREM", `greet:${ID}:sent`, c.email]).catch(() => {});
      job.failed++; job.error = e.message;
      if (/\((401|403|429)\)/.test(e.message) || job.failed >= 5) break; // limit reached or setup problem
    }
    await wait(d.gapMs == null ? GAP_MS : d.gapMs);
  }
}

function install(app, requireAdmin, express) {
  app.get("/greet/newyear-2027.jpg", (req, res) => res.sendFile(path.join(__dirname, "public", "greet", "newyear-2027.jpg"), { maxAge: "30d" }));
  app.get("/admin/api/greeting", requireAdmin, async (req, res) => {
    try {
      if (req.query.preview === "1") return res.type("html").send(emailHtml({ name: "Maria Santos", unsub: "#" }));
      const p = await plan(); const { todo, ...rest } = p;
      res.json({ ...rest, remaining: todo.length, batch: BATCH, job, ...(req.query.list === "1" ? { next: todo } : {}) });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });
  app.post("/admin/api/greeting", requireAdmin, express.json(), async (req, res) => {
    try {
      if (!d.hasDb() || !d.mailer.configured()) return res.status(400).json({ error: "Database or email is not set up." });
      const b = req.body || {};
      if (b.test === true) { const to = (process.env.BRIEF_EMAIL || "admin@3ukph.com").trim(); await deliver({ email: to, name: "" }); return res.json({ test: true, to }); }
      if (b.send !== true) return res.status(400).json({ error: "Nothing to do." });
      if (job.running) return res.status(409).json({ error: "Already sending." });
      job = { running: true, sent: 0, failed: 0, error: "" };
      sendBatch().catch((e) => { job.error = e.message; }).finally(() => { job.running = false; });
      res.json({ started: true });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });
}
module.exports = { init, install, plan, emailHtml, emailText };
