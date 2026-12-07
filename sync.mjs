// Black Daisy Closet → Yoco store sync.
//
// Checks the website catalogue every few seconds and copies new or changed
// products into the Yoco store — one Yoco product per colour + size, each with
// its own barcode and colour photo (plus name, description, price, category,
// stock). Runs on this computer in a normal Chrome window, logs in to Yoco by
// itself (password + 2FA code from your setup key) and remembers which
// products it already copied, so nothing is added twice.
//
//   node sync.mjs            keep watching (start-yoco-sync.bat)
//   node sync.mjs --once     copy what changed, then stop
//   node sync.mjs --all      also copy products that existed before the first run
//   node sync.mjs --code     show the current 2FA code (to check your setup key)
//   node sync.mjs --product "Name"   copy just this one product (for testing)

import "dotenv/config";
import { execSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { authenticator } from "otplib";
import { chromium } from "playwright";
import http from "node:http";
import { cloudStateEnabled, loadCloudState, saveCloudState } from "./cloud-state.mjs";
import { ensureLoggedIn } from "./yoco-portal.mjs";
import { createYocoProduct, deleteYocoProduct, updateYocoProduct } from "./yoco-products.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const dataDir = path.join(here, "data");
const statePath = path.join(dataDir, "state.json");
const logPath = path.join(dataDir, "sync.log");
const args = new Set(process.argv.slice(2));
fs.mkdirSync(path.join(dataDir, "errors"), { recursive: true });

const env = {
  email: process.env.YOCO_EMAIL?.trim() ?? "",
  password: process.env.YOCO_PASSWORD ?? "",
  totpSecret: (process.env.YOCO_2FA_SECRET ?? "").replace(/\s+/g, "").toUpperCase(),
  supabaseUrl: (process.env.SUPABASE_URL ?? "").replace(/\/+$/, ""),
  anonKey: process.env.SUPABASE_ANON_KEY ?? "",
  pollMs: Math.max(5, Number(process.env.POLL_SECONDS) || 15) * 1000,
  // Always hidden (no window opens anywhere) unless SHOW_BROWSER=true.
  headless: !/^true$/i.test(process.env.SHOW_BROWSER ?? ""),
  deleteInYoco: /^true$/i.test(process.env.DELETE_IN_YOCO ?? ""),
  botKey: (process.env.YOCO_BOT_KEY ?? "").trim(),
  // Stop starting new products after this long; the rest go in the next run.
  maxRunMs: Math.max(5, Number(process.env.MAX_RUN_MINUTES) || 50) * 60 * 1000,
  // GitHub: after the last change, keep watching this long, then stop (0 = never stop).
  watchMs: Math.max(0, Number(process.env.WATCH_MINUTES) || 0) * 60 * 1000,
  // How often to look at Yoco's stock for in-store sales while running.
  stockCheckMs: Math.max(10, Number(process.env.STOCK_CHECK_SECONDS) || 30) * 1000,
  // A bigger drop than this at once is treated as a stock correction, not a sale.
  maxSaleDrop: Math.max(1, Number(process.env.MAX_SALE_DROP) || 10),
  // GitHub: during shop hours (South African time, e.g. "7-18") keep running
  // instead of stopping after WATCH_MINUTES, so till sales are seen within seconds.
  shopHours: (process.env.SHOP_HOURS ?? "").match(/^(\d{1,2})-(\d{1,2})$/)?.slice(1).map(Number) ?? null,
  // GitHub: save the sync memory to the repo this often during a long run.
  gitSaveMs: Math.max(0, Number(process.env.GIT_SAVE_MINUTES) || 0) * 60 * 1000,
};
/** True between SHOP_HOURS (South African time, UTC+2). */
const inShopHours = () => {
  if (!env.shopHours) return false;
  const hour = (new Date().getUTCHours() + 2) % 24;
  return hour >= env.shopHours[0] && hour < env.shopHours[1];
};
const argv = process.argv.slice(2);
const onlyProduct = argv.includes("--product") ? (argv[argv.indexOf("--product") + 1] ?? "").trim().toLowerCase() : "";

export function log(message) {
  const line = `[${new Date().toLocaleString("en-ZA")}] ${message}`;
  console.log(line);
  fs.appendFileSync(logPath, line + "\n");
}

export const twoFactorCode = () => (env.totpSecret ? authenticator.generate(env.totpSecret) : "");

if (args.has("--code")) {
  if (!env.totpSecret) console.log("YOCO_2FA_SECRET is empty in .env");
  else console.log(`Current 2FA code: ${twoFactorCode()} — it should match your authenticator app.`);
  process.exit(0);
}

for (const [name, value] of [
  ["SUPABASE_URL", env.supabaseUrl],
  ["SUPABASE_ANON_KEY", env.anonKey],
]) {
  if (!value) {
    console.error(`${name} is missing. Copy .env.example to .env (the website details are already in it).`);
    process.exit(1);
  }
}
if (!env.email || !env.password) {
  console.log("No Yoco email/password in .env — if Yoco ever logs the bot out, it will wait for you to sign in in its window.");
}

// ── Remembered sync state ─────────────────────────────────────────────────────
// { products: { [websiteId]: { hash, yocoUrl, name, syncedAt, error } } }
const loadState = () => {
  // data/state.json, else the starting list shipped with the Space (seed-state.json).
  for (const file of [statePath, path.join(here, "seed-state.json")]) {
    try {
      return JSON.parse(fs.readFileSync(file, "utf8"));
    } catch {
      // try the next one
    }
  }
  return { products: {}, startedAt: null };
};
let stateDirty = false;
const saveState = (state) => {
  fs.writeFileSync(statePath, JSON.stringify(state, null, 2));
  stateDirty = true;
};
/** Cloud (Hugging Face Space): push the memory to the private dataset after a pass. */
async function pushStateIfChanged(state) {
  if (!stateDirty || !cloudStateEnabled()) return;
  try {
    await saveCloudState(state);
    stateDirty = false;
  } catch (error) {
    log(`(couldn't save the sync memory online yet: ${error instanceof Error ? error.message : error} — will retry)`);
  }
}

// ── Status page (keeps a free Hugging Face Space awake; shows no secrets) ─────
const status = { startedAt: new Date().toISOString(), lastCheck: null, lastAdded: null, lastError: null, productsInYoco: 0 };
if (process.env.PORT) {
  http
    .createServer((_request, response) => {
      response.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      response.end(JSON.stringify({ service: "Black Daisy Closet - Yoco sync", ...status }));
    })
    .listen(Number(process.env.PORT), "0.0.0.0");
}

// ── Website catalogue ─────────────────────────────────────────────────────────
async function fetchWebsiteProducts() {
  // The website hands out at most 1000 rows at a time, so read in pages.
  const rows = [];
  for (let from = 0; ; from += 1000) {
    const response = await fetch(`${env.supabaseUrl}/rest/v1/products?select=id,data&order=id`, {
      headers: { apikey: env.anonKey, Authorization: `Bearer ${env.anonKey}`, Range: `${from}-${from + 999}` },
    });
    if (!response.ok) throw new Error(`Website catalogue returned ${response.status}`);
    const page = await response.json();
    rows.push(...page);
    if (page.length < 1000) break;
  }
  return rows.map((row) => ({ id: row.id, ...row.data }));
}

/**
 * Barcodes per colour + size (made in the admin's "Generate barcode"). They are
 * admin-only on the website, so the bot reads them through its private feed
 * with its own key (YOCO_BOT_KEY). Returns { [productId]: label[] }, oldest first.
 */
let warnedNoBotKey = false;
async function fetchBarcodeLabels() {
  if (!env.botKey) {
    if (!warnedNoBotKey) log("YOCO_BOT_KEY is missing — colour/size barcodes can't be read, so variants are copied without them.");
    warnedNoBotKey = true;
    return {};
  }
  const response = await fetch(`${env.supabaseUrl}/functions/v1/yoco-bot-data`, {
    method: "POST",
    headers: { "x-bot-key": env.botKey, apikey: env.anonKey, Authorization: `Bearer ${env.anonKey}` },
  });
  if (!response.ok) throw new Error(`Barcode feed returned ${response.status} (check YOCO_BOT_KEY)`);
  const { labels = [] } = await response.json();
  const byProduct = {};
  for (const label of labels) (byProduct[label.product_id] ??= []).push(label);
  return byProduct;
}

const norm = (value) => String(value ?? "").trim().toLowerCase();
const httpUrl = (src) => (typeof src === "string" && src.startsWith("http") ? src : "");
/** Looks up a value in a { name: value } map, ignoring letter case. */
const pick = (map, name) => {
  if (!map) return undefined;
  const key = Object.keys(map).find((k) => norm(k) === norm(name));
  return key === undefined ? undefined : map[key];
};

/** Fields shared by every Yoco product made from one website product. */
export function yocoFields(product) {
  const stock =
    typeof product.stock === "number"
      ? product.stock
      : Object.values(product.colorStock ?? {}).reduce((sum, qty) => sum + qty, 0);
  return {
    name: String(product.name ?? "").trim(),
    description: String(product.description ?? "").trim(),
    price: Number(product.price) || 0,
    barcode: String(product.barcode ?? "").trim(),
    category: String(product.category ?? "").trim(),
    subcategory: String(product.subcategory ?? "").trim(),
    stock,
    image: (product.images ?? []).map(httpUrl).find(Boolean) ?? "",
  };
}
const hashOf = (fields) => JSON.stringify(fields);

/** Key of one colour + size in the sync memory: "<productId>::<colour>::<size>". */
const variantKey = (productId, color, size) => `${productId}::${color}::${size}`;
const parseVariantKey = (key) => {
  const parts = key.split("::");
  const size = parts.pop();
  const color = parts.pop();
  return { color, size };
};

/**
 * The colour + size combinations of a product: those in stock, those with a
 * barcode, and those already copied before (so a sold-out size still gets its
 * stock set to 0 in Yoco). Only colours/sizes the product still has count.
 */
export function variantsOf(product, labels = [], knownKeys = []) {
  const colors = product.colors ?? [];
  const sizes = product.sizes ?? [];
  const colorOf = (c) => colors.find((x) => norm(x) === norm(c));
  const sizeOf = (s) => (!norm(s) ? "" : sizes.length ? sizes.find((x) => norm(x) === norm(s)) : String(s).trim());
  const combos = new Map();
  const add = (color, size) => {
    if (color === undefined || size === undefined) return;
    const key = `${norm(color)}::${norm(size)}`;
    if (!combos.has(key)) combos.set(key, { color, size });
  };
  for (const [c, bySize] of Object.entries(product.variantStock ?? {})) {
    for (const [s, qty] of Object.entries(bySize ?? {})) if (Number(qty) > 0) add(colorOf(c), sizeOf(s));
  }
  if (!product.variantStock) {
    for (const [c, qty] of Object.entries(product.colorStock ?? {})) if (Number(qty) > 0) add(colorOf(c), "");
  }
  for (const label of labels) add(colorOf(label.color), sizeOf(label.size));
  for (const key of knownKeys) {
    const { color, size } = parseVariantKey(key);
    add(colorOf(color), sizeOf(size));
  }
  return [...combos.values()];
}

/** Newest barcode made for this colour + size (any size when the item has none). */
function barcodeFor(labels, color, size) {
  const matches = labels.filter((l) => norm(l.color) === norm(color) && (!size || norm(l.size) === norm(size)));
  return String(matches.at(-1)?.code ?? "").trim();
}

/**
 * What gets copied to Yoco. A product with several colours/sizes becomes one
 * Yoco product per colour + size ("Dress - Blue - M"), each with its own
 * barcode, that colour's photo, the price and its own stock count, so every
 * barcode scans at the till. A product with one (or no) variant stays one.
 */
export function yocoItems(product, labels, state) {
  const base = yocoFields(product);
  const prefix = `${product.id}::`;
  const knownKeys = Object.keys(state.products).filter((k) => k.startsWith(prefix));
  const variants = variantsOf(product, labels, knownKeys);
  if (variants.length <= 1) {
    const only = variants[0];
    const barcode = base.barcode || (only ? barcodeFor(labels, only.color, only.size) : "");
    return [{ key: product.id, product, color: only?.color ?? "", size: only?.size ?? "", fields: { ...base, barcode } }];
  }
  return variants.map(({ color, size }) => {
    const sizeStock = pick(product.variantStock, color);
    const stock = sizeStock ? Number(pick(sizeStock, size)) || 0 : size ? 0 : Number(pick(product.colorStock, color)) || 0;
    return {
      key: variantKey(product.id, color, size),
      product,
      color,
      size,
      fields: {
        ...base,
        name: [base.name, color, size].filter(Boolean).join(" - "),
        barcode: barcodeFor(labels, color, size),
        stock,
        image: httpUrl(pick(product.colorPatterns, color)) || base.image,
      },
    };
  });
}

// ── Browser with a saved, portable Yoco login (data/yoco-session.json) ────────
// The session file works on any computer or server, so you can sign in once
// (e.g. with first-login.bat) and copy it to the server.
const sessionPath = path.join(dataDir, "yoco-session.json");
let browser = null;
let context = null;
let page = null;
async function getPage() {
  if (!page) {
    browser = await chromium.launch({
      // Windows: your installed Chrome. Linux server: Playwright's own Chromium.
      channel: process.env.BROWSER_CHANNEL || (process.platform === "win32" ? "chrome" : undefined),
      headless: env.headless,
    });
    context = await browser.newContext({
      storageState: fs.existsSync(sessionPath) ? sessionPath : undefined,
      viewport: { width: 1280, height: 860 },
      locale: "en-ZA",
    });
    page = await context.newPage();
    // Remember the Yoco app's own sign-in header (in memory only, never saved or
    // logged), so the bot can read the stock list the same way the app does.
    page.on("request", (request) => {
      if (!request.url().startsWith(YOCO_HUB)) return;
      const headers = request.headers();
      if (headers.authorization && headers["x-business-uuid"]) {
        hubAuth = { authorization: headers.authorization, "x-business-uuid": headers["x-business-uuid"] };
      }
    });
  }
  return page;
}
const YOCO_HUB = "https://yoco-hub-backend.yoco.com/";
let hubAuth = null;
async function saveSession() {
  if (context) await context.storageState({ path: sessionPath }).catch(() => undefined);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function withRetries(label, task) {
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      return await task();
    } catch (error) {
      const page = await getPage().catch(() => null);
      const shot = path.join(dataDir, "errors", `${Date.now()}.png`);
      await page?.screenshot({ path: shot, fullPage: true }).catch(() => undefined);
      log(`✗ ${label} (attempt ${attempt}/3): ${error instanceof Error ? error.message : error} — screenshot ${shot}`);
      if (attempt === 3) throw error;
      await sleep(5000 * 2 ** (attempt - 1)); // 5 s, 10 s
    }
  }
}

// ── Website change check (tiny, every few seconds) ────────────────────────────
// A fingerprint of all products + barcodes (one short text). The full catalogue
// is only downloaded again when it changes.
async function fetchFingerprint() {
  const response = await fetch(`${env.supabaseUrl}/rest/v1/rpc/catalog_fingerprint`, {
    method: "POST",
    headers: { apikey: env.anonKey, Authorization: `Bearer ${env.anonKey}`, "Content-Type": "application/json" },
    body: "{}",
  });
  if (!response.ok) return null;
  return String(await response.json());
}
let catalogCache = null;
async function fetchCatalog() {
  const fingerprint = await fetchFingerprint().catch(() => null);
  if (fingerprint && catalogCache?.fingerprint === fingerprint) return catalogCache;
  const [products, labelsByProduct] = await Promise.all([fetchWebsiteProducts(), fetchBarcodeLabels()]);
  catalogCache = { fingerprint, products, labelsByProduct };
  return catalogCache;
}

// ── In-store sales (Yoco till → website stock) ───────────────────────────────
// Yoco lowers a product's stock count when it is sold at the till. The bot
// remembers the last count it saw (yocoStock); when it goes down, the
// difference is taken off the website stock for that colour + size. Online
// orders don't touch Yoco's counts, so only in-store sales are picked up.

/** Every product's stock count in Yoco: Map(yocoProductUuid → count). */
async function fetchYocoStock(page) {
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    if (!hubAuth) {
      await ensureLoggedIn(page, { email: env.email, password: env.password, twoFactorCode, log });
      if (!hubAuth) await page.goto("https://app.yoco.com/hub", { waitUntil: "domcontentloaded" });
      for (let i = 0; i < 40 && !hubAuth; i += 1) await sleep(500);
      if (!hubAuth) throw new Error("couldn't read Yoco's stock list (no sign-in from the Yoco app)");
    }
    const result = await page.evaluate(
      async ({ hub, auth }) => {
        const input = { 0: { search: "", direction: "forward", pageSize: 20000 } };
        const response = await fetch(`${hub}stock.list?batch=1&input=${encodeURIComponent(JSON.stringify(input))}`, { headers: auth });
        if (!response.ok) return { status: response.status };
        const body = await response.json();
        const rows = body?.[0]?.result?.data ?? [];
        return {
          status: response.status,
          rows: rows
            // Only stock kept per product (the way the bot sets it up).
            .filter((r) => !r.trackStockAtVariantLevel && r.product?.trackStockForProduct !== false)
            .map((r) => [r.productUUID, Number(r.stockAtLocations?.default?.stockCount)]),
          skus: rows.filter((r) => r.sku?.sku && r.productUUID).map((r) => [String(r.sku.sku), r.productUUID]),
        };
      },
      { hub: YOCO_HUB, auth: hubAuth },
    );
    if (result.status === 401 || result.status === 403) {
      hubAuth = null; // sign-in expired: load the app again and retry once
      continue;
    }
    if (!result.rows) throw new Error(`Yoco's stock list returned ${result.status}`);
    // Product code (SKU) → Yoco product, only for codes used by exactly one product.
    const owners = new Map();
    for (const [sku, uuid] of result.skus) {
      const key = sku.trim().toLowerCase();
      owners.set(key, owners.has(key) && owners.get(key) !== uuid ? null : uuid);
    }
    yocoSkus = { at: Date.now(), owners };
    return new Map(result.rows.filter(([uuid, count]) => uuid && Number.isFinite(count)));
  }
  throw new Error("Yoco's stock list kept refusing the sign-in");
}

/** The Yoco product whose product code (SKU) is exactly this barcode, if one. */
let yocoSkus = { at: 0, owners: new Map() };
async function findYocoProductBySku(code) {
  try {
    if (Date.now() - yocoSkus.at > 60_000) await fetchYocoStock(await getPage());
  } catch {
    return null;
  }
  const uuid = yocoSkus.owners.get(String(code).trim().toLowerCase()) ?? null;
  // Already the Yoco product of another website item: don't share it.
  if (uuid && Object.values(state.products).some((known) => yocoUuidOf(known.yocoUrl) === uuid)) return null;
  return uuid;
}

const yocoUuidOf = (url) => {
  try {
    return new URL(url).searchParams.get("uuid");
  } catch {
    return null;
  }
};
const saleId = (text) => createHash("sha256").update(text).digest("hex").slice(0, 40);

/** Sends in-store sales to the website (bot-key protected). Returns the handled ids. */
async function sendInStoreSales(sales) {
  const response = await fetch(`${env.supabaseUrl}/functions/v1/yoco-bot-data`, {
    method: "POST",
    headers: {
      "x-bot-key": env.botKey,
      apikey: env.anonKey,
      Authorization: `Bearer ${env.anonKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ action: "instore_sales", sales }),
  });
  if (!response.ok) throw new Error(`website returned ${response.status} for the in-store sales`);
  const { handled = [] } = await response.json();
  return new Set(handled);
}

/**
 * Checks Yoco's stock counts and takes in-store sales off the website stock.
 * Returns how many items were taken off.
 */
async function checkInStoreSales(state, page) {
  if (!env.botKey) return 0;
  const counts = await fetchYocoStock(page);
  const { products, labelsByProduct } = await fetchCatalog();
  const items = new Map();
  for (const product of products) {
    for (const item of yocoItems(product, labelsByProduct[product.id] ?? [], state)) items.set(item.key, item);
  }
  const sales = [];
  for (const [key, known] of Object.entries(state.products)) {
    const now = counts.get(yocoUuidOf(known.yocoUrl));
    if (!known.yocoUrl || now === undefined) continue;
    if (typeof known.yocoStock !== "number" || now > known.yocoStock) {
      // First look (or stock was added in Yoco): just remember the count.
      if (!args.has("--dry-run")) known.yocoStock = now;
      continue;
    }
    if (now === known.yocoStock) continue;
    const drop = known.yocoStock - now;
    const item = items.get(key);
    if (!item) continue; // no longer on the website
    if (drop > env.maxSaleDrop) {
      log(`Yoco stock of "${known.name}" went from ${known.yocoStock} to ${now} — too big a drop for a sale, so the website was not changed (fix it by hand if it was a sale).`);
      if (!args.has("--dry-run")) known.yocoStock = now;
      continue;
    }
    sales.push({
      id: saleId(`${key}|${known.saleCount ?? 0}|${known.yocoStock}|${now}|${known.syncedAt ?? ""}`),
      productId: String(item.product.id),
      color: item.color ?? "",
      size: item.size ?? "",
      quantity: drop,
      yocoBefore: known.yocoStock,
      yocoAfter: now,
      name: known.name,
      key,
    });
  }
  if (!checkInStoreSales.reported || args.has("--dry-run")) {
    checkInStoreSales.reported = true;
    const watched = Object.values(state.products).filter((k) => k.yocoUrl && counts.has(yocoUuidOf(k.yocoUrl))).length;
    log(`Watching Yoco stock of ${watched} product(s) for in-store sales (${counts.size} stock counts read).`);
  }
  if (!sales.length) return 0;
  if (args.has("--dry-run")) {
    for (const sale of sales) log(`DRY RUN — sold in store: ${sale.quantity} × ${sale.name} (Yoco ${sale.yocoBefore} → ${sale.yocoAfter}); would take it off the website.`);
    return 0;
  }
  const handled = await sendInStoreSales(sales.map(({ key, ...sale }) => sale));
  let taken = 0;
  for (const sale of sales) {
    if (!handled.has(sale.id)) continue;
    const known = state.products[sale.key];
    known.yocoStock = sale.yocoAfter;
    known.saleCount = (known.saleCount ?? 0) + 1;
    // The website now has this many fewer too; note it, so the same count isn't
    // copied back to Yoco for nothing.
    if (known.fields && known.hash === hashOf(known.fields)) {
      known.fields = { ...known.fields, stock: Math.max(0, Math.floor(known.fields.stock) - sale.quantity) };
      known.hash = hashOf(known.fields);
    }
    taken += sale.quantity;
    log(`✓ Sold in store: ${sale.quantity} × ${sale.name} — taken off the website stock (Yoco ${sale.yocoBefore} → ${sale.yocoAfter}).`);
  }
  catalogCache = null; // the website stock just changed
  saveState(state);
  return taken;
}

/** Runs the in-store sales check if the last one is older than maxAgeMs; never throws. */
let lastStockCheck = 0;
async function stockCheck(state, page, maxAgeMs) {
  if (!env.botKey || Date.now() - lastStockCheck < maxAgeMs) return 0;
  lastStockCheck = Date.now();
  try {
    page ??= await getPage();
    return await checkInStoreSales(state, page);
  } catch (error) {
    log(`(couldn't check Yoco for in-store sales: ${error instanceof Error ? error.message : error} — will try again)`);
    return 0;
  }
}

// ── Planning: what needs doing right now ──────────────────────────────────────
async function planJobs(state) {
  const { products, labelsByProduct } = await fetchCatalog();
  const firstRun = !state.startedAt;
  if (firstRun) state.startedAt = new Date().toISOString();

  const jobs = [];
  const seen = new Set();
  for (const product of products) {
    const items = yocoItems(product, labelsByProduct[product.id] ?? [], state);
    const whole = state.products[product.id];
    if (items.length > 1 && whole) {
      // This product now has several colours/sizes: its Yoco product becomes
      // the first colour + size (renamed on the next update), so nothing is doubled.
      if (whole.yocoUrl && !state.products[items[0].key]) state.products[items[0].key] = { ...whole, hash: null };
      if (whole.baseline) {
        for (const item of items) {
          state.products[item.key] ??= { hash: hashOf(item.fields), yocoUrl: null, name: item.fields.name, baseline: true };
        }
      }
      delete state.products[product.id];
    }
    for (const { key, fields } of items) {
      seen.add(key);
      const known = state.products[key];
      // Once, when colour/size barcodes were added: products never copied keep
      // waiting quietly instead of all being added because a barcode appeared.
      if (state.format !== 2 && known?.baseline && !known.yocoUrl) known.hash = hashOf(fields);
      if (!fields.name || fields.price <= 0) continue;
      const job = { key, product, fields };
      if (onlyProduct) {
        // --product takes the website #code (e.g. A1B2C3) or the exact name.
        const code = String(product.id).replace(/[^a-z0-9]/gi, "").slice(-6).toLowerCase();
        const matches = onlyProduct.replace(/^#/, "") === code || norm(product.name) === onlyProduct || norm(fields.name) === onlyProduct;
        if (matches) jobs.push({ ...job, type: known?.yocoUrl ? "update" : "create" });
        else if (!known && firstRun) {
          // Note the others as existing, so a later normal run doesn't copy them all.
          state.products[key] = { hash: hashOf(fields), fields, yocoUrl: null, name: fields.name, baseline: true };
        }
        continue;
      }
      if (!known) {
        // Products that already existed on the first run are only copied with --all.
        if (firstRun && !args.has("--all")) {
          state.products[key] = { hash: hashOf(fields), yocoUrl: null, name: fields.name, baseline: true };
          continue;
        }
        jobs.push({ ...job, type: "create" });
      } else if (known.baseline && args.has("--all")) {
        jobs.push({ ...job, type: "create" });
      } else if (known.hash !== hashOf(fields) || known.error) {
        jobs.push({ ...job, type: known.yocoUrl ? "update" : "create" });
      }
    }
  }
  if (!onlyProduct) state.format = 2;
  for (const [id, known] of Object.entries(state.products)) {
    if (seen.has(id) || onlyProduct) continue;
    if (known.yocoUrl && env.deleteInYoco) jobs.push({ type: "delete", id, known });
    else {
      if (known.yocoUrl) log(`Deleted on the website: ${known.name} — left in Yoco (set DELETE_IN_YOCO=true to remove it there too).`);
      delete state.products[id];
    }
  }
  if (onlyProduct && jobs.length === 0) log(`No website product called "${onlyProduct}" (with a price) was found.`);

  if (firstRun && !args.has("--all")) {
    log(`First run: ${Object.keys(state.products).length} existing products noted. Only new or changed products will be copied (run "node sync.mjs --all" to copy the existing ones too).`);
  }
  return { jobs, products };
}

/** New products first, then new colours/sizes, then updates (stock, price…), then removals. */
function priority(job, state) {
  if (job.type === "delete") return 3;
  if (job.type === "update") return 2;
  const id = String(job.product.id);
  const copiedBefore = Object.entries(state.products).some(
    ([key, known]) => (key === id || key.startsWith(`${id}::`)) && known.yocoUrl,
  );
  return copiedBefore ? 1 : 0;
}

async function runJob(page, job, state) {
  if (job.type === "delete") {
    try {
      await withRetries(`Remove "${job.known.name}"`, () => deleteYocoProduct(page, job.known.yocoUrl, { log }));
      delete state.products[job.id];
      log(`✓ Removed from Yoco: ${job.known.name}`);
      return true;
    } catch {
      state.products[job.id].error = "delete failed";
      return false;
    }
  }
  const { key, fields } = job;
  try {
    const yocoUrl = await withRetries(`${job.type === "create" ? "Add" : "Update"} "${fields.name}"`, async () => {
      await ensureLoggedIn(page, { email: env.email, password: env.password, twoFactorCode, log });
      const before = state.products[key]?.fields ?? {};
      if (job.type === "create") return createYocoProduct(page, fields, { log, findBySku: findYocoProductBySku });
      try {
        return await updateYocoProduct(
          page,
          state.products[key].yocoUrl,
          { ...fields, imageChanged: before.image !== fields.image, stockChanged: before.stock !== fields.stock },
          { log },
        );
      } catch (error) {
        // Deleted inside Yoco? Add it again instead of failing every time.
        if (error instanceof Error && /not found/i.test(error.message)) {
          log(`  "${fields.name}" is no longer in Yoco — adding it again.`);
          return createYocoProduct(page, fields, { log, findBySku: findYocoProductBySku });
        }
        throw error;
      }
    });
    const previous = state.products[key] ?? {};
    const stockSet = job.type === "update" && previous.fields?.stock !== fields.stock;
    state.products[key] = {
      hash: hashOf(fields),
      fields,
      yocoUrl: yocoUrl ?? previous.yocoUrl ?? null,
      name: fields.name,
      syncedAt: new Date().toISOString(),
      // Yoco's count is now what the bot just set (checked after saving); a new
      // or linked product's count is read on the next stock check.
      yocoStock:
        job.type === "create" || (yocoUrl && yocoUrl !== previous.yocoUrl)
          ? undefined
          : stockSet
            ? Math.max(0, Math.floor(fields.stock))
            : previous.yocoStock,
      saleCount: previous.saleCount,
    };
    log(`✓ ${job.type === "create" ? "Added to" : "Updated in"} Yoco: ${fields.name} (R${fields.price})`);
    status.lastAdded = `${fields.name} (R${fields.price}) at ${new Date().toISOString()}`;
    return true;
  } catch (error) {
    state.products[key] = {
      ...(state.products[key] ?? { hash: null, yocoUrl: null }),
      name: fields.name,
      error: error instanceof Error ? error.message : String(error),
    };
    return false;
  }
}

// ── One sync pass: re-checks the website after every product, so a product
// added meanwhile goes next instead of waiting for the whole list. ────────────
const processStarted = Date.now();
async function syncOnce(state) {
  const passStarted = Date.now();
  const attempted = new Set();
  let page = null;
  let done = 0;
  for (;;) {
    const { jobs, products } = await planJobs(state);
    const todo = jobs.filter((job) => !attempted.has(job.key ?? job.id));
    if (args.has("--dry-run")) {
      // Show what would happen; open nothing, change nothing, save nothing.
      todo.sort((a, b) => priority(a, state) - priority(b, state));
      log(`DRY RUN — ${products.length} website products read, ${todo.length} job(s) would run (in this order):`);
      for (const job of todo.slice(0, args.has("--all-lines") ? Infinity : 20)) {
        const f = job.fields;
        log(
          job.type === "delete"
            ? `  would remove "${job.known.name}"`
            : `  would ${job.type} "${f.name}" (#${String(job.product.id).replace(/[^a-z0-9]/gi, "").slice(-6).toUpperCase()}) — R${f.price.toFixed(2)}, stock ${f.stock}, barcode ${f.barcode || "–"}, category ${[f.subcategory, f.category].filter(Boolean).join(" / ")}, photo ${f.image ? "yes" : "no"}, description ${f.description.length} chars${f.description.length > 260 ? " (cut to 260)" : ""}`,
        );
      }
      if (todo.length > 20 && !args.has("--all-lines")) log(`  …and ${todo.length - 20} more`);
      return 0;
    }
    if (todo.length === 0) break;
    // On GitHub the whole run has a time limit; on an always-on server each pass has.
    if (Date.now() - (env.watchMs ? processStarted : passStarted) > env.maxRunMs) {
      log(`Time limit reached — ${todo.length} product(s) left for the next run.`);
      break;
    }
    todo.sort((a, b) => priority(a, state) - priority(b, state));
    if (!page) {
      log(`${todo.length} product(s) to copy — new products first.`);
      page = await getPage();
      await ensureLoggedIn(page, { email: env.email, password: env.password, twoFactorCode, log });
      await saveSession();
    }
    const job = todo[0];
    // About to overwrite a Yoco stock count: first pick up any till sale since
    // the last look, so it isn't lost (then plan again with the new stock).
    if (job.type === "update" && state.products[job.key]?.fields?.stock !== job.fields.stock) {
      if ((await stockCheck(state, page, 5000)) > 0) continue;
    }
    attempted.add(job.key ?? job.id);
    // Only real successes count, so a product that keeps failing doesn't keep the run awake.
    if (await runJob(page, job, state)) done += 1;
    saveState(state); // save after every product, so a crash never causes doubles
    if (env.gitSaveMs && Date.now() - lastGitSave > env.gitSaveMs) saveStateToGit();
    await stockCheck(state, page, env.stockCheckMs); // keep picking up till sales during a long queue
  }
  saveState(state);
  if (page) await saveSession();
  return done;
}

// ── Main loop ─────────────────────────────────────────────────────────────────
let state = loadState();
if (cloudStateEnabled()) {
  try {
    state = (await loadCloudState()) ?? state;
  } catch (error) {
    log(`(couldn't load the sync memory online: ${error instanceof Error ? error.message : error})`);
  }
}
log(
  `Yoco sync started — checking the website every ${env.pollMs / 1000} s` +
    (env.watchMs && !args.has("--once") ? `, until nothing changes for ${env.watchMs / 60000} min.` : "."),
);
process.on("SIGINT", async () => {
  log("Yoco sync stopped.");
  await browser?.close().catch(() => undefined);
  process.exit(0);
});

/**
 * GitHub: commits data/state.json to the repo now and then during a long run,
 * so a crash or time-out never loses which products are in Yoco or the last
 * Yoco stock counts. (The workflow also saves it at the end.)
 */
let lastGitSave = Date.now();
function saveStateToGit() {
  lastGitSave = Date.now();
  try {
    execSync("git add data/state.json", { cwd: here, stdio: "ignore" });
    try {
      execSync("git diff --cached --quiet", { cwd: here, stdio: "ignore" });
      return; // nothing changed
    } catch {
      // changed: commit below
    }
    execSync('git commit -q -m "Update Yoco sync memory"', { cwd: here, stdio: "ignore" });
    execSync("git pull -q --rebase -X theirs && git push -q", { cwd: here, stdio: "ignore", shell: true });
  } catch (error) {
    log(`(couldn't save the sync memory to GitHub yet: ${error instanceof Error ? error.message.split("\n")[0] : error})`);
  }
}

let lastFingerprint = null;
let lastPass = 0;
let quietSince = Date.now();
do {
  // In-store sales first (every STOCK_CHECK_SECONDS), so the website stock is
  // right before anything is copied to Yoco.
  const checkedBefore = lastStockCheck;
  if ((await stockCheck(state, null, env.stockCheckMs)) > 0) quietSince = Date.now();
  if (lastStockCheck !== checkedBefore) {
    await saveSession();
    await pushStateIfChanged(state);
  }
  const fingerprint = await fetchFingerprint().catch(() => null);
  const hasErrors = Object.values(state.products).some((p) => p.error);
  const due =
    !fingerprint ||
    fingerprint !== lastFingerprint ||
    (hasErrors && Date.now() - lastPass > 60_000) || // retry failed ones every minute
    Date.now() - lastPass > 10 * 60_000; // and a full check every 10 min anyway
  if (due) {
    lastPass = Date.now();
    try {
      if ((await syncOnce(state)) > 0) quietSince = Date.now();
      lastFingerprint = fingerprint;
      status.lastError = null;
    } catch (error) {
      status.lastError = error instanceof Error ? error.message : String(error);
      log(`Sync pass failed: ${status.lastError}`);
    }
    status.productsInYoco = Object.values(state.products).filter((p) => p.yocoUrl).length;
    await pushStateIfChanged(state);
  }
  status.lastCheck = new Date().toISOString();
  if (args.has("--once") || args.has("--all") || args.has("--dry-run") || onlyProduct) break;
  if (env.gitSaveMs && Date.now() - lastGitSave > env.gitSaveMs) saveStateToGit();
  if (env.watchMs && Date.now() - quietSince > env.watchMs && !inShopHours()) {
    log(`Nothing new for ${env.watchMs / 60000} min — stopping. The website starts me again when something changes.`);
    break;
  }
  if (env.watchMs && Date.now() - processStarted > env.maxRunMs) {
    log(`Run time limit reached — stopping; the next run carries on.`);
    break;
  }
  await sleep(env.pollMs);
} while (true);

await browser?.close().catch(() => undefined);
