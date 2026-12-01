// yesim.js
//
// Yesim Partner API (second eSIM supplier, next to eSIMCard). Phase 1: connect and test.
// Docs: https://documenter.getpostman.com/view/19324374/2sA3kbgy28
//
// Render environment:
//   YESIM_API_TOKEN   token from core.yesim.biz -> "Api token" (never share or log it)
//   YESIM_API_URL     optional, default https://partners-api.yesim.biz
//
// The token goes in the query string (?token=...), so every error message is passed through redact().
//
// Endpoints used:
//   GET  /plans?token=                       -> list of plans (id, name, days, data, data_unit, price, currency, ...)
//   GET  /new_esim?token=&plan_id=&payment_id= -> new eSIM with plan (iccid, qrcode "LPA:1$...", ios_tap_link, ...)
//   GET  /sim_info?token=&iccid=             -> status and data_left_mb / data_used_mb / data_package_mb
//   POST /add_plan_iccid?token=&iccid=&plan_id= -> add a plan (top-up) to an existing eSIM
//   GET  /orders?token=                      -> orders with cost_eur

const BASE = String(process.env.YESIM_API_URL || "https://partners-api.yesim.biz").replace(/\/+$/, "");
const TOKEN = () => String(process.env.YESIM_API_TOKEN || "").trim();

function configured() { return !!TOKEN(); }
function redact(s) {
  let out = String(s == null ? "" : s);
  const t = TOKEN();
  if (t) out = out.split(t).join("***");
  return out.replace(/token=[^&\s"']+/gi, "token=***");
}

async function api(method, path, params = {}, timeoutMs = 30000) {
  if (!configured()) throw new Error("YESIM_API_TOKEN is not set in Render.");
  const q = new URLSearchParams({ ...Object.fromEntries(Object.entries(params).filter(([, v]) => v !== undefined && v !== null && v !== "")), token: TOKEN() });
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const r = await fetch(`${BASE}${path}?${q}`, { method, headers: { Accept: "application/json" }, signal: ctrl.signal });
    const text = await r.text();
    let data; try { data = JSON.parse(text); } catch { data = text; }
    // Errors come back as a JSON array of strings, sometimes with HTTP 200.
    const errList = Array.isArray(data) && data.length && data.every((x) => typeof x === "string") ? data : null;
    if (!r.ok || errList) throw new Error(`Yesim ${path} ${r.status}: ${redact(errList ? errList.join("; ") : String(text).slice(0, 300))}`);
    return data;
  } catch (e) {
    if (e.name === "AbortError") throw new Error(`Yesim ${path}: timed out`);
    throw new Error(redact(e.message));
  } finally { clearTimeout(timer); }
}

// ---------- plans ----------
let planCache = { at: 0, list: [] };
function normPlan(p) {
  const n = (v) => { const x = parseFloat(String(v ?? "").replace(/[^0-9.]/g, "")); return Number.isFinite(x) ? x : null; };
  const unit = String(p.data_unit || "GB").toUpperCase();
  const data = n(p.data);
  return {
    id: String(p.id || ""), oldId: p.old_id != null ? String(p.old_id) : null, name: String(p.name || ""),
    days: n(p.days), dataGB: data == null ? null : (unit === "MB" ? data / 1024 : data),
    type: p.plan_type || null, countries: p.countries_included || null, iso2: p.countryIso2 || null,
    operators: p.operators || null, cost: n(p.price), retail: n(p.retail_price), currency: String(p.currency || "EUR").toUpperCase(), raw: p
  };
}
async function plans({ fresh = false } = {}) {
  if (!fresh && planCache.list.length && Date.now() - planCache.at < 6 * 3600000) return planCache.list;
  const d = await api("GET", "/plans");
  const arr = Array.isArray(d) ? d : (d && (d.plans || d.data || d.items)) || [];
  planCache = { at: Date.now(), list: arr.map(normPlan).filter((p) => p.id) };
  return planCache.list;
}
// Find plans for a destination by name / ISO2 (simple match; Phase 2 maps these into the main catalog).
async function findPlans(dest) {
  const q = String(dest || "").trim().toLowerCase();
  if (!q) return [];
  const list = await plans();
  return list.filter((p) => p.name.toLowerCase().startsWith(q) || String(p.iso2 || "").toLowerCase() === q ||
    (typeof p.countries === "string" && p.countries.toLowerCase().includes(q)));
}

// ---------- eSIMs ----------
function simFields(d) {
  const s = d && typeof d === "object" ? d : {};
  const lpa = typeof s.qrcode === "string" && /^LPA:1\$/i.test(s.qrcode) ? s.qrcode : null;
  const parts = lpa ? lpa.split("$") : [];
  return {
    iccid: s.iccid ? String(s.iccid) : null, lpa, smdp: parts[1] || null, matching: parts[2] || null,
    ios: s.ios_tap_link || null, android: null, status: s.status_qr || null,
    planId: s.active_plan_id || null, activatedAt: s.plan_activated_at || null, expiresAt: s.plan_expired_at || null,
    dataLeftMB: s.data_left_mb != null ? Number(s.data_left_mb) : null, dataUsedMB: s.data_used_mb != null ? Number(s.data_used_mb) : null,
    dataPackageMB: s.data_package_mb != null ? Number(s.data_package_mb) : null
  };
}
// Buy a new eSIM with a plan. paymentId = our order reference (shows in Yesim /orders).
async function purchase(planId, paymentId) {
  if (!planId) throw new Error("Yesim purchase: plan id missing.");
  const d = await api("GET", "/new_esim", { plan_id: planId, payment_id: paymentId }, 60000);
  const f = simFields(d);
  if (!f.iccid || !f.lpa) throw new Error("Yesim purchase: no ICCID/QR in the response.");
  return { ...f, supplier: "yesim", raw: d };
}
async function simInfo(iccid) { return simFields(await api("GET", "/sim_info", { iccid: String(iccid) })); }
async function topUp(iccid, planId) { return api("POST", "/add_plan_iccid", { iccid: String(iccid), plan_id: planId }, 60000); }
async function orders() { const d = await api("GET", "/orders"); return Array.isArray(d) ? d : (d && (d.orders || d.data)) || []; }

module.exports = { configured, plans, findPlans, purchase, simInfo, topUp, orders, redact, normPlan };
