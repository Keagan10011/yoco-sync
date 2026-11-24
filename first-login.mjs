// First-time setup: opens the bot's own Chrome on Yoco so you can sign in once
// (the login is remembered). Then it LOOKS at the Products screens — opens the
// product list, one product, and the "add product" form — and writes down the
// buttons and fields so the sync steps can be set up. It never presses Save.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const here = path.dirname(fileURLToPath(import.meta.url));
const dataDir = path.join(here, "data");
const outDir = path.join(dataDir, "explore");
fs.mkdirSync(outDir, { recursive: true });

const say = (message) => console.log(`\n>>> ${message}\n`);
const sessionPath = path.join(dataDir, "yoco-session.json");
const browser = await chromium.launch({
  channel: process.env.BROWSER_CHANNEL || (process.platform === "win32" ? "chrome" : undefined),
  headless: false,
});
const context = await browser.newContext({
  storageState: fs.existsSync(sessionPath) ? sessionPath : undefined,
  viewport: { width: 1280, height: 860 },
  locale: "en-ZA",
});
const page = await context.newPage();
await page.goto("https://app.yoco.com", { waitUntil: "domcontentloaded" });
await page.waitForTimeout(3000);

if (/\/login/i.test(page.url())) {
  say("Sign in to Yoco in the Chrome window that just opened (type any code Yoco sends you). Waiting up to 15 minutes…");
  await page.waitForURL((url) => !/\/login|\/signin|verify|otp/i.test(url.toString()), { timeout: 15 * 60_000 });
}
await page.waitForLoadState("networkidle").catch(() => undefined);
await context.storageState({ path: sessionPath });
say(`Signed in — login saved to ${sessionPath} (copy this file to the server). Now looking at the Products screens (nothing is saved)…`);

/** Writes a screenshot, the page HTML and a list of every button / field / link. */
async function capture(name) {
  await page.waitForLoadState("networkidle").catch(() => undefined);
  await page.waitForTimeout(1500);
  await page.screenshot({ path: path.join(outDir, `${name}.png`), fullPage: true }).catch(() => undefined);
  fs.writeFileSync(path.join(outDir, `${name}.html`), await page.content());
  const elements = await page.evaluate(() => {
    const labelFor = (el) => {
      if (el.id) {
        const label = document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
        if (label) return label.innerText.trim();
      }
      return el.closest("label")?.innerText.trim() ?? "";
    };
    return [...document.querySelectorAll("input, textarea, select, button, [role=button], [role=tab], a[href], [contenteditable=true]")]
      .filter((el) => el.getBoundingClientRect().width > 0)
      .map((el) => ({
        tag: el.tagName.toLowerCase(),
        type: el.getAttribute("type") ?? "",
        name: el.getAttribute("name") ?? "",
        id: el.id ?? "",
        role: el.getAttribute("role") ?? "",
        placeholder: el.getAttribute("placeholder") ?? "",
        ariaLabel: el.getAttribute("aria-label") ?? "",
        testId: el.getAttribute("data-testid") ?? el.getAttribute("data-test") ?? "",
        label: labelFor(el).slice(0, 80),
        text: (el.innerText ?? "").trim().replace(/\s+/g, " ").slice(0, 80),
        href: el.getAttribute("href") ?? "",
      }));
  });
  fs.writeFileSync(
    path.join(outDir, `${name}.json`),
    JSON.stringify({ url: page.url(), title: await page.title(), elements }, null, 2),
  );
  console.log(`  saved ${name} (${page.url()})`);
}

try {
  // 1. Product list (Manage → Products in the menu).
  const productsLink = page.getByRole("link", { name: /^products$/i }).first();
  if (await productsLink.isVisible().catch(() => false)) await productsLink.click();
  else await page.goto("https://app.yoco.com/app/products", { waitUntil: "domcontentloaded" });
  await capture("1-products-list");

  // 2. One existing product's page (opened, not changed).
  const listUrl = page.url();
  const firstRow = page.locator("table tbody tr, [role=row], a[href*='product']").filter({ visible: true }).nth(1);
  if (await firstRow.isVisible().catch(() => false)) {
    await firstRow.click().catch(() => undefined);
    await capture("2-existing-product");
    await page.goto(listUrl, { waitUntil: "domcontentloaded" });
  }

  // 3. The "add product" form (opened, NOT saved).
  const addButton = page
    .getByRole("button", { name: /add (a )?product|new product|create product|add item|^add$|^new$|^create$/i })
    .or(page.getByRole("link", { name: /add (a )?product|new product|create product|add item/i }))
    .first();
  if (await addButton.isVisible().catch(() => false)) {
    await addButton.click();
    await capture("3-add-product-form");
    // Some forms have more fields behind a dropdown ("Add product" → "Product").
    const menuItem = page.getByRole("menuitem").first();
    if (await menuItem.isVisible().catch(() => false)) {
      await menuItem.click();
      await capture("4-add-product-form-after-menu");
    }
  } else {
    console.log("  (couldn't find an 'Add product' button — the list screen was saved instead)");
  }
  say(`Done. Saved to ${outDir}. Nothing was changed in Yoco. You can close this window.`);
} catch (error) {
  await capture("error").catch(() => undefined);
  say(`Stopped: ${error instanceof Error ? error.message : error}. What was found so far is in ${outDir}.`);
}

await context.storageState({ path: sessionPath }).catch(() => undefined);
await page.waitForTimeout(5000);
await browser.close();
