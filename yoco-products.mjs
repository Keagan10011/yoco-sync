// Adding / updating products in the Yoco app — mapped from the real screens:
//   New product:  https://app.yoco.com/products/product/new
//     fields (aria-label): "Product name", "Price", "Description" (max 260),
//     "Barcode"; "Product thumbnail" → Image → "Select from gallery";
//     "Category" → pick → "Confirm"; Track stock: Off | Product | Variant →
//     "Product code (SKU)", "Initial stock count"; then "Save".
//   Edit product: https://app.yoco.com/products/product/edit?uuid=…  ("Save", "Delete product")
//   View product: https://app.yoco.com/products/product/view?uuid=…

import fs from "node:fs";
import { downloadImage } from "./yoco-portal.mjs";

const APP = "https://app.yoco.com";
const NEW_URL = `${APP}/products/product/new`;
const LIST_URL = `${APP}/manage/products/home`;
const pause = (min = 150, max = 350) => new Promise((r) => setTimeout(r, min + Math.random() * (max - min)));
const uuidOf = (url) => new URL(url).searchParams.get("uuid");
const editUrl = (uuid) => `${APP}/products/product/edit?uuid=${uuid}`;

// Yoco keeps loading things in the background, so "wait until quiet"
// (networkidle) can take 30 s per step. Wait for the page itself, then for the
// element we need next.
async function settle(page) {
  await page.waitForLoadState("domcontentloaded").catch(() => undefined);
  await pause(250, 450);
  await hideCookieNotice(page);
}
/**
 * Yoco only opens a product's page once its product list has loaded in the
 * app; opening …/edit?uuid= straight away shows "Page not found". So load the
 * list first (until products show), then open the product — and if Yoco
 * still says "Page not found", load the list again and retry.
 */
let catalogueLoaded = false;
async function loadCatalogue(page) {
  await page.goto(LIST_URL, { waitUntil: "domcontentloaded" });
  await page.locator('input[placeholder="Search products"]').filter({ visible: true }).first().waitFor({ timeout: 20000 });
  await page
    .locator("button")
    .filter({ hasText: /R\d+\.\d{2}/ })
    .first()
    .waitFor({ state: "attached", timeout: 20000 })
    .catch(() => undefined);
  catalogueLoaded = true;
}
async function openProduct(page, uuid, mode /* "edit" | "view" */) {
  if (!catalogueLoaded) await loadCatalogue(page);
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    await page.goto(`${APP}/products/product/${mode}?uuid=${uuid}`, { waitUntil: "domcontentloaded" });
    const ready =
      mode === "edit"
        ? page.locator('[aria-label="Product name"]').filter({ visible: true }).first()
        : page.getByText("Total stock").or(page.getByText("Price", { exact: true })).first();
    const notFound = page.getByText("Page not found", { exact: true }).first();
    await ready.or(notFound).waitFor({ timeout: 20000 }).catch(() => undefined);
    if (await ready.isVisible().catch(() => false)) return true;
    if (attempt === 2) return false;
    await loadCatalogue(page); // list not loaded yet (or product really gone) — reload once and retry
  }
  return false;
}

/**
 * Yoco's "Cookie notice" banner covers the bottom of the page (and the product
 * rows under it), so clicks there fail. Hide it on screen only — the bot does
 * not press "I understand" for you.
 */
async function hideCookieNotice(page) {
  await page
    .evaluate(() => {
      // Yoco renders the notice more than once (one copy may be off screen): hide every copy.
      let hidden = 0;
      for (const label of document.querySelectorAll("div, span, p")) {
        if (label.textContent?.trim() !== "Cookie notice") continue;
        for (let box = label; box && box !== document.body; box = box.parentElement) {
          const position = getComputedStyle(box).position;
          if (position === "fixed" || position === "absolute") {
            box.style.setProperty("display", "none", "important");
            hidden += 1;
            break;
          }
        }
      }
      return hidden > 0;
    })
    .catch(() => false);
}

async function waitForField(page, ariaLabel, timeout = 20000) {
  await page.locator(`[aria-label="${ariaLabel}"]`).filter({ visible: true }).first().waitFor({ state: "visible", timeout });
}

async function fill(page, ariaLabel, value) {
  const input = page.locator(`[aria-label="${ariaLabel}"]`).filter({ visible: true }).first();
  if (!(await input.isVisible().catch(() => false))) return false;
  await input.click();
  await input.fill("");
  await input.fill(String(value));
  await pause(60, 150);
  return true;
}

const buttonStarting = (page, text) =>
  page.locator("button").filter({ hasText: new RegExp(`^\\s*${text}`) }).filter({ visible: true }).first();

/** Product photo: Product thumbnail → Image → Select from gallery → Done. */
async function setPhoto(page, imageUrl, log) {
  if (!imageUrl) return;
  const file = await downloadImage(imageUrl);
  if (!file) return log(`  (photo could not be downloaded — saved without photo)`);
  try {
    await buttonStarting(page, "Product thumbnail").click();
    await settle(page);
    await page.locator('[role="tab"], [role="radio"], button, div').filter({ hasText: /^Image$/ }).filter({ visible: true }).last().click();
    await pause();
    const [chooser] = await Promise.all([
      page.waitForEvent("filechooser", { timeout: 15000 }),
      page.getByText("Select from gallery", { exact: true }).filter({ visible: true }).first().click(),
    ]);
    await chooser.setFiles(file);
    await settle(page);
    // Some versions show a crop step with its own confirm button.
    const confirm = page.getByRole("button", { name: /^(Done|Confirm|Save|Use photo|Apply)$/ }).filter({ visible: true }).last();
    await confirm.click({ timeout: 15000 });
    await settle(page);
  } catch (error) {
    log(`  (photo step failed: ${error instanceof Error ? error.message : error} — continuing without photo)`);
    // Close the picker if it's still open.
    const done = page.getByRole("button", { name: /^Done$/ }).filter({ visible: true }).last();
    if (await done.isVisible().catch(() => false)) await done.click().catch(() => undefined);
  } finally {
    fs.rm(file, () => undefined);
  }
}

/** Picks a Yoco category whose name matches (Yoco only has its own categories). */
// Names seen in Yoco's category picker during this run, so a category Yoco
// doesn't have is skipped straight away next time (instead of opening the picker).
let yocoCategoryNames = null;
export async function setCategory(page, names, log) {
  const wanted = names.map((n) => n.trim().toLowerCase()).filter(Boolean);
  if (!wanted.length) return;
  if (yocoCategoryNames && !wanted.some((w) => yocoCategoryNames.has(w))) return;
  await buttonStarting(page, "Category").click();
  await settle(page);
  // The category rows arrive a moment after the picker opens: wait until the
  // list stops growing (max ~5 s) before reading it.
  const countOptions = () =>
    page.evaluate(
      () =>
        [...document.querySelectorAll("button, [role=checkbox], [role=option], label, li")].filter((el) => el.getClientRects().length)
          .length,
    );
  let previous = -1;
  for (let i = 0, count = await countOptions(); i < 16 && (i < 4 || count !== previous); i += 1) {
    previous = count;
    await pause(300, 350);
    count = await countOptions();
  }
  // Read every option in one go; for the best match (subcategory first), scroll
  // it into view and return where to click — only a row that is really on top
  // (the product list behind the picker shows category names too).
  const { seen, point } = await page.evaluate((wantedNames) => {
    const all = new Set();
    const rows = [];
    for (const el of document.querySelectorAll("button, [role=checkbox], [role=option], label, li")) {
      if (!el.getClientRects().length) continue;
      const lines = (el.innerText || "").split("\n").map((l) => l.trim().toLowerCase()).filter(Boolean);
      lines.forEach((line) => all.add(line));
      rows.push({ el, lines });
    }
    for (const name of wantedNames) {
      for (const { el, lines } of rows) {
        if (!lines.includes(name)) continue;
        el.scrollIntoView({ block: "center" });
        const r = el.getBoundingClientRect();
        const x = r.left + r.width / 2;
        const y = r.top + r.height / 2;
        const top = document.elementFromPoint(x, y);
        if (top && (top === el || el.contains(top))) return { seen: [...all], point: { x, y } };
      }
    }
    return { seen: [...all], point: null };
  }, wanted);
  yocoCategoryNames = new Set(seen);
  if (point) {
    await page.mouse.click(point.x, point.y);
    await pause(400, 800);
    await page.getByRole("button", { name: /^Confirm$/ }).filter({ visible: true }).first().click();
    await settle(page);
    return;
  }
  log(`  (no Yoco category called "${names.filter(Boolean).join('" or "')}" — left without category)`);
  await page.getByRole("button", { name: /^Confirm$/ }).filter({ visible: true }).first().click().catch(async () => {
    await page.goBack().catch(() => undefined);
  });
  await settle(page);
}

/**
 * Looks for a Yoco product with exactly this name AND price (many products
 * share a name, e.g. "Safari" at R240 and R320); returns its uuid or null.
 * The list shows each product as "Name / Category / R250.00".
 */
export async function findYocoProduct(page, name, price) {
  await page.goto(LIST_URL, { waitUntil: "domcontentloaded" });
  catalogueLoaded = true;
  const search = page.locator('input[placeholder="Search products"]').filter({ visible: true }).first();
  await search.waitFor({ state: "visible", timeout: 20000 });
  // Yoco only filters on real typing (pasting the whole name doesn't search).
  await search.click();
  await search.fill("");
  await search.pressSequentially(name.trim(), { delay: 20 });
  await pause(600, 900);
  const priceText = `R${Number(price).toFixed(2)}`;
  // Each product row is a button: "Name / (Category) / R70.00". Wait for the
  // search results to arrive, then pick the row with the exact name and price.
  const findRow = () =>
    page.evaluate(
      ({ wantedName, wantedPrice }) => {
        // Rows start with an icon-font character (e.g. U+F1DD, the checkbox) — strip those.
        const clean = (s) =>
          s
            .replace(/[-]/g, "")
            .replace(/[   ​]/g, " ")
            .replace(/\s+/g, " ")
            .trim()
            .toLowerCase();
        document.querySelectorAll("[data-bdc-match]").forEach((el) => el.removeAttribute("data-bdc-match"));
        // Only rows that are actually on screen (Yoco also keeps hidden copies).
        const row = [...document.querySelectorAll("button")].find((button) => {
          if (!button.getClientRects().length) return false;
          const parts = (button.innerText || "").split(/[\n\t]+/).map(clean).filter(Boolean);
          return parts[0] === wantedName && parts.some((part) => part.replace(/\s/g, "") === wantedPrice);
        });
        row?.setAttribute("data-bdc-match", "1");
        return Boolean(row);
      },
      { wantedName: name.trim().toLowerCase().replace(/\s+/g, " "), wantedPrice: priceText.toLowerCase() },
    );
  // Results arrive a moment after typing: keep looking for up to ~12 seconds.
  let found = false;
  for (let tries = 0; tries < 12 && !found; tries += 1) {
    found = await findRow();
    if (!found) await pause(500, 700);
  }
  if (!found) return null;
  await hideCookieNotice(page);
  // Click exactly the row that matched (marked above), not "the n-th button".
  await page.locator('[data-bdc-match="1"]').first().click();
  await page.waitForURL(/uuid=/, { timeout: 15000 });
  return uuidOf(page.url());
}

async function save(page, refill) {
  const button = page.getByRole("button", { name: /^Save$/ }).filter({ visible: true }).last();
  // Yoco keeps Save greyed out until the form is valid; if it stays greyed out
  // (e.g. a field was cleared while the page loaded), fill the fields again.
  for (let i = 0; i < 3 && !(await button.isEnabled().catch(() => false)); i += 1) {
    await pause(700, 900);
    if (!(await button.isEnabled().catch(() => false)) && refill) await refill();
  }
  await button.click({ timeout: 15000 });
  // Either Yoco leaves the form (saved) or it shows why it won't save.
  const skuTaken = page.getByText(/The SKU '.*' already exists/).first();
  const saved = page.waitForURL((url) => !/\/product\/(new|edit)/.test(url.toString()), { timeout: 30000 }).then(() => "saved");
  saved.catch(() => undefined); // its time-out is handled by the race below
  const refused = skuTaken.waitFor({ state: "visible", timeout: 30000 }).then(
    () => "sku",
    () => new Promise(() => undefined), // never shown: leave it to "saved"
  );
  if ((await Promise.race([saved, refused])) === "sku") {
    const text = (await skuTaken.textContent().catch(() => "")) ?? "";
    throw new SkuTakenError(text.match(/The SKU '(.*)' already exists/)?.[1] ?? "");
  }
  await settle(page);
}

/** Yoco refused to save because another Yoco product already uses this SKU. */
export class SkuTakenError extends Error {
  constructor(sku) {
    super(`The SKU '${sku}' is already used by another Yoco product`);
    this.sku = sku;
  }
}
// Yoco's "Product code (SKU)" holds at most 32 characters.
const SKU_MAX = 32;

/**
 * Reads a product's Yoco page (…/view?uuid=) to double-check what was saved:
 * { exists, name, price, stock }.
 */
async function readYocoProduct(page, uuid) {
  if (!(await openProduct(page, uuid, "view"))) return { exists: false };
  const text = await page.evaluate(() => document.body.innerText);
  const view = text.slice(text.lastIndexOf("Payment Link") - 200);
  const price = view.match(/Price\s*\n+\s*R\s?([\d\s,]+\.\d{2})/);
  const stock = view.match(/Total stock\s*\n+\s*(-?\d+)/);
  return {
    exists: true,
    price: price ? Number(price[1].replace(/[\s,]/g, "")) : null,
    stock: stock ? Number(stock[1]) : null,
  };
}

/** Throws (so the bot retries) when Yoco doesn't show what was just saved. */
async function verifySaved(page, uuid, p, { checkStock }) {
  const saved = await readYocoProduct(page, uuid);
  if (!saved.exists) throw new Error("Double-check failed: the product isn't showing in Yoco after saving.");
  if (saved.price !== null && Math.abs(saved.price - p.price) > 0.001) {
    throw new Error(`Double-check failed: Yoco shows R${saved.price}, expected R${p.price}.`);
  }
  if (checkStock && saved.stock !== null && saved.stock !== Math.max(0, Math.floor(p.stock))) {
    throw new Error(`Double-check failed: Yoco shows stock ${saved.stock}, expected ${p.stock}.`);
  }
}

/**
 * Adds the product to Yoco and returns its Yoco edit URL. If Yoco already has
 * a product with exactly the same name, it is linked instead (not changed),
 * so nothing is doubled in your Yoco catalogue.
 */
export async function createYocoProduct(page, p, { log, findBySku }) {
  const existing = await findYocoProduct(page, p.name, p.price);
  if (existing) {
    log(`  "${p.name}" (R${p.price}) is already in Yoco — linked to it (not changed).`);
    return editUrl(existing);
  }
  // Same barcode as a product already in Yoco (e.g. added by hand at the till):
  // that is the same item, so link to it instead of adding a second one.
  const sameCode = p.barcode && p.barcode.length <= SKU_MAX && findBySku ? await findBySku(p.barcode) : null;
  if (sameCode) {
    log(`  "${p.name}": barcode ${p.barcode} is already a Yoco product — linked to it (not changed).`);
    return editUrl(sameCode);
  }
  try {
    return await addNewYocoProduct(page, p, { log, useSku: p.barcode.length <= SKU_MAX });
  } catch (error) {
    if (!(error instanceof SkuTakenError)) throw error;
    // The code is taken but couldn't be matched to one product: add it without a
    // product code (SKU). The barcode itself is still saved, so it scans.
    log(`  SKU ${error.sku} is already used in Yoco — adding "${p.name}" without a product code (barcode kept).`);
    return addNewYocoProduct(page, p, { log, useSku: false });
  }
}

async function addNewYocoProduct(page, p, { log, useSku }) {

  await page.goto(NEW_URL, { waitUntil: "domcontentloaded" });
  await waitForField(page, "Product name");
  await pause(400, 600); // let the form finish loading so typed values stick
  await fill(page, "Product name", p.name);
  await fill(page, "Price", p.price.toFixed(2));
  if (p.description) await fill(page, "Description", p.description.slice(0, 260));
  if (p.barcode) await fill(page, "Barcode", p.barcode);

  await setPhoto(page, p.image, log);
  // Website "Tops" is "Ladies Tops" in Yoco, "Blouses" is "Ladies Blouses", etc.
  const sub = (p.subcategory ?? "").trim();
  const cat = (p.category ?? "").trim();
  await setCategory(page, [sub, cat, cat && `Ladies ${cat}`], log);

  if (p.stock > 0) {
    await page.locator('[role="radio"]').filter({ hasText: /^Product$/ }).first().click();
    await pause();
    if (p.barcode && useSku) await fill(page, "Product code (SKU)", p.barcode);
    await fill(page, "Initial stock count", String(p.stock));
  }

  await save(page, async () => {
    await fill(page, "Product name", p.name);
    await fill(page, "Price", p.price.toFixed(2));
  });
  // After saving Yoco shows the product (…?uuid=); otherwise find it by name.
  const uuid = /uuid=/.test(page.url()) ? uuidOf(page.url()) : await findYocoProduct(page, p.name, p.price);
  if (!uuid) throw new Error("Saved in Yoco, but couldn't find the new product to remember it.");
  await verifySaved(page, uuid, p, { checkStock: p.stock > 0 });
  return editUrl(uuid);
}

/**
 * Stock (Core plan): on the edit page, "Set a new stock count" shows a number
 * box under it; the product's Save applies it. Only for products whose stock
 * is tracked per product (the ones this bot creates).
 */
async function setStockCount(page, count, log) {
  const button = buttonStarting(page, "Set a new stock count");
  if (!(await button.isVisible().catch(() => false))) {
    return log("  (this Yoco product doesn't track stock per product — stock left as is)");
  }
  const before = await page.locator("input").filter({ visible: true }).elementHandles();
  await button.scrollIntoViewIfNeeded();
  await button.click();
  await pause(600, 1000);
  const after = await page.locator("input").filter({ visible: true }).elementHandles();
  let box = null;
  for (const handle of after) {
    let isNew = true;
    for (const old of before) if (await handle.evaluate((a, b) => a === b, old)) isNew = false;
    if (isNew) box = handle;
  }
  if (!box) return log("  (couldn't find Yoco's stock count box — stock left as is)");
  await box.fill(String(Math.max(0, Math.floor(count))));
  await pause(300, 700);
  log(`  stock set to ${count}`);
}

/** Updates name, price, description, photo and stock of a product already in Yoco. */
export async function updateYocoProduct(page, yocoUrl, p, { log }) {
  if (!(await openProduct(page, uuidOf(yocoUrl), "edit"))) {
    throw new Error(`Yoco product not found (${yocoUrl}) — it may have been deleted in Yoco.`);
  }
  await pause(300, 500);
  await fill(page, "Product name", p.name);
  await fill(page, "Price", p.price.toFixed(2));
  await fill(page, "Description", (p.description ?? "").slice(0, 260));
  if (p.barcode) await fill(page, "Barcode", p.barcode);
  if (p.imageChanged) await setPhoto(page, p.image, log);
  if (p.stockChanged) await setStockCount(page, p.stock, log);
  await save(page, async () => {
    await fill(page, "Product name", p.name);
    await fill(page, "Price", p.price.toFixed(2));
  });
  await verifySaved(page, uuidOf(yocoUrl), p, { checkStock: Boolean(p.stockChanged) });
  return yocoUrl;
}

/** Deletes a product from Yoco (only used when DELETE_IN_YOCO=true). */
export async function deleteYocoProduct(page, yocoUrl, { log }) {
  if (!(await openProduct(page, uuidOf(yocoUrl), "edit"))) return log("  (already gone from Yoco)");
  await buttonStarting(page, "Delete product").click();
  // Yoco asks "Delete product?" with Cancel / Delete.
  const confirm = page
    .locator("[role=dialog] button, [role=alertdialog] button")
    .filter({ hasText: /^\s*Delete\s*$/ })
    .first();
  await confirm.waitFor({ state: "visible", timeout: 10000 });
  await confirm.click();
  await page.waitForURL((url) => !/\/product\/edit/.test(url.toString()), { timeout: 20000 });
  // Double-check it's really gone (otherwise the bot retries).
  if ((await readYocoProduct(page, uuidOf(yocoUrl))).exists) {
    throw new Error("Double-check failed: the product is still in Yoco after deleting.");
  }
}
