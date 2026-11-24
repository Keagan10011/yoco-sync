// Everything that happens inside the Yoco web app (app.yoco.com).
// Login is generic; the product screens are mapped from the real Yoco pages.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const YOCO_APP = "https://app.yoco.com";
const pause = (min = 250, max = 500) =>
  new Promise((resolve) => setTimeout(resolve, min + Math.random() * (max - min)));

/** First visible element among several selectors (fallbacks for Yoco UI changes). */
async function firstVisible(page, selectors, timeout = 15000) {
  const locator = page.locator(selectors.join(", ")).filter({ visible: true }).first();
  await locator.waitFor({ state: "visible", timeout });
  return locator;
}

const onLoginPage = (page) => /\/login|\/signin|auth\./i.test(page.url());

/**
 * Makes sure we're signed in to Yoco. The browser profile keeps the login, so
 * this usually does nothing; when Yoco asks again it fills in the email,
 * password and the current 2FA code from your setup key.
 */
export async function ensureLoggedIn(page, { email, password, twoFactorCode, log }) {
  if (!page.url().startsWith(YOCO_APP)) {
    await page.goto(YOCO_APP, { waitUntil: "domcontentloaded" });
    // Yoco sends logged-out visitors to /login a moment after the page loads.
    await page.waitForURL(/\/login|\/hub|\/manage|\/app\//, { timeout: 8000 }).catch(() => undefined);
    await page.waitForTimeout(1200);
  }
  if (!onLoginPage(page)) return;

  if (!email || !password) {
    // No details in .env: let you sign in yourself in the bot's window.
    log("Please sign in to Yoco in the bot's Chrome window — waiting up to 10 minutes…");
    await page.waitForURL((url) => !/\/login|\/signin|verify|otp/i.test(url.toString()), { timeout: 10 * 60_000 });
    await page.waitForLoadState("domcontentloaded").catch(() => undefined);
    log("Signed in to Yoco.");
    return;
  }

  log("Signing in to Yoco…");
  // Landing page has a "Log in" button before the form.
  const logInButton = page.getByRole("button", { name: /^log in$/i }).or(page.getByRole("link", { name: /^log in$/i }));
  if (await logInButton.first().isVisible().catch(() => false)) {
    await logInButton.first().click();
    await pause();
  }

  const emailInput = await firstVisible(page, [
    'input[type="email"]',
    'input[name="email"]',
    'input[autocomplete="username"]',
    'input[name="username"]',
  ]);
  await emailInput.fill(email);
  await pause(400, 900);

  // Some logins ask for the password on a second step.
  let passwordInput = page.locator('input[type="password"]').filter({ visible: true }).first();
  if (!(await passwordInput.isVisible().catch(() => false))) {
    await page.getByRole("button", { name: /continue|next|log in|sign in/i }).first().click();
    passwordInput = await firstVisible(page, ['input[type="password"]']);
  }
  await passwordInput.fill(password);
  await pause(400, 900);
  await page.getByRole("button", { name: /log in|sign in|continue/i }).first().click();

  // Two-step verification code (authenticator app).
  const codeInput = page
    .locator(
      [
        'input[autocomplete="one-time-code"]',
        'input[name*="code" i]',
        'input[name*="otp" i]',
        'input[inputmode="numeric"]',
      ].join(", "),
    )
    .filter({ visible: true });
  const askedForCode = await codeInput.first().waitFor({ state: "visible", timeout: 15000 }).then(
    () => true,
    () => false,
  );
  if (askedForCode && !twoFactorCode()) {
    // Yoco sent a code by SMS / email: wait for you to type it in the bot's window.
    log("Yoco sent a login code to your phone / email. Type it in the bot's Chrome window — waiting up to 10 minutes…");
    await page.waitForURL((url) => !/\/login|\/signin|verify|otp/i.test(url.toString()), { timeout: 10 * 60_000 });
    await page.waitForLoadState("domcontentloaded").catch(() => undefined);
    log("Signed in to Yoco.");
    return;
  }
  if (askedForCode) {
    const code = twoFactorCode();
    const boxes = await codeInput.count();
    if (boxes >= 6) {
      for (let i = 0; i < 6; i += 1) await codeInput.nth(i).fill(code[i]);
    } else {
      await codeInput.first().fill(code);
    }
    await pause(400, 900);
    const submit = page.getByRole("button", { name: /verify|continue|submit|log in|confirm/i }).first();
    if (await submit.isVisible().catch(() => false)) await submit.click();
  }

  await page.waitForURL((url) => !/\/login|\/signin/i.test(url.toString()), { timeout: 30000 });
  await page.waitForLoadState("domcontentloaded").catch(() => undefined);
  log("Signed in to Yoco.");
}

/** Downloads the product photo to a temp file for uploading. */
export async function downloadImage(url) {
  if (!url) return null;
  const response = await fetch(url);
  if (!response.ok) return null;
  const type = response.headers.get("content-type") ?? "image/jpeg";
  const extension = type.includes("png") ? "png" : type.includes("webp") ? "webp" : "jpg";
  const file = path.join(os.tmpdir(), `bdc-yoco-${Date.now()}.${extension}`);
  fs.writeFileSync(file, Buffer.from(await response.arrayBuffer()));
  return file;
}

