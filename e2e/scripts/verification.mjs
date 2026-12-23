#!/usr/bin/env node
/**
 * Directive 010.31 / ORB-066..073 browser verification.
 *
 * Runs against LOCAL PRODUCTION builds in demo mode (fictional seed,
 * Supabase env blanked at build time by the workflow). Captures current
 * screenshots, axe-core scans, touch-emulation checks, overflow checks,
 * PWA manifest/SW checks and demo session sign-out/back behaviour.
 *
 * No credentials, tokens or real data: demo mode only. Authenticated
 * (Supabase) session expiry/network tests stay in the e2e-auth CI job;
 * this script records them as BLOCKED here rather than faking them.
 *
 * Env: VERIFY_OUT (default verification-artifacts),
 *      E2E_MONEY_URL/E2E_POS_URL/E2E_ONE_URL (default 127.0.0.1:3001-3),
 *      GITHUB_SHA (recorded in the index; falls back to `git rev-parse HEAD`).
 * Exit code: 1 if any axe critical/serious violation or screenshot/
 * navigation failure is recorded; 0 otherwise. Findings are always
 * written to <out>/register.json + register.md, pass or fail.
 */
import { chromium } from "@playwright/test";
import { execSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

const OUT = process.env.VERIFY_OUT || "verification-artifacts";
const SHA =
  process.env.GITHUB_SHA ||
  (() => { try { return execSync("git rev-parse HEAD").toString().trim(); } catch { return "unknown"; } })();

const APPS = [
  { key: "money", name: "Orbis Money", url: process.env.E2E_MONEY_URL || "http://127.0.0.1:3001",
    primary: "Dashboard",
    views: ["Dashboard", "Transactions", "Accounts", "Budgets", "Goals", "Bills & Subs", "Debts", "Reports", "Import / Export", "Settings"] },
  { key: "pos", name: "Orbis POS", url: process.env.E2E_POS_URL || "http://127.0.0.1:3002",
    primary: "Checkout",
    views: ["Dashboard", "Checkout", "Orders & Invoices", "Products", "Customers", "Suppliers", "Inventory", "Expenses", "Reports", "Settings & Staff"] },
  { key: "one", name: "Orbis One", url: process.env.E2E_ONE_URL || "http://127.0.0.1:3003",
    primary: "Consolidated Overview",
    views: ["Consolidated Overview", "Personal", "Business", "Owner Transfers", "Unified History", "Reconciliation", "Settings"] },
];
const VIEWPORTS = [
  { id: "320", width: 320, height: 700 }, { id: "360", width: 360, height: 740 },
  { id: "390", width: 390, height: 844 }, { id: "412", width: 412, height: 915 },
  { id: "834", width: 834, height: 1112 }, { id: "1024x768", width: 1024, height: 768 },
  { id: "1440", width: 1440, height: 900 },
];

const register = { sha: SHA, generatedAt: new Date().toISOString(), mode: "demo (fictional seed)",
  screenshots: [], axe: [], checks: [], failures: [] };
const check = (id, status, detail) => register.checks.push({ id, status, detail });
const slug = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

async function enterDemo(page, app) {
  await page.goto(app.url + "/", { waitUntil: "domcontentloaded" });
  const demo = page.getByRole("button", { name: "Enter demo workspace" });
  const nav = page.getByRole("navigation", { name: "Main" });
  await demo.or(nav).first().waitFor({ state: "visible", timeout: 30_000 });
  if (await demo.isVisible().catch(() => false)) {
    const name = page.getByLabel(/Your name \(demo profile\)/);
    if (await name.isVisible().catch(() => false)) await name.fill("Verification Demo");
    await demo.click();
  }
  await nav.waitFor({ state: "visible", timeout: 30_000 });
}

async function navTo(page, label) {
  const nav = page.getByRole("navigation", { name: "Main" });
  const button = nav.locator(`button[data-nav-label="${label}"]`); // 016.2 accessible-name prefix
  for (let attempt = 0; attempt < 20; attempt++) {
    if ((await button.getAttribute("aria-current").catch(() => null)) === "page") return;
    if (!(await button.isVisible().catch(() => false))) {
      const more = nav.getByRole("button", { name: "More", exact: true });
      if (await more.isVisible().catch(() => false)) await more.click().catch(() => {});
    }
    await button.click({ timeout: 3_000 }).catch(async () => {
      await button.focus().catch(() => {}); await page.keyboard.press("Enter");
    });
    await page.waitForTimeout(250);
  }
  throw new Error(`navTo(${label}): aria-current never became "page"`);
}

async function shot(page, app, view, vp, theme, suffix = "") {
  let file = `${app.key}/${slug(view)}-${vp.id}-${theme}${suffix}.png`;
  if (register.screenshots.some((x) => x.file === file)) file = file.replace(".png", "-again.png"); // ORB-084 unique files
  await mkdir(path.join(OUT, "screenshots", app.key), { recursive: true });
  const overflow = await page.evaluate(() =>
    Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth));
  await page.screenshot({ path: path.join(OUT, "screenshots", file), fullPage: false });
  const clipped = await page.evaluate(() => [...document.querySelectorAll("button,input,select,a")].filter((el) => { const r = el.getBoundingClientRect(); const st = getComputedStyle(el); return r.width > 0 && st.visibility !== "hidden" && (r.right > innerWidth + 1 || r.left < -1) && !el.closest("[class*=overflow-x-auto]"); }).slice(0,5).map((el) => (el.getAttribute("aria-label") || el.textContent || el.tagName).trim().slice(0,40)));
  register.screenshots.push({ file, app: app.key, view, viewport: vp.id, theme, overflowPx: overflow, clipped, sha: SHA });
  if (clipped.length) register.failures.push(`${file}: clipped controls ${clipped.join(", ")}`);
  if (overflow > 1) register.failures.push(`${file}: page-level horizontal overflow ${overflow}px`);
  return file;
}

let axeSource = null;
async function axeScan(page, app, view, vp, theme) {
  axeSource ??= await readFile(new URL("../../node_modules/axe-core/axe.min.js", import.meta.url), "utf8")
    .catch(() => readFile("node_modules/axe-core/axe.min.js", "utf8"));
  await page.addScriptTag({ content: axeSource });
  const result = await page.evaluate(async () => {
    // eslint-disable-next-line no-undef
    const r = await axe.run(document, { resultTypes: ["violations", "incomplete"] });
    const pick = (list) => list.map((v) => ({ id: v.id, impact: v.impact, help: v.help, nodes: v.nodes.length, nodeDetail: v.nodes.slice(0, 5).map((n) => ({ target: n.target, html: String(n.html).slice(0, 300), failureSummary: String(n.failureSummary || "").slice(0, 500) })) }));
    return { violations: pick(r.violations), incomplete: pick(r.incomplete) };
  });
  const counts = { critical: 0, serious: 0, moderate: 0, minor: 0 };
  for (const v of result.violations) if (v.impact in counts) counts[v.impact] += 1;
  register.axe.push({ app: app.key, view, viewport: vp.id, theme, counts, ...result });
  if (counts.critical + counts.serious > 0) {
    const detail = result.violations.filter((v) => v.impact === "critical" || v.impact === "serious")
      .map((v) => `${v.id}(${v.impact},${v.nodes} nodes: ${v.nodeDetail.map((n) => `${n.target.join(" ")} [${n.failureSummary.replace(/\s+/g, " ").slice(0, 200)}]`).join(" | ")})`).join("; ");
    register.failures.push(`axe ${app.key}/${view}/${vp.id}/${theme}: ${counts.critical} critical, ${counts.serious} serious — ${detail}`);
  }
}


// ORB-121/122/125: no mid-word wrapping, clipped or obscured controls.
async function visualChecks(page, app, vp, theme) {
  if (vp.width > 412) return;
  const issues = await page.evaluate((expected) => {
    const out = [];
    const visible = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.display !== "none" && s.visibility !== "hidden"; };
    const navButtons = [...document.querySelectorAll('nav[aria-label="Main"] button')].filter(visible);
    const roleButtons = [...document.querySelectorAll('[role="group"][aria-label="Acting role"] button')].filter(visible);
    // PM Fix5 refinement: never PASS vacuously — the expected controls
    // must actually be present before labels can be declared unbroken.
    // Mobile bottom nav shows 4 primary views + More; POS primary view
    // must also expose both acting-role controls (ORB-121).
    if (navButtons.length < 5)
      out.push(`expected >=5 visible nav buttons, found ${navButtons.length}`);
    if (!navButtons.some((el) => (el.getAttribute("aria-label") || "") === expected.primary))
      out.push(`expected primary nav button "${expected.primary}" not visible`);
    if (expected.key === "pos") {
      for (const role of ["owner", "cashier"])
        if (!roleButtons.some((el) => (el.textContent || "").trim().toLowerCase() === role))
          out.push(`expected acting-role button "${role}" not visible`);
    }
    const targets = [...navButtons, ...roleButtons];
    // 016.2 regression: visible nav text must be contained in aria-label
    // (axe label-content-name-mismatch; Money "Ledger" vs "Transactions").
    for (const el of navButtons) {
      const aria = (el.getAttribute("aria-label") || "").trim();
      const vis = [...el.querySelectorAll("span")].filter(visible).map((x) => (x.textContent || "").trim()).filter(Boolean).pop() || "";
      if (aria && vis && !aria.toLowerCase().includes(vis.toLowerCase()))
        out.push(`label-content-name-mismatch: visible "${vis}" not in accessible name "${aria}"`);
    }
    for (const el of targets) {
      const name = (el.getAttribute("aria-label") || el.textContent || "").trim();
      const r = el.getBoundingClientRect();
      if (r.left < -1 || r.right > innerWidth + 1) out.push(`${name}: clipped horizontally`);
      if (el.scrollWidth > el.clientWidth + 1) out.push(`${name}: content wider than button (${el.scrollWidth}>${el.clientWidth})`);
      // Single-word visible label wrapping to 2+ lines = mid-word break.
      // Measure the TEXT range, not the element box: role buttons have no
      // label span and a 44px min-height touch target, so element height
      // (44px) vs line-height (~16px) false-positived every role button
      // (016.1 fix5). Range rects are grouped into visual lines by
      // vertical overlap (PM Fix5 refinement): multiple fragments on the
      // SAME line (nested spans, icon+text) are one line; only fragments
      // on distinct lines count as wrapping.
      const label = [...el.querySelectorAll("span")].filter(visible).pop() || el;
      const words = (label.textContent || "").trim().split(/\s+/).filter(Boolean);
      if (words.length === 1) {
        const range = document.createRange();
        range.selectNodeContents(label);
        const rects = [...range.getClientRects()].filter((x) => x.width > 0 && x.height > 0)
          .sort((a, b) => a.top - b.top || a.left - b.left);
        const lines = [];
        for (const rect of rects) {
          const line = lines.find((l) =>
            rect.top < l.bottom - Math.min(rect.height, l.bottom - l.top) / 2 &&
            rect.bottom > l.top + Math.min(rect.height, l.bottom - l.top) / 2);
          if (line) { line.top = Math.min(line.top, rect.top); line.bottom = Math.max(line.bottom, rect.bottom); }
          else lines.push({ top: rect.top, bottom: rect.bottom });
        }
        if (lines.length > 1)
          out.push(`${name}: single word wrapped (${lines.length} text lines)`);
      }
      const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
      if (cy >= 0 && cy <= innerHeight) {
        const hit = document.elementFromPoint(cx, cy);
        if (hit && hit !== el && !el.contains(hit)) out.push(`${name}: obscured by ${hit.tagName}`);
      }
      if (r.height < 44) out.push(`${name}: touch target ${Math.round(r.height)}px < 44`);
    }
    return out;
  }, { key: app.key, primary: app.primary });
  check(`visual-wrap-${app.key}-${vp.id}-${theme}`, issues.length ? "FAIL" : "PASS",
    issues.length ? issues.join("; ") : `nav/role labels unbroken, unclipped, unobscured at ${vp.width}px ${theme}`);
  if (issues.length) register.failures.push(`visual ${app.key} ${vp.id}/${theme}: ${issues.join("; ")}`);
}

async function newPage(browser, vp, theme, touch = false) {
  const context = await browser.newContext({
    viewport: { width: vp.width, height: vp.height },
    colorScheme: theme, hasTouch: touch, isMobile: touch,
    reducedMotion: "reduce",
  });
  await context.addInitScript((t) => { try { localStorage.setItem("orbis-theme", t); } catch {} }, theme);
  return { context, page: await context.newPage() };
}

const browser = await chromium.launch();
try {
  for (const app of APPS) {
    // Auth gate capture (before demo entry), desktop + mobile, light.
    for (const vp of [VIEWPORTS[6], VIEWPORTS[2]]) {
      const { context, page } = await newPage(browser, vp, "light");
      await page.goto(app.url + "/", { waitUntil: "domcontentloaded" });
      await page.getByRole("button", { name: "Enter demo workspace" })
        .or(page.getByRole("navigation", { name: "Main" })).first()
        .waitFor({ state: "visible", timeout: 30_000 }).catch(() => {});
      await shot(page, app, "Authentication", vp, "light");
      await context.close();
    }

    // All views, desktop light + axe per view (ORB-067/071).
    {
      const vp = VIEWPORTS[6];
      const { context, page } = await newPage(browser, vp, "light");
      await enterDemo(page, app);
      for (const view of app.views) {
        try {
          await navTo(page, view);
          await page.waitForTimeout(400);
          await shot(page, app, view, vp, "light");
          await axeScan(page, app, view, vp, "light");
        } catch (e) { register.failures.push(`${app.key}/${view} desktop: ${e.message}`); }
      }
      await context.close();
    }

    // Primary view: every viewport x both themes + axe dark/mobile.
    for (const vp of VIEWPORTS) {
      for (const theme of ["light", "dark"]) {
        const { context, page } = await newPage(browser, vp, theme);
        try {
          await enterDemo(page, app);
          await navTo(page, app.primary);
          await page.waitForTimeout(400);
          await shot(page, app, app.primary, vp, theme);
          await visualChecks(page, app, vp, theme);
          if (theme === "dark" || vp.id === "390") await axeScan(page, app, app.primary, vp, theme);
        } catch (e) { register.failures.push(`${app.key}/${app.primary} ${vp.id}/${theme}: ${e.message}`); }
        await context.close();
      }
    }

    // Touch emulation (ORB-058/066): tap primary nav + (POS) product tile.
    {
      const vp = VIEWPORTS[2];
      const { context, page } = await newPage(browser, vp, "light", true);
      try {
        await enterDemo(page, app);
        const nav = page.getByRole("navigation", { name: "Main" });
        const target = nav.locator(`button[data-nav-label="${app.views[1] || app.primary}"]`);
        if (await target.isVisible().catch(() => false)) {
          await target.tap();
          await page.waitForTimeout(400);
          const current = await target.getAttribute("aria-current");
          check(`touch-nav-${app.key}`, current === "page" ? "PASS" : "FAIL",
            `tap "${app.views[1]}" at 390px touch emulation; aria-current=${current}`);
        } else check(`touch-nav-${app.key}`, "BLOCKED", "second nav item not visible at 390px (behind More)");
        if (app.key === "pos") {
          await navTo(page, "Checkout");
          const tile = page.getByRole("button", { name: /^Cappuccino / }).first();
          await tile.tap();
          await page.waitForTimeout(400);
          const inCart = await page.getByLabel("Increase Cappuccino").isVisible().catch(() => false);
          check("touch-pos-add-to-cart", inCart ? "PASS" : "FAIL", "tap Cappuccino tile; quantity control visible=" + inCart);
          await shot(page, app, "Checkout populated (touch)", vp, "light");
        }
      } catch (e) { check(`touch-${app.key}`, "FAIL", e.message); }
      await context.close();
    }

    // PWA manifest + service worker lifecycle (ORB-061/073), production build.
    // Enter demo first (Shell mounts), then bounded-wait for registration to
    // activate, reload for controller, and check the offline shell. A null
    // registration after the wait is a FAIL, not BLOCKED.
    {
      const { context, page } = await newPage(browser, VIEWPORTS[6], "light");
      try {
        await enterDemo(page, app);
        const pwa = await page.evaluate(async () => {
          const link = document.querySelector('link[rel="manifest"]');
          const manifest = link ? await (await fetch(link.href)).json().catch(() => null) : null;
          let reg = null, error = null;
          if ("serviceWorker" in navigator) {
            try {
              reg = await navigator.serviceWorker.ready;
            } catch (e) { error = String(e); }
          }
          return { manifest, error,
            swScope: reg?.scope || null,
            swState: reg?.active?.state || reg?.installing?.state || reg?.waiting?.state || null,
            scriptURL: reg?.active?.scriptURL || reg?.installing?.scriptURL || null };
        });
        const icons = (pwa.manifest?.icons || []).map((i) => `${i.sizes}:${i.purpose || "any"}`);
        const ok = pwa.manifest && icons.some((i) => i.startsWith("192")) &&
          icons.some((i) => i.startsWith("512")) && icons.some((i) => i.includes("maskable"));
        check(`pwa-manifest-${app.key}`, ok ? "PASS" : "FAIL",
          `name=${pwa.manifest?.name} display=${pwa.manifest?.display} icons=${icons.join(",")}`);
        await page.reload({ waitUntil: "domcontentloaded" });
        const controlled = await page.waitForFunction(
          () => !!navigator.serviceWorker?.controller, null, { timeout: 15_000 }
        ).then(() => true).catch(() => false);
        check(`pwa-sw-${app.key}`, pwa.swScope && controlled ? "PASS" : "FAIL",
          `scope=${pwa.swScope} state=${pwa.swState} script=${pwa.scriptURL} controllerAfterReload=${controlled} error=${pwa.error}`);
        // Offline shell: navigation falls back to precached static shell only.
        await context.setOffline(true);
        await page.reload({ waitUntil: "domcontentloaded" }).catch(() => {});
        await page.waitForTimeout(1_000);
        const offlineText = await page.locator("body").innerText().catch(() => "");
        check(`pwa-offline-shell-${app.key}`, offlineText.includes("ORBIS") ? "PASS" : "FAIL",
          `offline reload rendered shell=${offlineText.includes("ORBIS")} (static shell only, no financial data cached)`);
        await context.setOffline(false);
      } catch (e) { check(`pwa-${app.key}`, "FAIL", e.message); }
      await context.close();
    }

    // Demo session: sign out, browser back must not restore protected nav.
    {
      const { context, page } = await newPage(browser, VIEWPORTS[6], "light");
      try {
        await enterDemo(page, app);
        await page.getByRole("button", { name: "Sign out" }).click();
        await page.waitForTimeout(500);
        await page.goBack().catch(() => {});
        await page.waitForTimeout(500);
        const navVisible = await page.getByRole("navigation", { name: "Main" }).isVisible().catch(() => false);
        check(`signout-back-${app.key}`, navVisible ? "FAIL" : "PASS",
          `protected nav visible after sign-out + back = ${navVisible} (demo mode)`);
      } catch (e) { check(`signout-back-${app.key}`, "FAIL", e.message); }
      await context.close();
    }
  }

  // POS counter: populated cart at 1024x768, complete sale, orders (ORB-038/068).
  {
    const app = APPS[1]; const vp = VIEWPORTS[5];
    const { context, page } = await newPage(browser, vp, "light");
    try {
      await enterDemo(page, app);
      await navTo(page, "Checkout");
      for (const product of ["Cappuccino", "Cappuccino", "Espresso"]) {
        await page.getByRole("button", { name: new RegExp(`^${product} `) }).first().click();
        await page.waitForTimeout(200);
      }
      const payable = await page.getByText("Total payable", { exact: true }).isVisible().catch(() => false);
      const complete = page.getByRole("button", { name: "Complete sale" });
      const box = await complete.boundingBox().catch(() => null);
      const inViewport = !!box && box.y + box.height <= vp.height && box.y >= 0;
      check("pos-counter-1024x768", payable && inViewport ? "PASS" : "FAIL",
        `Total payable visible=${payable}; Complete sale in viewport=${inViewport} (y=${box?.y})`);
      await shot(page, app, "Checkout populated counter", vp, "light");
      await complete.click();
      await page.waitForTimeout(800);
      await navTo(page, "Orders & Invoices");
      await page.waitForTimeout(400);
      await shot(page, app, "Orders after completed sale", vp, "light");
    } catch (e) { check("pos-counter-1024x768", "FAIL", e.message); }
    await context.close();
  }
} finally {
  await browser.close();
}

{
  // 016.2 evidence-register correction: credit populated POS captures that
  // already exist in this run instead of listing checkout as missing.
  const views = register.screenshots.filter((x) => x.app === "pos").map((x) => `${x.view} ${x.viewport}/${x.theme}`);
  const credited = ["Checkout populated (touch) 390/light", "Checkout populated counter 1024x768/light", "Orders after completed sale 1024x768/light"]
    .filter((v) => views.includes(v));
  check("screenshot-coverage-pos-populated", credited.length === 3 ? "PASS" : "FAIL",
    `credited existing captures: ${credited.join("; ") || "none"} (populated checkout mobile 390 + desktop/counter 1024x768, completed-sale orders)`);
}
check("portfolio-captures-orb125", "DEFERRED",
  "Credited above: populated POS checkout (mobile touch 390 + counter 1024x768) and orders after completed sale. Still missing: invoice detail/PDF, refund, credit note, procurement, recipe costing, supplier ageing, One cashier-restriction, secondary-view mobile/dark portfolio captures (ORB-125).");
check("auth-expired-network", "BLOCKED",
  "Demo-mode run has no Supabase session; expired-session/network-recovery evidence belongs to the e2e-auth CI job with fictional identities. Not faked here.");
check("physical-device-pwa", "DEFERRED", "Install on Android/iOS hardware is a manual release gate; CI covers manifest/SW only.");

await mkdir(OUT, { recursive: true });
await writeFile(path.join(OUT, "register.json"), JSON.stringify(register, null, 2));
const axeTotals = register.axe.reduce((a, s) => {
  for (const k of Object.keys(a)) a[k] += s.counts[k]; return a;
}, { critical: 0, serious: 0, moderate: 0, minor: 0 });
const md = [
  `# ORBIS browser verification register`, ``,
  `- Source SHA: \`${SHA}\``, `- Generated: ${register.generatedAt}`, `- Mode: ${register.mode}`,
  `- Screenshots: ${register.screenshots.length} (see screenshots/, index.html)`,
  `- Axe scans: ${register.axe.length}; violation totals by impact: ${JSON.stringify(axeTotals)}`,
  `- Failures: ${register.failures.length}`, ``,
  `## Checks`, ...register.checks.map((c) => `- **${c.status}** ${c.id} — ${c.detail}`), ``,
  `## Failures`, ...(register.failures.length ? register.failures.map((f) => `- ${f}`) : ["- none"]), ``,
  `Axe detail per scan is in register.json. Automated scans do not establish WCAG compliance.`,
].join("\n");
await writeFile(path.join(OUT, "register.md"), md);
const gallery = `<!doctype html><meta charset="utf-8"><title>ORBIS verification ${SHA.slice(0, 7)}</title>
<style>body{font-family:system-ui;background:#0C1A24;color:#F7F4EE}figure{display:inline-block;margin:8px;vertical-align:top}
img{max-width:420px;border:1px solid #445}figcaption{font-size:12px;max-width:420px}</style>
<h1>ORBIS verification — ${SHA}</h1><p>${register.screenshots.length} screenshots, demo fictional data.</p>` +
  register.screenshots.map((s) =>
    `<figure><img loading="lazy" src="screenshots/${s.file}"><figcaption>${s.app} · ${s.view} · ${s.viewport} · ${s.theme} · overflow ${s.overflowPx}px</figcaption></figure>`).join("\n");
await writeFile(path.join(OUT, "index.html"), gallery);
console.log(md);
if (register.failures.length) process.exit(1);
