// reseller.js
//
// Reseller program: approved resellers get a lower price than retail so they
// can resell at a profit.
//
//   Starter reseller (free to join): cost + RESELLER_STARTER_MARKUP % (default 25)
//   Gold reseller (₱5,000+ wallet):  cost + RESELLER_GOLD_MARKUP % (default 20)
//
// Prices are rounded UP to the whole peso. If cost + markup would leave the
// reseller less than RESELLER_MIN_PROFIT pesos (default 30) when they sell at
// our retail price, the reseller price is lowered to retail - that amount.
// On very cheap plans where even that doesn't fit, we split the margin 50/50.
// (Same rules as the "3UKPH_Reseller_Pricing_INTERNAL.xlsx" workbook.)
//
// YOUR COST is private. It is NOT stored in this (public) GitHub repo. Upload
// the eSIMCard "reseller_pricing" export in the Admin Console
// (https://3ukph.com/admin/console -> Reseller prices). It is saved in your
// Upstash database and reloaded on every restart. If the price sheet at
// PRICE_SHEET_URL has a "Price" (cost) column, costs are refreshed from it too.
//
// Approved resellers (by Messenger ID) are also saved in Upstash
// ("reseller:member:<id>"). Approve or remove them in the Admin Console.

const zlib = require("zlib");

const STARTER = Number(process.env.RESELLER_STARTER_MARKUP ?? 25) / 100;
const GOLD = Number(process.env.RESELLER_GOLD_MARKUP ?? 20) / 100;
const MIN_PROFIT = Number(process.env.RESELLER_MIN_PROFIT ?? 30);

let redis = null;          // async (command[]) => result, or null when Upstash isn't set
let costs = new Map();     // costKey -> cost in USD
let costsInfo = { count: 0, updatedAt: null, source: "none" };
const membersMemory = new Map(); // fallback when Upstash isn't set

function norm(s) {
  return String(s || "").toLowerCase().replace(/\s+/g, " ").trim();
}
function costKey(destination, name, validityDays, retailUSD) {
  return [norm(destination), norm(name), Math.round(Number(validityDays) || 0), (Math.round(Number(retailUSD) * 100) / 100).toFixed(2)].join("|");
}

// --- Costs -----------------------------------------------------------------
function cellText(v) {
  if (v === null || v === undefined) return "";
  if (typeof v === "object") {
    if (v.richText) return v.richText.map((t) => t.text).join("");
    if (v.text !== undefined) return String(v.text);
    if (v.result !== undefined) return String(v.result);
  }
  return String(v);
}
function cellNumber(v) {
  if (v && typeof v === "object" && v.result !== undefined) v = v.result;
  const n = typeof v === "number" ? v : parseFloat(String(v || "").replace(/[^0-9.\-]/g, ""));
  return Number.isFinite(n) ? n : NaN;
}

// Reads an ExcelJS workbook with columns Destination, Name, Validity, Price (= cost), Retail Price.
function costsFromWorkbook(wb) {
  const map = new Map();
  wb.eachSheet((ws) => {
    const header = {};
    ws.getRow(1).eachCell((c, col) => (header[cellText(c.value).trim().toLowerCase()] = col));
    const need = ["destination", "name", "validity", "price", "retail price"];
    if (need.some((h) => !header[h])) return;
    ws.eachRow((row, r) => {
      if (r === 1) return;
      let dest = cellText(row.getCell(header["destination"]).value).trim();
      const name = cellText(row.getCell(header["name"]).value).trim();
      const cost = cellNumber(row.getCell(header["price"]).value);
      const retail = cellNumber(row.getCell(header["retail price"]).value);
      const days = cellNumber(row.getCell(header["validity"]).value);
      if (!dest || !name || !(cost > 0) || !(retail > 0)) return;
      map.set(costKey(dest, name, days, retail), Math.round(cost * 100) / 100);
    });
  });
  return map;
}

async function saveCosts(map, source) {
  costs = map;
  costsInfo = { count: map.size, updatedAt: new Date().toISOString(), source };
  if (!redis) return { saved: false };
  const packed = zlib.gzipSync(JSON.stringify({ info: costsInfo, costs: [...map] })).toString("base64");
  await redis(["SET", "reseller:costs", packed]);
  return { saved: true };
}

async function loadCosts() {
  if (!redis) return;
  try {
    const packed = await redis(["GET", "reseller:costs"]);
    if (!packed) return console.log("[reseller] No reseller costs uploaded yet (Admin Console -> Reseller prices).");
    const data = JSON.parse(zlib.gunzipSync(Buffer.from(packed, "base64")).toString("utf8"));
    costs = new Map(data.costs);
    costsInfo = data.info || { count: costs.size };
    console.log(`[reseller] Loaded costs for ${costs.size} plans (uploaded ${costsInfo.updatedAt}).`);
  } catch (err) {
    console.error("[reseller] Could not load reseller costs:", err.message);
  }
}

// --- Prices ----------------------------------------------------------------
function tierMarkup(tier) {
  return tier === "gold" ? GOLD : STARTER;
}

// rawPlan: catalog entry (destination, name, validityDays, retailPrice in USD). rate: pesos per USD.
function costOf(rawPlan) {
  if (!rawPlan) return null;
  if (rawPlan.supplier === "yesim" && rawPlan.yesimCostUSD > 0) return rawPlan.yesimCostUSD; // plan bought from Yesim (yesim.js)
  const c = costs.get(costKey(rawPlan.destination, rawPlan.name, rawPlan.validityDays, rawPlan.retailPrice));
  return c > 0 ? c : null;
}
function resellerPrice(rawPlan, tier, rate) {
  if (!rawPlan) return null;
  const cost = costOf(rawPlan);
  if (!(cost > 0)) return null;
  const cp = cost * rate;
  const rp = Math.round(rawPlan.retailPrice * rate * 100) / 100;
  const target = Math.ceil(+(cp * (1 + tierMarkup(tier))).toFixed(6));
  const cap = rp - MIN_PROFIT;
  const price = target <= cap ? target : Math.max(Math.floor(cap), Math.ceil(+(cp + (rp - cp) / 2).toFixed(6)));
  if (!(price > cp) || price > rp) return null; // safety: never below cost or above retail
  return { pricePHP: price, profitAtRetailPHP: Math.round((rp - price) * 100) / 100 };
}

// --- Members ---------------------------------------------------------------
async function getOwnMember(psid) {
  if (!psid) return null;
  if (!redis) return membersMemory.get(psid) || null;
  const v = await redis(["GET", `reseller:member:${psid}`]);
  try { return v ? JSON.parse(v) : null; } catch { return null; }
}
// A staff number (see "Staff numbers" below) is treated as its Gold reseller: same tier, same prices, same wallet.
async function getMember(psid) {
  const own = await getOwnMember(psid);
  if (own) return own;
  const owner = await ownerOf(psid);
  if (owner === psid) return null;
  const rec = await getOwnMember(owner);
  return rec ? { ...rec, staffOf: owner } : null;
}

async function setMember(psid, record) {
  if (!record) {
    // Removing someone also clears any old application, so they stop seeing reseller price previews.
    membersMemory.delete(psid);
    membersMemory.delete("applicant:" + psid);
    if (redis) await redis(["DEL", `reseller:member:${psid}`, `reseller:applicant:${psid}`]);
    return null;
  }
  const rec = { tier: record.tier === "gold" ? "gold" : "starter", name: String(record.name || "").slice(0, 80), contact: String(record.contact || "").slice(0, 120), since: record.since || new Date().toISOString() };
  membersMemory.set(psid, rec);
  if (redis) await redis(["SET", `reseller:member:${psid}`, JSON.stringify(rec)]);
  return rec;
}

async function listMembers() {
  if (!redis) return [...membersMemory].filter(([k]) => !k.startsWith("applicant:")).map(([psid, r]) => ({ psid, ...r }));
  const keys = (await redis(["KEYS", "reseller:member:*"])) || [];
  const out = [];
  const seen = new Set();
  for (const k of keys.slice(0, 200)) {
    const id = k.split(":").pop();
    const r = await getOwnMember(id).catch(() => null);
    if (r) { out.push({ psid: id, ...r }); seen.add(id); }
  }
  // Wallets whose reseller record is gone (e.g. status saved as "Not a reseller" by mistake): still listed,
  // so their balance and history never disappear from the console. Reapprove them in their chat.
  const wkeys = [...((await redis(["KEYS", "reseller:wallet:*"]).catch(() => [])) || []), ...((await redis(["KEYS", "reseller:ledger:*"]).catch(() => [])) || [])];
  for (const k of wkeys) {
    const id = k.split(":").pop();
    if (seen.has(id) || (await ownerOf(id)) !== id) continue;
    seen.add(id);
    out.push({ psid: id, tier: "removed", removed: true, name: "", contact: "", since: "" });
  }
  return out.sort((a, b) => String(a.since).localeCompare(String(b.since)));
}

const STAFF_SEED = process.env.RESELLER_STAFF != null ? process.env.RESELLER_STAFF
  : "wa639173211617=wa639176262242|wa639285198783|wa639088741602|wa639088647259"; // TRIPHAPPY.PH staff
function init(redisFn) {
  redis = redisFn;
  const p = loadCosts();
  Promise.resolve(p).catch(() => {}).then(() => seedStaff(STAFF_SEED)).catch((e) => console.error("[reseller] staff seed failed:", e.message));
  return p;
}

function getCostsInfo() {
  return { ...costsInfo, starterMarkupPercent: STARTER * 100, goldMarkupPercent: GOLD * 100, minResellerProfit: MIN_PROFIT };
}

module.exports = { costOf, init, costsFromWorkbook, saveCosts, resellerPrice, getMember, setMember, listMembers, getCostsInfo };

// --- Wallet + purchase tracker ---------------------------------------------
// Balance:  reseller:wallet:<psid>  (integer, in centavos, so no rounding drift)
// History:  reseller:ledger:<psid>  (newest first, last 1000 entries)
// Entry types: topup (+), order (wallet: -, other payment: 0), refund (+), adjust (+/-)
const LEDGER_MAX = 1000;
const walletMemory = new Map();
const ledgerMemory = new Map();
const cents = (php) => Math.round(Number(php) * 100);

async function getBalance(psid) {
  psid = await ownerOf(psid);
  if (!redis) return (walletMemory.get(psid) || 0) / 100;
  return (Number(await redis(["GET", `reseller:wallet:${psid}`])) || 0) / 100;
}

async function addLedger(psid, entry) {
  const e = { id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6), at: new Date().toISOString(), ...entry };
  if (!redis) {
    const l = ledgerMemory.get(psid) || [];
    l.unshift(e); l.length = Math.min(l.length, LEDGER_MAX); ledgerMemory.set(psid, l);
    return e;
  }
  await redis(["LPUSH", `reseller:ledger:${psid}`, JSON.stringify(e)]);
  await redis(["LTRIM", `reseller:ledger:${psid}`, 0, LEDGER_MAX - 1]);
  return e;
}

async function getLedger(psid, limit = 200) {
  psid = await ownerOf(psid);
  if (!redis) return (ledgerMemory.get(psid) || []).slice(0, limit);
  const rows = (await redis(["LRANGE", `reseller:ledger:${psid}`, 0, limit - 1])) || [];
  return rows.map((r) => { try { return JSON.parse(r); } catch { return null; } }).filter(Boolean);
}

// Changes the balance by `deltaPHP` (negative = deduct). If allowNegative is false
// and the balance would go below zero, nothing changes and { ok:false } is returned.
async function changeBalance(psid, deltaPHP, allowNegative) {
  const d = cents(deltaPHP);
  if (!redis) {
    const now = (walletMemory.get(psid) || 0) + d;
    if (now < 0 && !allowNegative) return { ok: false, balance: (now - d) / 100 };
    walletMemory.set(psid, now);
    return { ok: true, balance: now / 100 };
  }
  const now = Number(await redis(["INCRBY", `reseller:wallet:${psid}`, d]));
  if (now < 0 && !allowNegative) {
    const back = Number(await redis(["INCRBY", `reseller:wallet:${psid}`, -d]));
    return { ok: false, balance: back / 100 };
  }
  return { ok: true, balance: now / 100 };
}

// Admin: top-up, refund or adjust. amountPHP > 0 adds, adjust may be negative.
async function walletTransaction(psid, { type, amountPHP, note, by }) {
  if (!["topup", "refund", "adjust"].includes(type)) throw new Error("Type must be topup, refund or adjust.");
  const amt = Math.round(Number(amountPHP) * 100) / 100;
  if (!Number.isFinite(amt) || amt === 0 || Math.abs(amt) > 1000000) throw new Error("Enter a valid amount.");
  if (type !== "adjust" && amt < 0) throw new Error("Top-ups and refunds must be positive.");
  psid = await ownerOf(psid);
  const r = await changeBalance(psid, amt, true);
  const entry = await addLedger(psid, { type, amount: amt, balanceAfter: r.balance, note: String(note || "").slice(0, 200), by: by || "admin" });
  return { balance: r.balance, entry };
}

// Bot: a reseller order paid from the wallet. Deducts only if the balance covers it.
async function walletOrder(psid, { pricePHP, plan, retailPHP, email }) {
  const w = await ownerOf(psid);
  const r = await changeBalance(w, -pricePHP, false);
  if (!r.ok) return { ok: false, balance: r.balance };
  const entry = await addLedger(w, { type: "order", method: "Wallet", amount: -pricePHP, balanceAfter: r.balance, plan, retail: retailPHP, email, status: "paid from wallet" + staffNote(psid, w) });
  return { ok: true, balance: r.balance, entry };
}

// Bot: a reseller order paid another way (GCash etc.) -- logged, balance unchanged.
async function logOrder(psid, { pricePHP, plan, retailPHP, method, email }) {
  const w = await ownerOf(psid);
  const balance = await getBalance(w);
  return addLedger(w, { type: "order", method, amount: 0, price: pricePHP, balanceAfter: balance, plan, retail: retailPHP, email, status: `awaiting ${method} payment` + staffNote(psid, w) });
}

function summarize(ledger) {
  const orders = ledger.filter((e) => e.type === "order");
  const spent = (e) => (e.method === "Wallet" ? -e.amount : e.price || 0);
  const monthKey = new Date().toISOString().slice(0, 7);
  const month = orders.filter((e) => String(e.at).startsWith(monthKey));
  return {
    orders: orders.length,
    purchased: Math.round(orders.reduce((s, e) => s + spent(e), 0) * 100) / 100,
    ordersThisMonth: month.length,
    purchasedThisMonth: Math.round(month.reduce((s, e) => s + spent(e), 0) * 100) / 100,
    toppedUp: Math.round(ledger.filter((e) => e.type === "topup").reduce((s, e) => s + e.amount, 0) * 100) / 100,
    lastOrderAt: orders[0] ? orders[0].at : null
  };
}

// Name/contact from the Messenger application, used when the admin approves.
async function saveApplicant(psid, info) {
  const rec = { name: String(info.name || "").slice(0, 80), contact: String(info.contact || "").slice(0, 120), at: new Date().toISOString() };
  membersMemory.set("applicant:" + psid, rec);
  if (redis) await redis(["SET", `reseller:applicant:${psid}`, JSON.stringify(rec)]);
}
async function getApplicant(psid) {
  if (!redis) return membersMemory.get("applicant:" + psid) || null;
  const v = await redis(["GET", `reseller:applicant:${psid}`]);
  try { return v ? JSON.parse(v) : null; } catch { return null; }
}


// --- Staff numbers ---------------------------------------------------------
// Extra chat ids (e.g. a travel agency's staff WhatsApp numbers) that order as a Gold reseller:
// they see the reseller's prices and every order is paid from the reseller's ONE wallet.
//   reseller:staff:<staffId>   = ownerId
//   reseller:staffof:<ownerId> = set of staffIds
// Render setting (optional, applied once): RESELLER_STAFF = "owner=staff1|staff2;owner2=staff3"
const staffMemory = new Map();
const staffNote = (psid, owner) => (psid !== owner ? ` · by staff ${String(psid).replace(/^wa/, "+")}` : "");
async function ownerOf(psid) {
  if (!psid) return psid;
  let v = null;
  if (redis) { try { v = await redis(["GET", `reseller:staff:${psid}`]); } catch (_) { v = null; } }
  else v = staffMemory.get(String(psid)) || null;
  return v || psid;
}
async function listStaff(owner) {
  if (!redis) return [...staffMemory].filter(([, o]) => o === owner).map(([k]) => k);
  return ((await redis(["SMEMBERS", `reseller:staffof:${owner}`])) || []).sort();
}
function normId(id) {
  const t = String(id || "").trim();
  if (/^wa\d+$/.test(t)) return t;
  let d = t.replace(/\D/g, "");
  if (/^09\d{9}$/.test(d)) d = "63" + d.slice(1);
  if (/^\d{15,}$/.test(d) && !t.startsWith("+")) return d; // a Messenger chat id
  return "wa" + d; // a WhatsApp number
}
async function addStaff(owner, staffId) {
  const s = normId(staffId);
  if (!/^(wa)?\d{6,}$/.test(s)) throw new Error("Bad number.");
  if (s === owner) throw new Error("That is the reseller's own number.");
  const o = await getOwnMember(owner);
  if (!o) throw new Error("Approve this chat as a reseller first.");
  if (await getOwnMember(s)) throw new Error(`${s.replace(/^wa/, "+")} is itself a reseller. Remove it as a reseller first.`);
  const prev = await ownerOf(s);
  if (prev !== s && prev !== owner) throw new Error(`${s.replace(/^wa/, "+")} is already staff of another reseller.`);
  if (redis) { await redis(["SET", `reseller:staff:${s}`, owner]); await redis(["SADD", `reseller:staffof:${owner}`, s]); }
  else staffMemory.set(s, owner);
  return s;
}
async function removeStaff(owner, staffId) {
  const s = normId(staffId);
  if (redis) { await redis(["DEL", `reseller:staff:${s}`]); await redis(["SREM", `reseller:staffof:${owner}`, s]); }
  else if (staffMemory.get(s) === owner) staffMemory.delete(s);
  return s;
}
// One-time seed from RESELLER_STAFF (each owner/staff pair is added only once, so removing in the console sticks).
async function seedStaff(spec) {
  for (const part of String(spec || "").split(";")) {
    const [owner, list] = part.split("=");
    if (!owner || !list) continue;
    for (const st of list.split("|")) {
      const s = normId(st), o = normId(owner);
      try {
        if (redis && (await redis(["SET", `reseller:staffseed:${o}:${s}`, "1", "NX"])) !== "OK") continue;
        await addStaff(o, s);
        console.log(`[reseller] staff ${s} -> ${o}`);
      } catch (e) {
        console.error(`[reseller] staff seed ${s} failed:`, e.message);
        if (redis) await redis(["DEL", `reseller:staffseed:${o}:${s}`]).catch(() => {});
      }
    }
  }
}

Object.assign(module.exports, { ownerOf, listStaff, addStaff, removeStaff, seedStaff, normId, saveApplicant, getApplicant, getBalance, getLedger, walletTransaction, walletOrder, logOrder, summarize });
