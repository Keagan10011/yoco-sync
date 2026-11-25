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
  const response = await fetch(`${env.supabaseUrl}/rest/v1/products?select=id,data`, {
    headers: { apikey: env.anonKey, Authorization: `Bearer ${env.anonKey}` },
  });
  if (!response.ok) throw new Error(`Website catalogue returned ${response.status}`);
  const rows = await response.json();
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
    return [{ key: product.id, product, fields: { ...base, barcode } }];
  }
  return variants.map(({ color, size }) => {
    const sizeStock = pick(product.variantStock, color);
    const stock = sizeStock ? Number(pick(sizeStock, size)) || 0 : size ? 0 : Number(pick(product.colorStock, color)) || 0;
    return {
      key: variantKey(product.id, color, size),
      product,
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
  }
  return page;
}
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
      if (job.type === "create") return createYocoProduct(page, fields, { log });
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
          return createYocoProduct(page, fields, { log });
        }
        throw error;
      }
    });
    state.products[key] = {
      hash: hashOf(fields),
      fields,
      yocoUrl: yocoUrl ?? state.products[key]?.yocoUrl ?? null,
      name: fields.name,
      syncedAt: new Date().toISOString(),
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
    attempted.add(job.key ?? job.id);
    // Only real successes count, so a product that keeps failing doesn't keep the run awake.
    if (await runJob(page, job, state)) done += 1;
    saveState(state); // save after every product, so a crash never causes doubles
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

let lastFingerprint = null;
let lastPass = 0;
let quietSince = Date.now();
do {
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
  if (env.watchMs && Date.now() - quietSince > env.watchMs) {
    log(`Nothing new for ${env.watchMs / 60000} min — stopping. The website starts me again when something changes.`);
    break;
  }
  if (env.watchMs && Date.now() - processStarted > env.maxRunMs) break;
  await sleep(env.pollMs);
} while (true);

await browser?.close().catch(() => undefined);
