#!/usr/bin/env node
// Read-only UI audit of the NEXORA console.
//
// Signs in through the real /auth form (unless --skip-login), visits every page listed in the
// Console navigation (src/components/nexora/nav.ts) plus any authenticated route file that the navigation does not link to,
// and records what each page actually renders. It only navigates: the one form it submits is
// sign-in, and the only control it clicks is the mobile "Toggle navigation" button.
//
// Usage:
//   E2E_EMAIL=... E2E_PASSWORD=... node scripts/ui-audit.mjs --base-url https://host
//   node scripts/ui-audit.mjs --base-url http://127.0.0.1:8787 --skip-login
//
// Options:
//   --base-url <url>   Target origin (or env NEXORA_BASE_URL).
//   --out <dir>        Output directory (default: ui-audit).
//   --skip-login       Audit public pages and check that authenticated routes redirect to /auth.
//   --timeout <ms>     Per-page network-idle timeout (default: 20000).
//
// Playwright is resolved with require(), so NODE_PATH can point at a temporary install.

import { createRequire } from "node:module";
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DESKTOP = { width: 1440, height: 900 };
const MOBILE = { width: 390, height: 844 };

// Text rendered by the router's root errorComponent (src/routes/__root.tsx) and the
// server-side fallback page (src/lib/error-page.ts).
const ERROR_BOUNDARY_PATTERNS = [/This page didn't load/i, /Something went wrong on our end/i];
// Root notFoundComponent and the authenticated layout's workspace failure screen.
const NOT_FOUND_PATTERN = /Page not found/i;
const WORKSPACE_FAILURE_PATTERN = /Workspace initialization failed/i;
const WORKSPACE_PENDING_PATTERN = /Initializing your workspace/i;

const PLACEHOLDER_PATTERNS = [
  /coming soon/i,
  /not implemented/i,
  /\bplaceholder\b/i,
  /\bTODO\b/,
  /lorem ipsum/i,
  /\bNOT_CONFIGURED\b/,
  // primitives.tsx NotConfigured default note and module.$slug.tsx unknown-slug subtitle.
  /no backend enforcement wired up/i,
  /Unknown module\./,
];

const EMPTY_STATE_PATTERNS = [
  /\bno [a-z ]{0,40}\byet\b(?!\?)\.?/i,
  /\bno (records|results|data|items) (found|available)\b/i,
  /\bnothing (here|to show)\b/i,
];

// Requests whose failure is expected and says nothing about the page itself.
const BENIGN_FAILURES = [
  { why: "favicon", test: (url) => /\/favicon\.ico(\?|$)/.test(url) },
  {
    why: "aborted by navigation",
    test: (_url, errorText) => errorText === "net::ERR_ABORTED",
  },
  { why: "analytics beacon", test: (url) => /cloudflareinsights\.com|\/cdn-cgi\/rum/.test(url) },
];

function parseArgs(argv) {
  const args = { out: "ui-audit", skipLogin: false, timeout: 20_000, baseUrl: "" };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--skip-login") args.skipLogin = true;
    else if (arg === "--base-url") args.baseUrl = argv[++i] ?? "";
    else if (arg === "--out") args.out = argv[++i] ?? args.out;
    else if (arg === "--timeout") args.timeout = Number(argv[++i]) || args.timeout;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  args.baseUrl = (args.baseUrl || process.env.NEXORA_BASE_URL || "").trim().replace(/\/+$/, "");
  if (!args.baseUrl) throw new Error("--base-url (or NEXORA_BASE_URL) is required.");
  if (!/^https?:\/\//.test(args.baseUrl)) args.baseUrl = `https://${args.baseUrl}`;
  return args;
}

// ---------------------------------------------------------------------------------------------
// Route discovery
// ---------------------------------------------------------------------------------------------

export function parseNav(source) {
  // src/components/nexora/nav.ts declares one grouped list: NAV_GROUPS = [{ group, items: [{ label, to }] }].
  const block = source.match(/const NAV_GROUPS[^=]*=\s*\[([\s\S]*?)\n\];/);
  if (!block) throw new Error("NAV_GROUPS not found in src/components/nexora/nav.ts");
  const items = [];
  let group = null;
  const pattern =
    /group:\s*"([^"]+)"|label:\s*"([^"]+)",\s*to:\s*"([^"]+)"(?:,\s*also:\s*\[([^\]]*)\])?/g;
  for (const m of block[1].matchAll(pattern)) {
    if (m[1]) group = m[1];
    else if (group) {
      const also = [...(m[4] ?? "").matchAll(/"([^"]+)"/g)].map((a) => a[1]);
      items.push({ group, label: m[2], to: m[3], also });
    } else throw new Error(`Nav item "${m[2]}" is outside a group`);
  }
  if (items.length === 0) throw new Error("NAV_GROUPS has no items");
  return items;
}

function fileToPath(file) {
  const name = file.replace(/\.tsx$/, "");
  if (name === "index") return "/";
  return `/${name.split(".").join("/")}`;
}

export function discoverRoutes(root = ROOT) {
  const nav = parseNav(readFileSync(path.join(root, "src/components/nexora/nav.ts"), "utf8"));
  const authDir = path.join(root, "src/routes/_authenticated");
  const authFiles = readdirSync(authDir).filter((f) => f.endsWith(".tsx") && f !== "route.tsx");
  const authPaths = authFiles.filter((f) => !f.includes("$")).map(fileToPath);
  const dynamic = authFiles.filter((f) => f.includes("$")).map(fileToPath);

  const seen = new Set();
  const authenticated = [];
  const add = (entry) => {
    if (seen.has(entry.path)) return;
    seen.add(entry.path);
    authenticated.push(entry);
  };
  add({ path: "/overview", label: "Overview", group: "Monitor", kind: "nav" });
  for (const item of nav) {
    add({ path: item.to, label: item.label, group: item.group, kind: "nav" });
  }
  // Routes folded into a nav section (tabs or legacy redirects) must keep working.
  for (const item of nav) {
    for (const p of item.also)
      add({ path: p, label: `${item.label} (${p})`, group: "Section", kind: "alias" });
  }

  for (const p of authPaths.sort()) {
    add({ path: p, label: p, group: "Unlinked", kind: "unlinked" });
  }
  // A nav link is dead when no route file serves it. Dynamic routes are matched by prefix.
  for (const entry of authenticated) {
    const servedStatic = authPaths.includes(entry.path);
    const servedDynamic = dynamic.some((d) => {
      const prefix = d.split("/$")[0];
      return (
        entry.path.startsWith(`${prefix}/`) && !entry.path.slice(prefix.length + 1).includes("/")
      );
    });
    entry.routeFile = servedStatic || servedDynamic;
    entry.genericModule = entry.path.startsWith("/module/");
  }

  const publicFiles = readdirSync(path.join(root, "src/routes")).filter(
    (f) => f.endsWith(".tsx") && !f.startsWith("__") && !f.includes("$"),
  );
  const pub = publicFiles
    .map(fileToPath)
    .sort()
    .map((p) => ({ path: p, label: p, group: "Public", kind: "public", routeFile: true }));

  return { authenticated, public: pub, dynamic };
}

// ---------------------------------------------------------------------------------------------
// Page inspection
// ---------------------------------------------------------------------------------------------

function slugFor(route) {
  const s = route.replace(/^\/+|\/+$/g, "").replace(/[^a-zA-Z0-9]+/g, "-");
  return s || "root";
}

function makeRedactor(secrets) {
  const values = secrets.filter((v) => typeof v === "string" && v.length > 0);
  return (text) => {
    let out = String(text ?? "");
    for (const v of values) out = out.split(v).join("[redacted]");
    return out;
  };
}

function trim(text, max = 300) {
  const s = String(text ?? "")
    .replace(/\s+/g, " ")
    .trim();
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

function attachCollectors(page, base) {
  const state = { console: [], pageErrors: [], failed: [], benign: [] };
  const sameOriginOrApi = (url) => url.startsWith(base) || /supabase\.(co|in)\//.test(url);
  page.on("console", (msg) => {
    if (msg.type() === "error") state.console.push(trim(msg.text()));
  });
  page.on("pageerror", (err) => state.pageErrors.push(trim(err?.message ?? err)));
  page.on("response", (res) => {
    if (res.status() < 400) return;
    const url = res.url();
    const benign = BENIGN_FAILURES.find((b) => b.test(url, ""));
    const entry = { url: trim(url, 200), status: res.status(), method: res.request().method() };
    if (benign) state.benign.push({ ...entry, why: benign.why });
    else state.failed.push({ ...entry, firstParty: sameOriginOrApi(url) });
  });
  page.on("requestfailed", (req) => {
    const url = req.url();
    const errorText = req.failure()?.errorText ?? "failed";
    const benign = BENIGN_FAILURES.find((b) => b.test(url, errorText));
    const entry = { url: trim(url, 200), status: errorText, method: req.method() };
    if (benign) state.benign.push({ ...entry, why: benign.why });
    else state.failed.push({ ...entry, firstParty: sameOriginOrApi(url) });
  });
  return {
    reset() {
      state.console = [];
      state.pageErrors = [];
      state.failed = [];
      state.benign = [];
    },
    snapshot() {
      return {
        console: [...state.console],
        pageErrors: [...state.pageErrors],
        failed: [...state.failed],
        benign: [...state.benign],
      };
    },
  };
}

async function settle(page, timeout) {
  // The authenticated layout first renders a workspace-initialising screen and module pages
  // render "Loading…" while their query is pending. Wait (bounded) for those to clear.
  const deadline = Date.now() + Math.min(timeout, 15_000);
  while (Date.now() < deadline) {
    const busy = await page
      .evaluate(() => {
        const text = document.body?.innerText ?? "";
        return /Initializing your workspace/i.test(text) || /^\s*Loading…\s*$/m.test(text);
      })
      .catch(() => false);
    if (!busy) return;
    await page.waitForTimeout(250);
  }
}

async function inspect(page) {
  return page.evaluate(() => {
    const text = document.body?.innerText ?? "";
    const h1 = document.querySelector("main h1") ?? document.querySelector("h1");
    const alerts = [...document.querySelectorAll('[role="alert"]')]
      .map((n) => n.textContent?.trim() ?? "")
      .filter(Boolean);
    const emptyHeadings = [...document.querySelectorAll(".panel.grid-lines h3")]
      .map((n) => n.textContent?.trim() ?? "")
      .filter(Boolean);
    return {
      text,
      h1: (h1 instanceof HTMLElement ? h1.innerText : "").trim(),
      title: document.title,
      alerts,
      emptyHeadings,
    };
  });
}

function findAll(patterns, text) {
  const hits = [];
  for (const re of patterns) {
    const m = text.match(re);
    if (m) hits.push(m[0]);
  }
  return [...new Set(hits)];
}

function emptyStates(text, headings) {
  const lines = text.split("\n").map((l) => l.trim());
  const hits = lines.filter(
    (l) => l.length <= 160 && EMPTY_STATE_PATTERNS.some((re) => re.test(l)),
  );
  return [...new Set([...headings, ...hits])].slice(0, 8);
}

async function auditRoute(page, collectors, entry, opts) {
  const url = `${opts.base}${entry.path}`;
  collectors.reset();
  const started = Date.now();
  let response = null;
  let navigationError = null;
  let networkIdle = true;
  try {
    response = await page.goto(url, { waitUntil: "networkidle", timeout: opts.timeout });
  } catch (err) {
    networkIdle = false;
    navigationError = trim(err?.message ?? err, 200);
    // A long-polling request can keep the network busy; keep whatever rendered.
    if (/Timeout/i.test(navigationError)) navigationError = null;
  }
  await settle(page, opts.timeout);
  const loadMs = Date.now() - started;

  const shot = path.join("screens", `${entry.slug}.png`);
  let screenshotError = null;
  try {
    await page.screenshot({
      path: path.join(opts.out, shot),
      fullPage: true,
      mask: opts.maskText ? [page.getByText(opts.maskText, { exact: false })] : [],
      timeout: 30_000,
    });
  } catch (err) {
    screenshotError = trim(err?.message ?? err, 200);
  }

  const dom = await inspect(page).catch(() => ({
    text: "",
    h1: "",
    title: "",
    alerts: [],
    emptyHeadings: [],
  }));
  const signals = collectors.snapshot();
  const finalUrl = page.url();
  const finalPath = (() => {
    try {
      const u = new URL(finalUrl);
      return u.pathname.replace(/\/+$/, "") || "/";
    } catch {
      return finalUrl;
    }
  })();

  const r = opts.redact;
  const result = {
    route: entry.path,
    label: entry.label,
    group: entry.group,
    kind: entry.kind,
    routeFile: entry.routeFile,
    genericModule: Boolean(entry.genericModule),
    finalUrl: r(finalUrl),
    redirected: finalPath !== entry.path,
    httpStatus: response ? response.status() : null,
    title: r(trim(dom.h1 || dom.title, 120)),
    documentTitle: r(trim(dom.title, 120)),
    loadMs,
    networkIdle,
    navigationError: navigationError && r(navigationError),
    consoleErrors: signals.console.map(r),
    pageErrors: signals.pageErrors.map(r),
    failedRequests: signals.failed.map((f) => ({ ...f, url: r(f.url) })),
    benignFailures: signals.benign.map((f) => ({ ...f, url: r(f.url) })),
    errorBoundary: findAll(ERROR_BOUNDARY_PATTERNS, dom.text),
    notFound: NOT_FOUND_PATTERN.test(dom.text),
    workspaceFailure: WORKSPACE_FAILURE_PATTERN.test(dom.text),
    stillInitializing: WORKSPACE_PENDING_PATTERN.test(dom.text),
    alerts: dom.alerts.map((a) => r(trim(a, 200))),
    placeholders: findAll(PLACEHOLDER_PATTERNS, dom.text),
    emptyStates: emptyStates(dom.text, dom.emptyHeadings).map(r),
    screenshot: screenshotError ? null : shot,
    screenshotError,
  };
  result.status = classify(result, opts);
  result.issues = issuesFor(result, opts);
  return result;
}

function classify(p, opts) {
  if (opts.expectAuthRedirect && p.kind !== "public") {
    // Unauthenticated run: a protected route must end on /auth.
    return new URL(p.finalUrl).pathname === "/auth" ? "REDIRECT" : "ERROR";
  }
  if (
    p.pageErrors.length ||
    p.errorBoundary.length ||
    p.notFound ||
    p.workspaceFailure ||
    p.navigationError ||
    (p.httpStatus !== null && p.httpStatus >= 400)
  ) {
    return "ERROR";
  }
  if (p.redirected) return "REDIRECT";
  if (p.placeholders.length) return "PLACEHOLDER";
  return "OK";
}

function issuesFor(p, opts) {
  const issues = [];
  if (opts.expectAuthRedirect && p.kind !== "public") {
    const final = new URL(p.finalUrl);
    const ok = final.pathname === "/auth";
    issues.push(
      ok
        ? `redirects to ${decodeURIComponent(final.pathname + final.search)} (expected, not signed in)`
        : "NOT redirected to /auth",
    );
  } else if (p.redirected) {
    issues.push(`redirected to ${new URL(p.finalUrl).pathname}`);
  }
  if (p.kind === "unlinked") issues.push("unlinked (not in navigation)");
  if (p.routeFile === false) issues.push("no route file serves this nav link");
  if (p.httpStatus !== null && p.httpStatus >= 400) issues.push(`HTTP ${p.httpStatus}`);
  if (p.navigationError) issues.push(`navigation failed: ${p.navigationError}`);
  if (p.pageErrors.length) issues.push(`${p.pageErrors.length} uncaught exception(s)`);
  if (p.errorBoundary.length) issues.push("error boundary shown");
  if (p.notFound) issues.push("404 page");
  if (p.workspaceFailure) issues.push("workspace initialization failed");
  if (p.stillInitializing) issues.push("still initializing workspace");
  if (p.alerts.length) issues.push(`alert: ${trim(p.alerts[0], 80)}`);
  if (p.placeholders.length) issues.push(`placeholder: ${p.placeholders.join(", ")}`);
  if (p.genericModule) issues.push("generic module template");
  if (p.consoleErrors.length) issues.push(`${p.consoleErrors.length} console error(s)`);
  if (p.failedRequests.length) issues.push(`${p.failedRequests.length} failed request(s)`);
  if (!p.networkIdle) issues.push("network not idle within timeout");
  if (p.emptyStates.length) issues.push(`empty: ${trim(p.emptyStates[0], 60)}`);
  if (p.screenshotError) issues.push("screenshot failed");
  return issues;
}

// ---------------------------------------------------------------------------------------------
// Sign-in and mobile captures
// ---------------------------------------------------------------------------------------------

async function signIn(page, opts, email, password) {
  await page.goto(`${opts.base}/auth`, { waitUntil: "networkidle", timeout: opts.timeout });
  await page.locator("#email").fill(email);
  await page.locator("#password").fill(password);
  await Promise.all([
    page
      .waitForURL((u) => new URL(u).pathname !== "/auth", { timeout: opts.timeout })
      .catch(() => null),
    page.locator('form button[type="submit"]').click(),
  ]);
  if (new URL(page.url()).pathname === "/auth") {
    const alert = await page
      .locator('[role="alert"]')
      .first()
      .textContent({ timeout: 5_000 })
      .catch(() => null);
    return { ok: false, error: opts.redact(trim(alert || "Still on /auth after submitting.")) };
  }
  // Wait for the console shell (the mobile/desktop nav toggle lives in the AppShell header).
  try {
    await page.waitForLoadState("networkidle", { timeout: opts.timeout }).catch(() => null);
    await settle(page, opts.timeout);
    const text = (await page.locator("body").innerText()).trim();
    if (WORKSPACE_FAILURE_PATTERN.test(text)) {
      return { ok: false, error: "Signed in, but 'Workspace initialization failed' was shown." };
    }
    await page.locator('button[aria-label="Toggle navigation"]').waitFor({
      state: "attached",
      timeout: opts.timeout,
    });
  } catch (err) {
    return { ok: false, error: opts.redact(trim(`Console did not load: ${err?.message ?? err}`)) };
  }
  return { ok: true, landedOn: new URL(page.url()).pathname };
}

async function mobileCaptures(browser, storageState, opts) {
  const out = [];
  const context = await browser.newContext({
    viewport: MOBILE,
    isMobile: true,
    hasTouch: true,
    deviceScaleFactor: 2,
    storageState,
  });
  const page = await context.newPage();
  const mask = () => (opts.maskText ? [page.getByText(opts.maskText, { exact: false })] : []);
  try {
    await page
      .goto(`${opts.base}/overview`, { waitUntil: "networkidle", timeout: opts.timeout })
      .catch(() => null);
    await settle(page, opts.timeout);
    await page.screenshot({
      path: path.join(opts.out, "screens/mobile-overview.png"),
      mask: mask(),
    });
    out.push({
      name: "mobile-overview",
      screenshot: "screens/mobile-overview.png",
      finalUrl: opts.redact(page.url()),
    });
    const toggle = page.locator('button[aria-label="Toggle navigation"]');
    if (await toggle.isVisible().catch(() => false)) {
      // Opening the drawer only changes local React state; nothing is sent to the server.
      await toggle.click();
      await page.locator("aside nav").waitFor({ state: "visible", timeout: 5_000 });
      await page.screenshot({
        path: path.join(opts.out, "screens/mobile-sidebar.png"),
        mask: mask(),
      });
      out.push({ name: "mobile-sidebar", screenshot: "screens/mobile-sidebar.png" });
    } else {
      out.push({
        name: "mobile-sidebar",
        screenshot: null,
        note: "Navigation toggle not visible (not signed in or console not rendered).",
      });
    }
  } catch (err) {
    out.push({ name: "mobile", error: opts.redact(trim(err?.message ?? err)) });
  } finally {
    await context.close();
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Reports
// ---------------------------------------------------------------------------------------------

function mdCell(text) {
  return String(text ?? "")
    .replace(/\\/g, "\\\\")
    .replace(/\|/g, "\\|")
    .replace(/\n/g, " ");
}

function renderMarkdown(report) {
  const lines = [];
  lines.push("# NEXORA UI audit");
  lines.push("");
  lines.push(`- Target: ${report.baseUrl}`);
  lines.push(`- Mode: ${report.mode}`);
  lines.push(`- Generated: ${report.generatedAt}`);
  lines.push(
    `- Sign-in: ${report.signIn.status}${report.signIn.error ? ` — ${report.signIn.error}` : ""}`,
  );
  const c = report.counts;
  lines.push(
    `- Pages: ${report.pages.length} (OK ${c.OK}, ERROR ${c.ERROR}, PLACEHOLDER ${c.PLACEHOLDER}, REDIRECT ${c.REDIRECT})`,
  );
  lines.push(`- Result: ${report.exitCode === 0 ? "PASS" : "FAIL"}`);
  lines.push("");
  lines.push("| Route | Title | Status | Key issues | Load ms |");
  lines.push("| --- | --- | --- | --- | ---: |");
  for (const p of report.pages) {
    lines.push(
      `| \`${mdCell(p.route)}\` | ${mdCell(p.title)} | ${p.status} | ${mdCell(p.issues.join("; ") || "—")} | ${p.loadMs} |`,
    );
  }
  if (report.mobile.length) {
    lines.push("");
    lines.push("## Mobile (390x844)");
    lines.push("");
    for (const m of report.mobile) {
      lines.push(
        `- ${m.name}: ${m.screenshot ?? "not captured"}${m.note ? ` — ${m.note}` : ""}${m.error ? ` — ${m.error}` : ""}`,
      );
    }
  }
  lines.push("");
  lines.push("Screenshots are in `screens/`; full detail per page is in `report.json`.");
  lines.push("");
  return lines.join("\n");
}

// ---------------------------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------------------------

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const email = process.env.E2E_EMAIL ?? "";
  const password = process.env.E2E_PASSWORD ?? "";
  if (!args.skipLogin && (!email || !password)) {
    console.error("E2E_EMAIL and E2E_PASSWORD are required unless --skip-login is given.");
    process.exit(2);
  }

  const require = createRequire(import.meta.url);
  const { chromium } = require("playwright");

  const out = path.resolve(args.out);
  rmSync(out, { recursive: true, force: true });
  mkdirSync(path.join(out, "screens"), { recursive: true });

  const routes = discoverRoutes();
  const opts = {
    base: args.baseUrl,
    out,
    timeout: args.timeout,
    redact: makeRedactor(args.skipLogin ? [] : [email, password]),
    maskText: args.skipLogin ? null : email,
    expectAuthRedirect: args.skipLogin,
  };

  const entries = [...routes.public, ...routes.authenticated].map((e) => ({
    ...e,
    slug: slugFor(e.path),
  }));

  const browser = await chromium.launch();
  const context = await browser.newContext({ viewport: DESKTOP });
  const page = await context.newPage();
  const collectors = attachCollectors(page, args.baseUrl);

  const report = {
    baseUrl: args.baseUrl,
    mode: args.skipLogin ? "skip-login (unauthenticated)" : "signed-in",
    generatedAt: new Date().toISOString(),
    viewport: DESKTOP,
    signIn: { status: args.skipLogin ? "skipped" : "pending", error: null },
    routes: {
      nav: routes.authenticated.filter((r) => r.kind === "nav").map((r) => r.path),
      unlinked: routes.authenticated.filter((r) => r.kind === "unlinked").map((r) => r.path),
      public: routes.public.map((r) => r.path),
      dynamicRouteFiles: routes.dynamic,
    },
    pages: [],
    mobile: [],
    counts: { OK: 0, ERROR: 0, PLACEHOLDER: 0, REDIRECT: 0 },
    exitCode: 0,
  };

  let exitCode = 0;
  try {
    if (!args.skipLogin) {
      const result = await signIn(page, opts, email, password);
      if (!result.ok) {
        report.signIn = { status: "FAILED", error: result.error };
        exitCode = 1;
      } else {
        report.signIn = { status: "OK", error: null, landedOn: result.landedOn };
      }
    }

    if (exitCode === 0) {
      for (const entry of entries) {
        process.stdout.write(`audit ${entry.path} … `);
        const result = await auditRoute(page, collectors, entry, opts);
        report.pages.push(result);
        report.counts[result.status] += 1;
        console.log(`${result.status} (${result.loadMs} ms)`);
      }
      report.mobile = await mobileCaptures(browser, await context.storageState(), opts);

      const fatal = report.pages.filter(
        (p) =>
          p.pageErrors.length > 0 ||
          p.errorBoundary.length > 0 ||
          (opts.expectAuthRedirect && p.status === "ERROR"),
      );
      if (fatal.length) exitCode = 1;
    }
  } finally {
    await browser.close();
  }

  report.exitCode = exitCode;
  writeFileSync(path.join(out, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
  writeFileSync(path.join(out, "report.md"), renderMarkdown(report));
  console.log(`\nReport: ${path.join(out, "report.md")}`);
  if (report.signIn.status === "FAILED") console.error(`Sign-in failed: ${report.signIn.error}`);
  process.exit(exitCode);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err?.stack ?? err);
    process.exit(1);
  });
}
