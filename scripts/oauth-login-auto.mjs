#!/usr/bin/env node
/**
 * Automated first-login OAuth verification for Electron bumps.
 *
 * Drives the real bundled Electron binary on a clean XDG_CONFIG_HOME profile
 * against real figma.com (zero network mocks), completes the browser grant via
 * a logged-in Chromium CDP endpoint (default: http://127.0.0.1:9222),
 * delivers the resulting `figma://app_auth/redeem?g_secret=...` through a real
 * second-instance invocation, quits cleanly, and verifies `__Host-figma.authn`
 * landed in the profile's SQLite Cookies DB.
 *
 * Usage:
 *   node scripts/oauth-login-auto.mjs [--dist] [--keep] [--cdp http://127.0.0.1:9222] [--account you@example.com]
 */

import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { _electron as electron, chromium } from "@playwright/test";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function parseArgs(argv) {
  const opts = {
    mode: "packaged",
    keep: false,
    cdpUrl: process.env.OAUTH_TEST_CDP_URL || "http://127.0.0.1:9222",
    account: process.env.OAUTH_TEST_ACCOUNT || "",
    timeoutMs: 90_000,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--dist") opts.mode = "dist";
    else if (arg === "--keep") opts.keep = true;
    else if (arg === "--cdp" && argv[i + 1]) opts.cdpUrl = argv[++i];
    else if (arg.startsWith("--cdp=")) opts.cdpUrl = arg.slice(6);
    else if (arg === "--account" && argv[i + 1]) opts.account = argv[++i];
    else if (arg.startsWith("--account=")) opts.account = arg.slice(10);
    else if (arg === "--timeout" && argv[i + 1]) opts.timeoutMs = Number(argv[++i]) || 90_000;
    else {
      console.error(`Unknown option: ${arg}`);
      process.exit(2);
    }
  }
  return opts;
}

function resolveBinary(mode) {
  if (mode === "packaged") {
    const bin = path.join(ROOT, "build/installers/linux-unpacked/figma-linux-next");
    if (!fs.existsSync(bin)) {
      throw new Error(
        "No packaged build. Run: bun run build && bunx electron-builder --config=config/builder.json -l --x64 --dir",
      );
    }
    return { executablePath: bin, baseArgs: [] };
  }
  const mainJs = path.join(ROOT, "dist/main/main.js");
  const bin = path.join(ROOT, "node_modules/electron/dist/electron");
  if (!fs.existsSync(mainJs)) throw new Error("No build. Run: bun run build");
  if (!fs.existsSync(bin)) throw new Error("No node_modules Electron binary. Run: bun install");
  return { executablePath: bin, baseArgs: [mainJs] };
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function isRedeemUrl(url) {
  return typeof url === "string" && /^figma:\/\/app_auth\/redeem\?g_secret=.+/i.test(url);
}

async function detectChallenge(page) {
  return page
    .evaluate(() => {
      const captchaFrame = document.querySelector(
        'iframe[src*="recaptcha"], iframe[src*="hcaptcha"], iframe[src*="challenges.cloudflare.com"], iframe[src*="turnstile"]',
      );
      if (captchaFrame) return "CAPTCHA / anti-bot challenge iframe detected";
      const text = (document.body?.innerText || "").toLowerCase();
      if (
        text.includes("verify you are human") ||
        text.includes("unusual traffic from your computer") ||
        text.includes("confirm it's you") ||
        text.includes("2-step verification") ||
        text.includes("enter the code")
      ) {
        return "Interactive verification / 2FA / CAPTCHA prompt detected";
      }
      return null;
    })
    .catch(() => null);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const { executablePath, baseArgs } = resolveBinary(opts.mode);

  // Verify CDP browser is reachable before launching Electron
  const cdpCheck = await fetch(`${opts.cdpUrl.replace(/\/$/, "")}/json/version`).catch(() => null);
  if (!cdpCheck?.ok) {
    throw new Error(
      `Browser CDP not reachable at ${opts.cdpUrl}. Start Chromium with --remote-debugging-port=9222 first (or pass --cdp <url>).`,
    );
  }

  const cacheBase = process.env.XDG_CACHE_HOME || path.join(os.homedir(), ".cache");
  fs.mkdirSync(cacheBase, { recursive: true });
  const profileDir = fs.mkdtempSync(path.join(cacheBase, "fln-login-test."));

  const {
    ELECTRON_RUN_AS_NODE: _dropNode,
    WAYLAND_DISPLAY: _dropWayland,
    ...parentEnv
  } = process.env;
  const electronEnv = {
    ...parentEnv,
    XDG_CONFIG_HOME: profileDir,
    XDG_SESSION_TYPE: "x11",
  };

  console.log(`Binary:  ${[executablePath, ...baseArgs].join(" ")}`);
  console.log(`Profile: ${profileDir}`);
  console.log(`Browser: ${opts.cdpUrl}${opts.account ? ` (account: ${opts.account})` : ""}`);

  let electronApp = null;
  let cdpBrowser = null;
  let authPage = null;
  let versions = null;

  try {
    // 1. Launch the real Electron binary on a clean profile
    electronApp = await electron.launch({
      executablePath,
      args: baseArgs,
      env: electronEnv,
      timeout: 30_000,
    });

    versions = await electronApp.evaluate(() => ({
      electron: process.versions.electron,
      chrome: process.versions.chrome,
      node: process.versions.node,
    }));
    console.log(
      `Runtime: Electron ${versions.electron} (Chromium ${versions.chrome}, Node ${versions.node})`,
    );

    // 2. Intercept shell.openExternal in main so we capture the real grantUrl
    //    without popping up the user's desktop browser.
    await electronApp.evaluate(({ shell }) => {
      const orig = shell.openExternal.bind(shell);
      globalThis.__flnCapturedGrantUrl = null;
      shell.openExternal = async (url, options) => {
        if (typeof url === "string" && /\/app_auth\/.*\/grant/.test(url)) {
          globalThis.__flnCapturedGrantUrl = url;
          return;
        }
        return orig(url, options);
      };
    });

    // 3. Wait for MainTab to finish loading https://www.figma.com/login
    console.log("[1/5] Waiting for MainTab to land on figma.com/login...");
    const loginDeadline = Date.now() + 30_000;
    let mainTabWcId = null;
    while (Date.now() < loginDeadline) {
      mainTabWcId = await electronApp.evaluate(({ webContents }) => {
        const wc = webContents
          .getAllWebContents()
          .find((w) => !w.isDestroyed() && /figma\.com\/login/i.test(w.getURL()));
        return wc && !wc.isLoading() ? wc.id : null;
      });
      if (mainTabWcId !== null) break;
      await sleep(300);
    }
    if (mainTabWcId === null) {
      throw new Error("MainTab did not load figma.com/login within 30s");
    }

    // 4. Click "Log in with browser" in MainTab and capture the grant URL
    console.log("[2/5] Clicking 'Log in with browser' in MainTab...");
    const grantDeadline = Date.now() + 25_000;
    let grantUrl = null;
    let clickedLoginBtn = false;
    while (Date.now() < grantDeadline) {
      if (!clickedLoginBtn) {
        const clickInfo = await electronApp.evaluate(async ({ webContents }, wcId) => {
          const wc = webContents.fromId(wcId);
          if (!wc || wc.isDestroyed()) return { clicked: false, buttons: [] };
          return wc.executeJavaScript(`(() => {
            const els = [...document.querySelectorAll('button, a, [role="button"]')];
            const visible = els.filter((el) => {
              const r = el.getBoundingClientRect();
              return r.width > 0 && r.height > 0;
            });
            const target = visible.find((el) => /log\\s*in.*browser|continue.*browser|sign\\s*in.*browser/i.test(el.innerText || ''));
            if (target) {
              target.click();
              return { clicked: true, label: (target.innerText || '').trim() };
            }
            return { clicked: false, buttons: visible.map((el) => (el.innerText || '').trim()).filter(Boolean).slice(0, 12) };
          })()`);
        }, mainTabWcId);
        if (clickInfo.clicked) {
          clickedLoginBtn = true;
          console.log(`      Clicked button: "${clickInfo.label}"`);
        }
      }

      grantUrl = await electronApp.evaluate(() => globalThis.__flnCapturedGrantUrl);
      if (grantUrl) break;
      await sleep(400);
    }
    if (!grantUrl) {
      const diag = await electronApp.evaluate(async ({ webContents }, wcId) => {
        const wc = webContents.fromId(wcId);
        if (!wc || wc.isDestroyed()) return null;
        return wc.executeJavaScript(
          `({ url: location.href, text: (document.body?.innerText || '').slice(0, 400) })`,
        );
      }, mainTabWcId);
      throw new Error(
        `Did not capture app_auth grant URL from MainTab. Page state: ${JSON.stringify(diag)}`,
      );
    }
    console.log(`      Captured grant URL: ${new URL(grantUrl).origin}${new URL(grantUrl).pathname}`);

    // 5. Complete OAuth grant in the CDP browser
    console.log("[3/5] Completing grant in browser via CDP...");
    cdpBrowser = await chromium.connectOverCDP(opts.cdpUrl);
    const context = cdpBrowser.contexts()[0];
    if (!context) {
      throw new Error("No browser context available on CDP browser");
    }
    authPage = await context.newPage();

    let redeemUrl = null;
    const captureRedeem = (candidate) => {
      if (!redeemUrl && isRedeemUrl(candidate)) {
        redeemUrl = candidate;
      }
    };

    const cdp = await context.newCDPSession(authPage);
    await cdp.send("Page.enable");
    await cdp.send("Network.enable");
    cdp.on("Page.frameRequestedNavigation", (ev) => captureRedeem(ev.url));
    cdp.on("Network.requestWillBeSent", (ev) => captureRedeem(ev.request?.url));

    // Also capture figma:// set via window.open / anchor click / iframe src
    // before Chromium pops up an external-protocol dialog.
    await authPage.exposeFunction("__flnCaptureRedeem", (url) => captureRedeem(url));
    await authPage.addInitScript(() => {
      const check = (u) => {
        if (typeof u === "string" && u.startsWith("figma://app_auth/redeem")) {
          window.__flnCaptureRedeem?.(u);
          return true;
        }
        return false;
      };
      const origOpen = window.open;
      window.open = function (url, ...rest) {
        if (check(String(url ?? ""))) return null;
        return origOpen.call(this, url, ...rest);
      };
      document.addEventListener(
        "click",
        (e) => {
          const a = e.target?.closest?.("a[href]");
          if (a && check(a.href)) {
            e.preventDefault();
          }
        },
        true,
      );
    });

    await authPage.goto(grantUrl, { waitUntil: "domcontentloaded", timeout: 30_000 });

    const authDeadline = Date.now() + opts.timeoutMs;
    let clickedGoogleBtn = false;
    let clickedAccount = false;
    let clickedConsent = false;
    let clickedApprove = false;

    while (!redeemUrl && Date.now() < authDeadline) {
      // Stop immediately if a CAPTCHA / anti-bot / 2FA challenge appears.
      const challenge = await detectChallenge(authPage);
      if (challenge) {
        throw new Error(
          `${challenge} on ${authPage.url()}. Complete one manual sign-in to figma.com in the CDP browser, then re-run.`,
        );
      }

      // Check DOM for a figma://app_auth/redeem link or meta-refresh
      const domRedeem = await authPage
        .evaluate(() => {
          const a = document.querySelector('a[href^="figma://app_auth/redeem"]');
          if (a) return a.getAttribute("href");
          const meta = document.querySelector('meta[http-equiv="refresh" i]');
          const content = meta?.getAttribute("content") || "";
          const m = content.match(/figma:\/\/app_auth\/redeem[^\s"']+/i);
          if (m) return m[0];
          const iframe = document.querySelector('iframe[src^="figma://app_auth/redeem"]');
          if (iframe) return iframe.getAttribute("src");
          return null;
        })
        .catch(() => null);
      if (domRedeem) {
        captureRedeem(domRedeem);
        break;
      }

      const curUrl = authPage.url();

      // Step A: Figma login page inside the CDP browser -> click "Continue with Google"
      if (!clickedGoogleBtn && /figma\.com\/(login|signup|signin)/i.test(curUrl)) {
        const googleBtn = authPage
          .locator('button:has-text("Continue with Google"), a:has-text("Continue with Google")')
          .first();
        if (await googleBtn.isVisible().catch(() => false)) {
          console.log("      Clicking 'Continue with Google'...");
          clickedGoogleBtn = true;
          // Figma may open Google SSO in a popup or navigate in-place
          const [popup] = await Promise.all([
            context.waitForEvent("page", { timeout: 4000 }).catch(() => null),
            googleBtn.click().catch(() => {}),
          ]);
          if (popup) {
            console.log("      Google SSO opened in popup, switching focus to popup...");
            await handleGooglePopup(popup, opts.account, authDeadline);
          }
        }
      }

      // Step B: Direct navigation to accounts.google.com
      if (/accounts\.google\.com/i.test(curUrl)) {
        if (!clickedAccount) {
          const picked = await pickGoogleAccount(authPage, opts.account);
          if (picked) {
            clickedAccount = true;
            console.log(`      Selected Google account: ${picked}`);
          }
        }
        if (!clickedConsent) {
          const consentBtn = authPage
            .locator(
              'button:has-text("Continue"), button:has-text("Продовжити"), button:has-text("Allow"), button:has-text("Дозволити")',
            )
            .first();
          if (await consentBtn.isVisible().catch(() => false)) {
            clickedConsent = true;
            console.log("      Confirming Google OAuth consent...");
            await consentBtn.click().catch(() => {});
          }
        }
      }

      // Step C: Figma grant approval page ("Open the desktop app" / "Allow access")
      if (!clickedApprove && /figma\.com\/app_auth\//i.test(curUrl)) {
        const approveBtn = authPage
          .locator(
            'button:has-text("Allow access"), button:has-text("Open the desktop app"), button:has-text("Continue"), a:has-text("Open the desktop app")',
          )
          .first();
        if (await approveBtn.isVisible().catch(() => false)) {
          const href = await approveBtn.getAttribute("href").catch(() => null);
          if (href && isRedeemUrl(href)) {
            captureRedeem(href);
            break;
          }
          clickedApprove = true;
          console.log("      Clicking grant approval button...");
          await approveBtn.click().catch(() => {});
        }
      }

      await sleep(500);
    }

    if (!redeemUrl) {
      const diag = await authPage
        .evaluate(() => ({
          url: location.href,
          title: document.title,
          text: (document.body?.innerText || "").slice(0, 400),
        }))
        .catch(() => ({ url: authPage.url() }));
      throw new Error(
        `Timed out waiting for figma://app_auth/redeem callback. Last browser state: ${JSON.stringify(diag)}`,
      );
    }
    console.log("      Captured figma://app_auth/redeem?g_secret=<redacted>");

    // Close the temporary browser tab before handing off
    await authPage.close().catch(() => {});
    authPage = null;

    // 6. Deliver figma://app_auth/redeem?g_secret=... via real second-instance invocation
    console.log("[4/5] Delivering figma://app_auth/redeem to test Electron instance...");
    const handoff = spawnSync(executablePath, [...baseArgs, redeemUrl], {
      env: electronEnv,
      stdio: "ignore",
      timeout: 15_000,
    });
    if (handoff.error) {
      throw new Error(`Second-instance handoff failed: ${handoff.error.message}`);
    }

    // 7. Wait for MainTab to navigate to /files/... AND cookie to appear in session
    console.log("[5/5] Waiting for Electron to redeem session and land on file browser...");
    const redeemDeadline = Date.now() + 30_000;
    let landedUrl = null;
    let cookieInMemory = false;
    while (Date.now() < redeemDeadline) {
      const state = await electronApp.evaluate(async ({ session, webContents }) => {
        const urls = webContents
          .getAllWebContents()
          .filter((w) => !w.isDestroyed())
          .map((w) => w.getURL());
        const filesUrl = urls.find((u) => /figma\.com\/files\//i.test(u)) || null;
        const cookies = await session.defaultSession.cookies.get({
          url: "https://www.figma.com",
          name: "__Host-figma.authn",
        });
        return { filesUrl, hasCookie: cookies.length > 0, urls };
      });
      if (state.filesUrl && state.hasCookie) {
        landedUrl = state.filesUrl;
        cookieInMemory = true;
        break;
      }
      await sleep(400);
    }

    if (!landedUrl || !cookieInMemory) {
      const urls = await electronApp.evaluate(({ webContents }) =>
        webContents
          .getAllWebContents()
          .filter((w) => !w.isDestroyed())
          .map((w) => w.getURL()),
      );
      throw new Error(
        `Redeem did not establish session (landedUrl=${landedUrl}, cookieInMemory=${cookieInMemory}, openUrls=${JSON.stringify(urls)})`,
      );
    }
    console.log(`      MainTab landed on: ${new URL(landedUrl).origin}${new URL(landedUrl).pathname}`);

    // 8. Quit cleanly via quitApp (same path as Ctrl+Alt+Q) so cookies flush to SQLite
    const exitPromise = new Promise((resolve) => {
      electronApp.process().once("exit", resolve);
    });
    await electronApp.evaluate(({ app }) => {
      app.emit("quitApp");
    });
    await Promise.race([exitPromise, sleep(10_000)]);
    await electronApp.close().catch(() => {});
    electronApp = null;

    // 9. Verify __Host-figma.authn persisted to SQLite Cookies DB on disk
    const cookiesDb = path.join(profileDir, "figma-linux-next", "Cookies");
    let persistedCount = 0;
    if (fs.existsSync(cookiesDb)) {
      const out = execFileSync(
        "sqlite3",
        [
          `file:${cookiesDb}?immutable=1`,
          "select count(*) from cookies where name='__Host-figma.authn'",
        ],
        { encoding: "utf8" },
      ).trim();
      persistedCount = Number(out) || 0;
    }

    console.log();
    if (persistedCount > 0) {
      console.log(
        `PASS: __Host-figma.authn persisted on disk (${persistedCount} row) for Electron ${versions.electron} (Chromium ${versions.chrome}).`,
      );
    } else {
      throw new Error(
        `FAIL: __Host-figma.authn was in memory but NOT persisted to ${cookiesDb} on quit!`,
      );
    }
  } finally {
    if (authPage) await authPage.close().catch(() => {});
    if (cdpBrowser) await cdpBrowser.close().catch(() => {});
    if (electronApp) await electronApp.close().catch(() => {});

    if (opts.keep) {
      console.log(`Profile kept: ${profileDir} (holds a session cookie — delete it when done)`);
    } else {
      fs.rmSync(profileDir, { recursive: true, force: true });
    }
  }
}

async function pickGoogleAccount(page, accountHint) {
  const items = page.locator("[data-identifier]");
  const count = await items.count().catch(() => 0);
  if (count === 0) return null;

  if (accountHint) {
    const lower = accountHint.toLowerCase();
    for (let i = 0; i < count; i++) {
      const item = items.nth(i);
      const id = (await item.getAttribute("data-identifier").catch(() => "")) || "";
      const text = (await item.innerText().catch(() => "")) || "";
      if (id.toLowerCase().includes(lower) || text.toLowerCase().includes(lower)) {
        await item.click();
        return id || text.trim();
      }
    }
    return null;
  }

  if (count === 1) {
    const item = items.first();
    const id = (await item.getAttribute("data-identifier").catch(() => "")) || "default";
    await item.click();
    return id;
  }
  return null;
}

async function handleGooglePopup(popup, accountHint, deadline) {
  let picked = false;
  let consented = false;
  while (!popup.isClosed() && Date.now() < deadline) {
    const challenge = await detectChallenge(popup);
    if (challenge) {
      throw new Error(
        `${challenge} in Google SSO popup (${popup.url()}). Complete one manual sign-in in the CDP browser, then re-run.`,
      );
    }
    if (!picked) {
      const who = await pickGoogleAccount(popup, accountHint);
      if (who) {
        picked = true;
        console.log(`      Selected Google account in popup: ${who}`);
      }
    }
    if (!consented) {
      const consentBtn = popup
        .locator(
          'button:has-text("Continue"), button:has-text("Продовжити"), button:has-text("Allow"), button:has-text("Дозволити")',
        )
        .first();
      if (await consentBtn.isVisible().catch(() => false)) {
        consented = true;
        console.log("      Confirming Google consent in popup...");
        await consentBtn.click().catch(() => {});
      }
    }
    await sleep(400);
  }
}

main().catch((err) => {
  console.error(`\nFAIL: ${err?.message ?? err}`);
  process.exit(1);
});
