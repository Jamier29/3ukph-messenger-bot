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

// ---------------------------------------------------------------------------
// Phase 2: use Yesim automatically when it is cheaper.
//
// 1) Catalog overlay: for each eSIMCard plan with the same destination, data and days as a Yesim plan, if the
//    Yesim price (cost EUR x YESIM_EUR_PHP x YESIM_MARKUP) is LOWER than our current price, the plan's price drops
//    to it and the plan is marked supplier "yesim". Same planId, same name, so nothing else in the bot changes.
//    Regional plans switch only when Yesim covers every country of our plan.
// 2) wrapEsimcard(): the existing eSIMCard helpers (findPackage, packageDetail, purchase, usage, findEntry)
//    transparently handle Yesim plans/ICCIDs, so every order path (bot, console, website, partner API) works.
//
// Render (optional): YESIM_ROUTING=off to switch Yesim off, YESIM_MARKUP (default 1.45), YESIM_EUR_PHP (default 73.5)
// ---------------------------------------------------------------------------
const MARKUP = () => Number(process.env.YESIM_MARKUP) > 1 ? Number(process.env.YESIM_MARKUP) : 1.45;
const EUR_PHP = () => Number(process.env.YESIM_EUR_PHP) > 0 ? Number(process.env.YESIM_EUR_PHP) : 73.5;
function routingOn() { return configured() && String(process.env.YESIM_ROUTING || "on").toLowerCase() !== "off"; }

const NAME_MAP = { "usa": "United States", "uk": "United Kingdom", "uae": "United Arab Emirates", "korea": "South Korea", "bosnia and herzegovina": "Bosnia Herzegovina", "macedonia": "North Macedonia" };
function baseDest(name) {
  // "Indonesia 20GB_20250318" / "Indonesia 2GB-15D" / "Europe 30GB" -> "Indonesia" / "Europe"
  const m = String(name || "").match(/^(.*?)\s+\d+(?:\.\d+)?\s*GB(?![a-z])/i);
  if (!m) return null;
  const d = m[1].trim();
  return NAME_MAP[d.toLowerCase()] || d;
}
// Countries in Yesim regional packages (from Yesim "B2B prices Q3 2026", Dec 1, 2026). Used when the API doesn't list them.
const REGION_COVERAGE = {"Middle East": ["United Arab Emirates", "Saudi Arabia", "Egypt", "Bahrain", "Jordan", "Kuwait", "Morocco", "Qatar", "Oman"], "Europe": ["Austria", "Belgium", "Bulgaria", "Croatia", "Cyprus", "Czech Republic", "Denmark", "Estonia", "Finland", "France", "Germany", "Greece", "Hungary", "Iceland", "Ireland", "Italy", "Latvia", "Liechtenstein", "Lithuania", "Luxembourg", "Malta", "Netherlands", "Norway", "Poland", "Portugal", "Romania", "Serbia", "Slovakia", "Slovenia", "Spain", "Sweden", "Switzerland", "United Kingdom"], "Balkans": ["Albania", "Bosnia and Herzegovina", "Bulgaria", "Croatia", "Greece", "Macedonia", "Montenegro", "Romania", "Serbia", "Slovenia", "Turkey"], "Latin America": ["Argentina", "Brazil", "Chile", "Colombia", "Costa Rica", "Ecuador", "El Salvador", "French Guiana", "Mexico", "Panama", "Peru"], "North America": ["Canada", "Mexico", "United States"]};
REGION_COVERAGE["Global Package"] = ["Afghanistan", "Albania", "Algeria", "Andorra", "Argentina", "Armenia", "Australia", "Austria", "Azerbaijan", "Bahrain", "Bangladesh", "Belarus", "Belgium", "Bosnia and Herzegovina", "Brazil", "Bulgaria", "Cambodia", "Canada", "Chad", "Chile", "China", "Colombia", "Congo Dem. Rep", "Congo Republic", "Costa Rica", "Croatia", "Cyprus", "Czech Republic", "Denmark", "Ecuador", "Egypt", "El Salvador", "Estonia", "Faroe Islands", "Finland", "France", "French Guiana", "Gabon", "Georgia", "Germany", "Ghana", "Gibraltar", "Greece", "Guadeloupe", "Hong Kong", "Hungary", "Iceland", "India", "Indonesia", "Iraq", "Ireland", "Israel", "Italy", "Jamaica", "Japan", "Jordan", "Kazakhstan", "Kenya", "Kuwait", "Kyrgyzstan", "Laos", "Latvia", "Liechtenstein", "Lithuania", "Luxembourg", "Macao China", "Macedonia", "Madagascar", "Malawi", "Malaysia", "Malta", "Mauritius", "Mexico", "Moldova", "Mongolia", "Montenegro", "Morocco", "Nepal", "Netherlands", "Netherlands Antilles", "New Zealand", "Niger", "Nigeria", "Norway", "Pakistan", "Panama", "Paraguay", "Peru", "Philippines", "Poland", "Portugal", "Qatar", "Reunion", "Romania", "Russian Federation", "Saudi Arabia", "Serbia", "Singapore", "Slovakia", "Slovenia", "South Africa", "South Korea", "Spain", "Sri Lanka", "Sweden", "Switzerland", "Taiwan", "Tanzania", "Thailand", "Tunisia", "Turkey", "Uganda", "Ukraine", "United Arab Emirates", "United Kingdom", "United States", "Uruguay", "Uzbekistan", "Vietnam", "Zambia"];
REGION_COVERAGE["Global Lite"] = ["Albania", "Algeria", "Andorra", "Argentina", "Armenia", "Australia", "Austria", "Azerbaijan", "Bahrain", "Bangladesh", "Belarus", "Belgium", "Bosnia and Herzegovina", "Brazil", "Bulgaria", "Canada", "Chile", "China", "Costa Rica", "Croatia", "Cyprus", "Czech Republic", "Denmark", "Ecuador", "Egypt", "Estonia", "Faroe Islands", "Finland", "France", "Georgia", "Germany", "Greece", "Hong Kong", "Hungary", "Iceland", "India", "Indonesia", "Ireland", "Israel", "Italy", "Japan", "Kazakhstan", "Kuwait", "Kyrgyzstan", "Latvia", "Liechtenstein", "Lithuania", "Luxembourg", "Macao China", "Macedonia", "Malaysia", "Malta", "Mexico", "Moldova", "Montenegro", "Morocco", "Netherlands", "New Zealand", "Norway", "Pakistan", "Peru", "Philippines", "Poland", "Portugal", "Qatar", "Reunion", "Romania", "Russian Federation", "Saudi Arabia", "Serbia", "Singapore", "Slovakia", "Slovenia", "South Africa", "South Korea", "Spain", "Sri Lanka", "Sweden", "Switzerland", "Taiwan", "Thailand", "Tunisia", "Turkey", "Ukraine", "United Arab Emirates", "United Kingdom", "United States", "Uruguay", "Uzbekistan", "Vietnam"];
const COUNTRY_FIX = { "bosnia and herzegovina": "Bosnia Herzegovina", "macedonia": "North Macedonia", "russian federation": "Russia", "macao china": "Macao", "usa": "United States", "uk": "United Kingdom" };
const fixCountry = (c) => COUNTRY_FIX[String(c).trim().toLowerCase()] || String(c).trim();
function coverageOf(y, dest) {
  const api = countryList(y.countries);
  const list = api && api.length > 1 ? api : (REGION_COVERAGE[dest] || null);
  return list ? list.map((c) => fixCountry(c.replace(/\b\w/g, (m) => m.toUpperCase()))) : null;
}
function countryList(v) {
  if (Array.isArray(v)) return v.map((x) => String(x && (x.name || x.country || x) || "").trim().toLowerCase()).filter(Boolean);
  if (typeof v === "string") return v.split(/[,;|]/).map((s) => s.trim().toLowerCase()).filter(Boolean);
  return null;
}
const gbOf = (s) => { const m = String(s || "").match(/([\d.]+)\s*(GB|MB)/i); return m ? parseFloat(m[1]) / (m[2].toUpperCase() === "MB" ? 1024 : 1) : null; };

let overlayIndex = new Map(); // "dest|gb|days" -> cheapest Yesim plan
let overlayStats = { at: null, swapped: 0, checked: 0, added: 0 };
async function buildOverlayIndex() {
  const list = await plans({ fresh: true });
  const idx = new Map();
  for (const p of list) {
    if (!(p.cost > 0) || !(p.dataGB > 0) || !(p.days > 0) || p.currency !== "EUR") continue;
    const d = baseDest(p.name);
    if (!d) continue;
    const k = `${d.toLowerCase()}|${+p.dataGB.toFixed(2)}|${p.days}`;
    if (!idx.has(k) || idx.get(k).cost > p.cost) idx.set(k, p);
  }
  overlayIndex = idx;
  return idx.size;
}
// Pure function: returns the catalog with cheaper Yesim plans swapped in. usdToPhp = the catalog's rate.
let lastRate = 65;
function overlay(rawPlans, usdToPhp) {
  if (usdToPhp > 0) lastRate = usdToPhp;
  if (!routingOn() || !overlayIndex.size) return rawPlans;
  let swapped = 0, checked = 0;
  const out = rawPlans.map((p) => {
    if (p.unlimited || p.voiceSms || !(p.retailPrice > 0)) return p;
    const gb = gbOf(p.data);
    if (!gb || !p.validityDays) return p;
    const y = overlayIndex.get(`${String(p.destination).toLowerCase()}|${+gb.toFixed(2)}|${p.validityDays}`);
    if (!y) return p;
    checked++;
    if (p.scope && p.scope !== "country") {
      const ours = Array.isArray(p.countries) ? p.countries.map((c) => String(c).toLowerCase()) : null;
      const cov = coverageOf(y, p.destination);
      const theirs = cov ? cov.map((c) => c.toLowerCase()) : null;
      if (!ours || !theirs || !ours.every((c) => theirs.includes(c))) return p; // Yesim must cover every country we promise
    }
    const costPHP = y.cost * EUR_PHP();
    const newRetailUSD = Math.round((costPHP * MARKUP() / usdToPhp) * 100) / 100;
    if (!(newRetailUSD < p.retailPrice)) return p;
    swapped++;
    return { ...p, retailPrice: newRetailUSD, supplier: "yesim", yesimPlanId: y.id, yesimName: y.name, yesimCostUSD: Math.round((costPHP / usdToPhp) * 10000) / 10000, esimcardRetailUSD: p.retailPrice };
  });
  // Add Yesim plans that eSIMCard doesn't have at all (e.g. Europe 30GB / 30 days), for destinations we already sell.
  const have = new Set(), scopeOf = new Map();
  for (const p of rawPlans) {
    if (!scopeOf.has(p.destination)) scopeOf.set(p.destination, p.scope || "country");
    if (p.unlimited || p.voiceSms) continue;
    const gb = gbOf(p.data); if (gb && p.validityDays) have.add(`${String(p.destination).toLowerCase()}|${+gb.toFixed(2)}|${p.validityDays}`);
  }
  const destByLower = new Map([...scopeOf.keys()].map((d) => [String(d).toLowerCase(), d]));
  let added = 0;
  for (const [k, y] of overlayIndex) {
    if (have.has(k)) continue;
    const [dl, gbS, daysS] = k.split("|"); const gb = Number(gbS), days = Number(daysS);
    // Yesim's two global packages go under our "global" destination as their own products.
    const isGlobal = dl === "global lite" || dl === "global package";
    const dest = isGlobal ? destByLower.get("global") : destByLower.get(dl);
    if (!dest || !(gb >= 1)) continue;
    const scope = isGlobal ? (scopeOf.get(dest) || "global") : (scopeOf.get(dest) || "country");
    let countries;
    if (scope !== "country") { countries = coverageOf(y, isGlobal ? (dl === "global lite" ? "Global Lite" : "Global Package") : dest); if (!countries || countries.length < 2) continue; }
    const costPHP = y.cost * EUR_PHP();
    out.push({ destination: dest, scope, name: isGlobal ? `${gb}GB eSIM Data for ${days} Days for Global (${countries.length} countries)` : `${gb}GB eSIM Data for ${days} Days for ${dest}`, voiceSms: false, unlimited: false, data: `${gb}GB`, validityDays: days,
      retailPrice: Math.round((costPHP * MARKUP() / usdToPhp) * 100) / 100, ...(countries ? { countries } : {}),
      networks: Array.isArray(y.operators) ? y.operators.map((o) => (o && (o.name || o.operator)) || o).filter((o) => typeof o === "string").join(", ") : (typeof y.operators === "string" ? y.operators : undefined),
      packageId: y.id, supplier: "yesim", yesimOnly: true, yesimPlanId: y.id, yesimName: y.name, yesimCostUSD: Math.round((costPHP / usdToPhp) * 10000) / 10000 });
    added++;
  }
  overlayStats = { at: new Date().toISOString(), swapped, checked, added };
  return out;
}
function stats() { return { ...overlayStats, yesimPlans: overlayIndex.size, routing: routingOn(), markup: MARKUP(), eurPhp: EUR_PHP() }; }

// --- Yesim ICCIDs (so usage checks go to the right supplier) ---
const myIccids = new Set();
let R = null;
function rememberIccid(ic) { if (!ic) return; myIccids.add(String(ic)); if (R) R(["SADD", "yesim:iccids", String(ic)]).catch(() => {}); }
async function isYesimIccid(ic) {
  ic = String(ic || "");
  if (myIccids.has(ic)) return true;
  if (R) { const v = await R(["SISMEMBER", "yesim:iccids", ic]).catch(() => 0); if (Number(v) === 1) { myIccids.add(ic); return true; } }
  return false;
}
function usageView(ic, s) {
  const fmt = (mb) => (mb == null || !Number.isFinite(mb) ? null : mb >= 1024 ? `${(mb / 1024).toFixed(2)} GB` : `${Math.round(mb)} MB`);
  const total = s.dataPackageMB, left = s.dataLeftMB, used = s.dataUsedMB != null ? s.dataUsedMB : (total != null && left != null ? Math.max(0, total - left) : null);
  return { iccid: ic, total: fmt(total), used: fmt(used), remaining: fmt(left), percentUsed: total ? Math.round(((used || 0) / total) * 100) : null,
    statusText: s.status, status: s.status, expires: s.expiresAt ? new Date(String(s.expiresAt).replace(" ", "T") + (/[zZ+]/.test(String(s.expiresAt)) ? "" : "Z")).toISOString() : null,
    activated: s.activatedAt || null, bundle: undefined, onAccount: true, supplier: "yesim" };
}

// Make the eSIMCard helper object Yesim-aware. findRaw(packageId) -> catalog plan (to see if it routes to Yesim).
function wrapEsimcard(esims, { redis, findRaw }) {
  R = redis || null;
  const orig = { findPackage: esims.findPackage, packageDetail: esims.packageDetail, purchase: esims.purchase, usage: esims.usage, findEntry: esims.findEntry };
  esims.findPackage = async (name, hint = {}) => {
    const raw = hint && hint.packageId ? findRaw(hint.packageId, name) : null;
    if (raw && raw.supplier === "yesim" && routingOn()) return { id: "yesim:" + raw.yesimPlanId, name, price: raw.yesimCostUSD, supplier: "yesim" };
    return orig.findPackage(name, hint);
  };
  esims.packageDetail = async (id) => {
    if (String(id).startsWith("yesim:")) {
      const pid = String(id).slice(6);
      const p = (await plans()).find((x) => x.id === pid);
      if (!p) throw Object.assign(new Error("This Yesim plan is no longer available."), { status: 409 });
      // Current cost in USD at the catalog rate: deliverEsim refuses to buy if it rose more than 10% since the price was set.
      return { name: null, price: Math.round((p.cost * EUR_PHP() / lastRate) * 10000) / 10000, yesimCostEUR: p.cost };
    }
    return orig.packageDetail(id);
  };
  esims.purchase = async (id) => {
    if (String(id).startsWith("yesim:")) {
      const sim = await purchase(String(id).slice(6), "3UK-" + Date.now().toString(36).toUpperCase());
      rememberIccid(sim.iccid);
      console.log("[yesim] bought", sim.iccid);
      return sim;
    }
    return orig.purchase(id);
  };
  esims.usage = async (iccid) => {
    const ic = String(iccid || "").replace(/\D/g, "");
    if (configured() && await isYesimIccid(ic)) return usageView(ic, await simInfo(ic));
    try { return await orig.usage(iccid); }
    catch (e) {
      if (!configured()) throw e;
      try { const s = await simInfo(ic); if (s && s.iccid) { rememberIccid(ic); return usageView(ic, s); } } catch (_) { /* not Yesim either */ }
      throw e;
    }
  };
  esims.findEntry = async (iccid) => {
    const ic = String(iccid || "").replace(/\D/g, "");
    if (configured() && await isYesimIccid(ic)) return { found: true, entry: { iccid: ic, supplier: "yesim" } };
    const f = await orig.findEntry(iccid);
    if (f.found === false && configured()) { try { const s = await simInfo(ic); if (s && s.iccid) { rememberIccid(ic); return { found: true, entry: { iccid: ic, supplier: "yesim" } }; } } catch (_) {} }
    return f;
  };
  return esims;
}

module.exports.overlay = overlay;
module.exports.buildOverlayIndex = buildOverlayIndex;
module.exports.wrapEsimcard = wrapEsimcard;
module.exports.overlayStats = stats;
module.exports.routingOn = routingOn;
