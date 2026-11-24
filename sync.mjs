// Black Daisy Closet → Yoco store sync.
//
// Checks the website catalogue every few seconds and copies new or changed
// products into the Yoco store (photo, name, description, price, barcode,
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

/** What gets copied to Yoco — a change in any of these triggers an update. */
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
    image: (product.images ?? []).find((src) => typeof src === "string" && src.startsWith("http")) ?? "",
  };
}
const hashOf = (fields) => JSON.stringify(fields);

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

// ── One sync pass ─────────────────────────────────────────────────────────────
async function syncOnce(state) {
  const products = await fetchWebsiteProducts();
  const firstRun = !state.startedAt;
  if (firstRun) state.startedAt = new Date().toISOString();

  const jobs = [];
  const seen = new Set();
  for (const product of products) {
    seen.add(product.id);
    const fields = yocoFields(product);
    const known = state.products[product.id];
    if (!fields.name || fields.price <= 0) continue;
    if (onlyProduct) {
      // --product takes the website #code (e.g. A1B2C3) or the exact name.
      const code = String(product.id).replace(/[^a-z0-9]/gi, "").slice(-6).toLowerCase();
      const matches = onlyProduct.replace(/^#/, "") === code || fields.name.toLowerCase() === onlyProduct;
      if (matches && !known?.yocoUrl) jobs.push({ type: "create", product, fields });
      else if (matches) jobs.push({ type: "update", product, fields });
      else if (!known && firstRun) {
        // Note the others as existing, so a later normal run doesn't copy them all.
        state.products[product.id] = { hash: hashOf(fields), fields, yocoUrl: null, name: fields.name, baseline: true };
      }
      continue;
    }
    if (!known) {
      // Products that already existed on the first run are only copied with --all.
      if (firstRun && !args.has("--all")) {
        state.products[product.id] = { hash: hashOf(fields), yocoUrl: null, name: fields.name, baseline: true };
        continue;
      }
      jobs.push({ type: "create", product, fields });
    } else if (known.baseline && args.has("--all")) {
      jobs.push({ type: "create", product, fields });
    } else if (known.hash !== hashOf(fields) || known.error) {
      jobs.push({ type: known.yocoUrl ? "update" : "create", product, fields });
    }
  }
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
  if (args.has("--dry-run")) {
    // Show what would happen; open nothing, change nothing, save nothing.
    log(`DRY RUN — ${products.length} website products read, ${jobs.length} job(s) would run:`);
    for (const job of jobs.slice(0, 20)) {
      const f = job.fields;
      log(
        job.type === "delete"
          ? `  would remove "${job.known.name}"`
          : `  would ${job.type} "${f.name}" (#${String(job.product.id).replace(/[^a-z0-9]/gi, "").slice(-6).toUpperCase()}) — R${f.price.toFixed(2)}, stock ${f.stock}, barcode ${f.barcode || "–"}, category ${[f.subcategory, f.category].filter(Boolean).join(" / ")}, photo ${f.image ? "yes" : "no"}, description ${f.description.length} chars${f.description.length > 260 ? " (cut to 260)" : ""}`,
      );
    }
    if (jobs.length > 20) log(`  …and ${jobs.length - 20} more`);
    return;
  }
  if (jobs.length === 0) return saveState(state);

  const page = await getPage();
  await ensureLoggedIn(page, { email: env.email, password: env.password, twoFactorCode, log });
  await saveSession();

  for (const job of jobs) {
    if (job.type === "delete") {
      try {
        await withRetries(`Remove "${job.known.name}"`, () => deleteYocoProduct(page, job.known.yocoUrl, { log }));
        delete state.products[job.id];
        log(`✓ Removed from Yoco: ${job.known.name}`);
      } catch {
        state.products[job.id].error = "delete failed";
      }
      saveState(state);
      continue;
    }
    const { product, fields } = job;
    try {
      const yocoUrl = await withRetries(`${job.type === "create" ? "Add" : "Update"} "${fields.name}"`, async () => {
        await ensureLoggedIn(page, { email: env.email, password: env.password, twoFactorCode, log });
        const before = state.products[product.id]?.fields ?? {};
        if (job.type === "create") return createYocoProduct(page, fields, { log });
        try {
          return await updateYocoProduct(
            page,
            state.products[product.id].yocoUrl,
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
      state.products[product.id] = {
        hash: hashOf(fields),
        fields,
        yocoUrl: yocoUrl ?? state.products[product.id]?.yocoUrl ?? null,
        name: fields.name,
        syncedAt: new Date().toISOString(),
      };
      log(`✓ ${job.type === "create" ? "Added to" : "Updated in"} Yoco: ${fields.name} (R${fields.price})`);
      status.lastAdded = `${fields.name} (R${fields.price}) at ${new Date().toISOString()}`;
    } catch (error) {
      state.products[product.id] = {
        ...(state.products[product.id] ?? { hash: null, yocoUrl: null }),
        name: fields.name,
        error: error instanceof Error ? error.message : String(error),
      };
    }
    saveState(state); // save after every product, so a crash never causes doubles
  }
  await saveSession();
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
log(`Yoco sync started — checking the website every ${env.pollMs / 1000} s.`);
process.on("SIGINT", async () => {
  log("Yoco sync stopped.");
  await browser?.close().catch(() => undefined);
  process.exit(0);
});

do {
  try {
    await syncOnce(state);
    status.lastError = null;
  } catch (error) {
    status.lastError = error instanceof Error ? error.message : String(error);
    log(`Sync pass failed: ${status.lastError}`);
  }
  status.lastCheck = new Date().toISOString();
  status.productsInYoco = Object.values(state.products).filter((p) => p.yocoUrl).length;
  await pushStateIfChanged(state);
  if (args.has("--once") || args.has("--all") || args.has("--dry-run") || onlyProduct) break;
  await sleep(env.pollMs);
} while (true);

await browser?.close().catch(() => undefined);
