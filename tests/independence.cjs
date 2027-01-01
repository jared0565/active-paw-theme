/* Independence run: does the live theme stay complete when PawScout is unreachable?
 *
 * Usage:
 *   node tests/independence.cjs [baseUrl]            worker domain + /apps/ proxy BLOCKED
 *   BLOCK=0 node tests/independence.cjs [baseUrl]    control run, nothing blocked
 *   PREVIEW_THEME_ID=<id> node tests/independence.cjs  run against an unpublished theme
 *                                                   (one visit with ?preview_theme_id= sets
 *                                                   Shopify's preview cookie for the context;
 *                                                   every page then asserts Shopify.theme.id)
 *   SPARSE_MARKET=AU node tests/independence.cjs     the market for the sparse-market pages and the
 *                                                   country switch (default US)
 *
 * Pass (blocked mode) = every page complete, no errors from the theme's own code,
 * no empty region, server-rendered defaults kept, checkout reachable. The affiliate
 * page is worker-rendered through the app proxy and is measured, not asserted.
 * Writes output/playwright/independence-<mode>.json and one screenshot per page.
 */
/* global document, window */
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');

const BASE = (process.argv[2] || 'https://activepaw.co.uk').replace(/\/$/, '');
const BLOCK = process.env.BLOCK !== '0';
const MODE = BLOCK ? 'blocked' : 'control';
const PREVIEW = process.env.PREVIEW_THEME_ID || '';
const OUT = path.join(__dirname, '..', 'output', 'playwright');
const WORKER_RE = /pawscout\.activepaw\.co\.uk|\/apps\//;
// Cloudflare Turnstile, the bot guard on the worker's affiliate form, probes every console
// method with "%c%d font-size:0;color:transparent NaN" (twice as an error). The lines come
// from Cloudflare's own script (channel round 245; measured 2026-09-20), so they are
// classified by where they were logged from, never by their text.
const TURNSTILE_RE = /^https:\/\/challenges\.cloudflare\.com\//;
// Shopify's own storefront scripts (analytics, the event reporter) are served under
// /cdn/shopifycloud/; the theme's files are under /cdn/shop/t/. When a test navigates away, a
// beacon of theirs that is still in flight logs "TypeError: Failed to fetch" with nothing in the
// text to tell it from theme code (CI run 35568115045, 2026-09-21), so these too are classified
// by where they were logged from.
const SHOPIFY_PLATFORM_SRC_RE = /\/cdn\/shopifycloud\//;
// The same telemetry also throws. When Shopify's metrics request to
// otlp-http-production.shopifysvc.com is refused (an intermittent CORS refusal, worker-blocked
// mode only, on 7 of 70 pages in the two runs of PR #33 on 2026-11-20), the bundles that send it
// leave "TypeError: Failed to fetch" uncaught. It arrives as a page error, not a console line.
// Reproduced by aborting that host (ABORT_SHOPIFY_TELEMETRY=1). Every frame was Shopify's own:
//   - the storefront's fetch wrapper under /cdn/shopifycloud/;
//   - the Shop bundle under cdn.shopify.com/shopifycloud/;
//   - the web pixels manager under /cdn/wpm/.
// Both Shopify fetch wrappers (wpm and the storefront listener) also top the stack of a THEME
// fetch, so a platform frame alone proves nothing. The theme runs from two places only:
//   - its files, under /cdn/shop/t/<id>/;
//   - inline scripts in the pages Liquid renders, whose frames carry the page's own address.
// So a page error is the theme's when any frame is one of those, and Shopify's when it has a
// Shopify frame and no theme frame. Frames with no address count for neither: "<anonymous>",
// and a bare name such as "event-observer-collector.js", seen once on 2026-11-20 and traced to no
// script. A stack with no frame at all stays a failure. Every page error's full stack is kept in
// the record (pageErrors), so the next unknown source explains itself (Entry 56).
// Controls: ABORT_SHOPIFY_TELEMETRY=1 must pass; INJECT_THEME_PAGE_ERRORS=1 must fail.
const SHOPIFY_PLATFORM_STACK_RE = /^https:\/\/(?:[^/]+\/cdn\/shopifycloud\/|cdn\.shopify\.com\/shopifycloud\/|[^/]+\/cdn\/wpm\/)/;
const THEME_ASSET_RE = /\/cdn\/shop\/t\/\d+\/|\/s\/files\/.+\/t\/\d+\/assets\//;
const STORE_ORIGIN = new URL(BASE).origin;
const stackFrames = (e) => String((e && e.stack) || '').split('\n').map((l) => l.trim()).filter((l) => l.startsWith('at '));
const frameUrl = (f) => { const m = f.match(/https?:\/\/[^\s)]+/); return m ? m[0].replace(/(?::\d+){1,2}$/, '') : ''; };
const isPlatformFrame = (f) => SHOPIFY_PLATFORM_STACK_RE.test(frameUrl(f));
const isThemeFrame = (f) => {
  const u = frameUrl(f);
  if (!u) return false;
  if (THEME_ASSET_RE.test(u)) return true;
  try {
    const p = new URL(u);
    return (p.origin === STORE_ORIGIN || p.hostname.endsWith('.myshopify.com')) && !p.pathname.startsWith('/cdn/');
  } catch { return false; }
};
const isPlatformStack = (e) => { const frames = stackFrames(e); return frames.some(isPlatformFrame) && !frames.some(isThemeFrame); };
// A market the worker keeps sparse on purpose (PRD T19): the home page must still look deliberate there.
const SPARSE_MARKET = process.env.SPARSE_MARKET || 'US';
const SETTLE_MS = 4500; // past the theme's 3 s feed cap
const THIN_TERMS = ['launcher', 'sisal', 'orthopedic', 'fountain', 'harness', 'scratcher'];
// The storefront has refused a single page load from the GitHub runner with 503 (issue #18: the
// cart on 2026-09-23 at 00:08Z, home at 11:40Z, /collections/all at 19:39Z), a different page
// each time while every other page passed, so one refusal failed six to nine checks at once. A
// theme change cannot do that to one page in one run, so a 5xx is asked for once more after a
// pause. The refusal is recorded with the headers that say who refused it, and a page that
// answers 5xx twice still fails every check as before.
const RETRY_PAUSE_MS = 15000;
const REFUSAL_HEADERS = ['server', 'cf-ray', 'cf-mitigated', 'cf-cache-status', 'retry-after', 'x-request-id', 'content-type'];

fs.mkdirSync(OUT, { recursive: true });

const results = { mode: MODE, base: BASE, preview: PREVIEW || null, at: new Date().toISOString(), retries: [], pages: [] };
let hardFailures = 0;

const check = (rec, name, ok, detail, hard = true) => {
  rec.checks.push({ name, ok: Boolean(ok), detail, hard });
  if (!ok && hard) hardFailures += 1;
};

// Background requests (`context.request`: the thin-term picker, the collection's product lookups,
// /pages/affiliates, the cart) are refused too. On 2026-10-01 Shopify's own limiter answered every
// product lookup from the owner's machine with 429 "local_rate_limited", retry-after 60 and an
// x-request-id (no cf-mitigated) while page loads passed, which failed the collection, picker,
// price and checkout checks at once. A refused background request waits what the server asks (at
// most 75 s) and is asked once more, and is recorded like a refused page load. The waits share one
// budget per run, so a bad day cannot run the job past its timeout; once it is spent, a refusal is
// recorded and not retried.
// A request that gets no answer at all (Playwright's 30 s timeout, a reset connection) is refused
// too. It used to throw past every caller and end the run with exit 2 and no report: on
// 2026-12-03 run 47107940366 lost its whole blocked mode to one product lookup that timed out
// (Entry 67). It is now recorded with status null and the error, and asked once more after
// RETRY_PAUSE_MS from the same budget. A second non-answer hands the caller NO_ANSWER, a stand-in
// whose status is null and whose body is empty, so the checks built on that request fail one by
// one and the run still finishes.
const REQUEST_PAUSE_CAP_MS = 75000;
let requestPauseBudgetMs = 150000;
// Controls (Entry 67): INJECT_REQUEST_TIMEOUT=once makes the run's first background request time
// out once, so its retry answers and the run must pass; =twice makes the retry time out too, so
// the run must finish with that request's checks failed and a report written, never exit 2.
let injectedTimeouts = { once: 1, twice: 2 }[process.env.INJECT_REQUEST_TIMEOUT] || 0;
function sendRequest(context, method, url, options) {
  if (injectedTimeouts > 0) {
    injectedTimeouts -= 1;
    const e = new Error(`apiRequestContext.${method}: Timeout 30000ms exceeded. (injected by INJECT_REQUEST_TIMEOUT)`);
    e.name = 'TimeoutError';
    return Promise.reject(e);
  }
  return context.request[method](url, options);
}
const NO_ANSWER = Object.freeze({
  ok: () => false,
  status: () => null,
  headers: () => ({}),
  text: async () => '',
  json: async () => null,
});
// Resolves to the response, or to { error } when the request got no answer.
const sendOrError = (context, method, url, options) =>
  sendRequest(context, method, url, options).catch((e) => ({ error: `${e.name || 'Error'}: ${String(e.message || e).split('\n')[0]}`.slice(0, 160) }));
async function backgroundRequest(context, label, method, url, options) {
  let r = await sendOrError(context, method, url, options);
  const status = r.error ? null : r.status();
  if (!r.error && status !== 429 && status < 500) return r;
  const h = r.error ? {} : r.headers();
  const after = Number(h['retry-after']);
  const pauseMs = Math.min(Number.isFinite(after) && after > 0 ? after * 1000 : RETRY_PAUSE_MS, REQUEST_PAUSE_CAP_MS);
  const refused = { page: `${label} (background request)`, url, status, at: new Date().toISOString(), pauseMs, headers: {}, retryStatus: null };
  if (r.error) refused.error = r.error;
  for (const k of REFUSAL_HEADERS) if (h[k]) refused.headers[k] = h[k].slice(0, 120);
  results.retries.push(refused);
  if (pauseMs > requestPauseBudgetMs) {
    refused.notRetried = `the run's pause budget has ${requestPauseBudgetMs / 1000} s left`;
    return r.error ? NO_ANSWER : r;
  }
  requestPauseBudgetMs -= pauseMs;
  await new Promise((resolve) => setTimeout(resolve, pauseMs));
  r = await sendOrError(context, method, url, options);
  if (r.error) {
    refused.retryError = r.error;
    return NO_ANSWER;
  }
  refused.retryStatus = r.status();
  return r;
}

const acceptCookies = async (page) => {
  await page.evaluate(() => {
    const btn = document.querySelector('#shopify-pc__banner__btn-accept');
    if (btn) btn.click();
  }).catch(() => {});
};

const mainHeight = (page) => page.evaluate(() => {
  const main = document.querySelector('#MainContent') || document.body;
  return Math.round(main.getBoundingClientRect().height);
});

const count = (page, sel) => page.locator(sel).count();
const text = (page, sel) => page.locator(sel).first().innerText().catch(() => '');

// The delivery promise is one snippet rendered by the announcement bar and the trust strip
// (PRD R8, R11): every copy on the page must read the same, and only a GB visitor may be
// told about UK delivery. textContent, because the marquee duplicates are not all on screen.
const deliveryPromise = async (page, rec) => {
  const promises = await page.locator('[data-delivery-promise]').evaluateAll((els) => els.map((e) => `${e.textContent.trim()} / ${(e.nextElementSibling ? e.nextElementSibling.textContent : '').trim()}`));
  const country = await page.evaluate(() => (window.Shopify && window.Shopify.country) || null).catch(() => null);
  const distinct = [...new Set(promises)];
  check(rec, 'announcement bar and trust strip give one delivery promise', promises.length >= 2 && distinct.length === 1, `${promises.length} copies: ${distinct.join(' | ') || 'none'}`);
  if (country === 'GB') check(rec, 'a GB visitor gets the UK delivery promise', /\bUK\b/.test(distinct[0] || ''), distinct[0] || 'none');
  else check(rec, `a ${country} visitor is never told about UK delivery`, distinct.length > 0 && !distinct.some((t) => /\bUK\b|United Kingdom/i.test(t)), distinct.join(' | ') || 'none');
};

// The footer's country selector is the one way a visitor leaves the GB market (the store has
// no market web presences), so it must be there and must show the market the page was rendered for.
const countrySelector = async (page, rec) => {
  const state = await page.evaluate(() => {
    const selects = [...document.querySelectorAll('[data-country-select]')];
    return { n: selects.length, value: selects[0] ? selects[0].value : null, options: selects[0] ? selects[0].options.length : 0, country: (window.Shopify && window.Shopify.country) || null };
  }).catch(() => ({ n: 0, value: null, options: 0, country: null }));
  check(rec, 'country selector shows the market the page was rendered for', state.n === 1 && state.options > 1 && state.value === state.country, `${state.n} selector(s), ${state.options} countries, selected ${state.value}, Shopify.country ${state.country}`);
};

// Outside the GB market no sentence of the THEME'S may be about UK delivery. The FAQ is left
// out: it answers "Do you deliver outside the UK?" for everyone. So are the selector's own
// options. The collection description is the merchant's text in the store admin, which the
// theme prints as written, so it is reported on its own line and does not fail the theme.
const noUkDeliveryClaim = async (page, rec) => {
  const found = await page.evaluate(() => {
    const sentences = (root) => (root.textContent.match(/[^.\n]*\bUK\b[^.\n]*/g) || [])
      .map((s) => s.replace(/\s+/g, ' ').trim())
      .filter((s) => /deliver|dispatch|shipping|ships|days/i.test(s))
      .slice(0, 4);
    const body = document.body.cloneNode(true);
    const description = body.querySelector('[data-collection-description]');
    const merchant = description ? sentences(description) : [];
    body.querySelectorAll('.faq, select, script, style, noscript, template, [data-collection-description]').forEach((n) => n.remove());
    return { theme: sentences(body), merchant };
  }).catch(() => ({ theme: ['page not readable'], merchant: [] }));
  check(rec, 'no UK delivery sentence outside the GB market', found.theme.length === 0, found.theme.join(' | ') || 'none');
  if (found.merchant.length) check(rec, 'collection description (store content) makes no UK delivery claim (informational)', false, found.merchant.join(' | '), false);
};

// Every field a visitor types into or picks from must stand out from the ground around it at
// 3 to 1 (WCAG 1.4.11, Entry 54). Either its fill does (the white fields in the dark footer),
// or its border does, against the field's own fill and against what is around it. The border
// is the field's own, or its wrapper's when the field draws none (the quantity steppers draw
// it on the group). Fields inside the closed contact and welcome modals are measured too:
// computed colours do not need the field on screen. Disabled fields are exempt.
const FIELD_SEL = 'input:not([type=hidden]):not([type=checkbox]):not([type=radio]):not([type=submit]):not([type=button]), textarea, select';
const fieldBoundaries = async (page, rec) => {
  const weak = await page.evaluate((sel) => {
    const rgba = (c) => { const v = (c.match(/[\d.]+/g) || []).map(Number); return v.length === 3 ? [...v, 1] : (v.length === 4 ? v : [0, 0, 0, 0]); };
    const over = (top, base) => [0, 1, 2].map((i) => top[i] * top[3] + base[i] * (1 - top[3])).concat(1);
    const lum = (c) => { const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(c[0]) + 0.7152 * f(c[1]) + 0.0722 * f(c[2]); };
    const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
    // The colour an element paints, with every translucent ground above it laid over the next.
    const ground = (el) => {
      const layers = [];
      for (let p = el; p; p = p.parentElement) {
        const c = rgba(window.getComputedStyle(p).backgroundColor);
        if (c[3] > 0) { layers.push(c); if (c[3] >= 1) break; }
      }
      return layers.reverse().reduce((base, c) => over(c, base), [255, 255, 255, 1]);
    };
    const weakOnes = [];
    for (const f of document.querySelectorAll(sel)) {
      if (f.disabled) continue;
      let host = f;
      const own = window.getComputedStyle(f);
      if (parseFloat(own.borderTopWidth) === 0 && f.parentElement && parseFloat(window.getComputedStyle(f.parentElement).borderTopWidth) > 0) host = f.parentElement;
      const hs = window.getComputedStyle(host);
      const fill = ground(host);
      const around = host.parentElement ? ground(host.parentElement) : [255, 255, 255, 1];
      const hasBorder = parseFloat(hs.borderTopWidth) > 0 && hs.borderTopStyle !== 'none';
      const border = over(rgba(hs.borderTopColor), fill);
      const best = Math.max(ratio(fill, around), hasBorder ? Math.min(ratio(border, fill), ratio(border, around)) : 0);
      if (best < 3) weakOnes.push(`${f.id || f.name || f.tagName.toLowerCase()} ${best.toFixed(2)} to 1`);
    }
    return weakOnes;
  }, FIELD_SEL).catch((e) => [`not measured: ${String(e).slice(0, 80)}`]);
  check(rec, 'every form field stands out from its ground (3 to 1)', weak.length === 0, weak.join(', ') || 'all pass');
};

// options.keepConsentBanner leaves Shopify's cookie banner unanswered (the consent check needs it waiting).
async function visit(context, name, url, specific, generic = true, before = null, options = {}) {
  const page = await context.newPage();
  if (before) await before(page);
  const rec = { name, url, checks: [], consoleErrors: [], codeErrors: [], pageErrors: [], blocked: [], turnstileErrorLines: 0, platformSourceErrorLines: 0 };
  page.on('console', (m) => {
    if (m.type() !== 'error') return;
    if (TURNSTILE_RE.test(m.location().url || '')) { rec.turnstileErrorLines += 1; return; }
    if (SHOPIFY_PLATFORM_SRC_RE.test(m.location().url || '') || SHOPIFY_PLATFORM_SRC_RE.test(m.text())) { rec.platformSourceErrorLines += 1; return; }
    rec.consoleErrors.push(m.text().slice(0, 200));
  });
  page.on('pageerror', (e) => {
    const platform = isPlatformStack(e);
    if (rec.pageErrors.length < 6) rec.pageErrors.push({ platform, stack: String((e && e.stack) || e).slice(0, 1500) });
    if (platform) { rec.platformSourceErrorLines += 1; return; }
    // Name the frame to look at: the theme's own, else the first that is not Shopify's.
    const frames = stackFrames(e);
    const at = frames.find(isThemeFrame) || frames.find((f) => !isPlatformFrame(f));
    rec.codeErrors.push(`${String(e)} (${at ? at.replace(/https?:\/\/[^/\s)]+/, '') : 'no stack'})`.slice(0, 260));
  });
  page.on('requestfailed', (r) => { if (WORKER_RE.test(r.url())) rec.blocked.push(r.url().slice(0, 120)); });

  let status = null;
  try {
    let resp = await page.goto(url, { waitUntil: 'load', timeout: 45000 });
    status = resp ? resp.status() : null;
    if (status >= 500) {
      const h = resp.headers();
      const refused = { page: name, url, status, at: new Date().toISOString(), pauseMs: RETRY_PAUSE_MS, headers: {} };
      for (const k of REFUSAL_HEADERS) if (h[k]) refused.headers[k] = h[k].slice(0, 120);
      rec.refused = refused;
      results.retries.push(refused);
      // What the refusal page logged is not the page under test.
      rec.consoleErrors = [];
      rec.codeErrors = [];
      rec.blocked = [];
      rec.turnstileErrorLines = 0;
      rec.platformSourceErrorLines = 0;
      refused.retryStatus = null;
      await page.waitForTimeout(RETRY_PAUSE_MS);
      resp = await page.goto(url, { waitUntil: 'load', timeout: 45000 });
      status = resp ? resp.status() : null;
      refused.retryStatus = status;
    }
  } catch (e) {
    rec.navigationError = String(e).slice(0, 160);
  }
  if (!options.keepConsentBanner) await acceptCookies(page);
  await page.waitForTimeout(500);
  const h0 = await mainHeight(page).catch(() => null);
  await page.waitForTimeout(SETTLE_MS);
  const h1 = await mainHeight(page).catch(() => null);
  rec.status = status;
  rec.mainHeightAtLoad = h0;
  rec.mainHeightSettled = h1;

  if (generic) {
    if (PREVIEW) { // theme pages only: checkout and the worker's affiliate page are not rendered by the theme
      const themeId = await page.evaluate(() => String((window.Shopify && window.Shopify.theme && window.Shopify.theme.id) || '')).catch(() => '');
      check(rec, 'served by the preview theme', themeId === PREVIEW, `Shopify.theme.id ${themeId || 'unknown'}`);
    }
    check(rec, 'http 200', status === 200, `status ${status}`);
    const headerCount = await count(page, 'header.site-header');
    const footerCount = await count(page, 'footer.site-footer');
    check(rec, 'header and footer rendered', headerCount === 1 && footerCount === 1);
    // The notch rule once replaced the footer's bottom padding with env()'s 0px, leaving the
    // last footer line on the page edge (Entry 58). Its own padding is at least 48px.
    const footerPad = await page.evaluate(() => {
      const f = document.querySelector('footer.site-footer');
      return f ? parseFloat(window.getComputedStyle(f).paddingBottom) : null;
    }).catch(() => null);
    check(rec, 'footer keeps its bottom padding', footerPad !== null && footerPad >= 47.5, `padding-bottom ${footerPad}px`);
    const mainText = await text(page, '#MainContent');
    check(rec, 'main content not empty', mainText.trim().length > 200, `${mainText.trim().length} chars`);
    // With the feed blocked nothing may open. With the real feed, the welcome offer opens by
    // design while a real event runs (27 to 30 November 2026), so it is the one dialog allowed.
    const dialogs = BLOCK ? '[role="dialog"]:visible' : '[role="dialog"]:visible:not(.welcome-modal__dialog)';
    check(rec, 'no open dialog', (await page.locator(dialogs).count()) === 0);
    await fieldBoundaries(page, rec);
    if (BLOCK) {
      check(rec, 'no layout shift after the feed window', h0 !== null && h1 !== null && Math.abs(h1 - h0) <= 2, `main ${h0}px -> ${h1}px`);
    } else {
      // Content the worker adds below the fold grows the page without moving what is on screen (PRD R7).
      const cls = await page.evaluate(() => (typeof window.__cls === 'number' ? +window.__cls.toFixed(4) : null)).catch(() => null);
      rec.cls = cls;
      check(rec, 'no visible layout shift (CLS below 0.05)', cls === null || cls < 0.05, `CLS ${cls}, main ${h0}px -> ${h1}px`);
    }
  }
  if (specific) await specific(page, rec);

  // Errors raised by the theme's own code are failures; the browser's own
  // "Failed to load resource" lines for the blocked hosts are the block itself.
  const isResource = (t) => /Failed to load resource|net::ERR_/.test(t);
  // Shopify's own Shop embed and Trekkie analytics, and the browser's complaint about a response
  // header ("Invalid 'X-Frame-Options' header ... 'ALLOW-FROM ...' is not a recognized directive",
  // once, daily run 35601692288 on 2026-09-21; live sends DENY): a theme cannot set a header.
  // The same holds for a request to Shopify's own service host refused by CORS ("Access to fetch
  // at 'https://otlp-http-production.shopifysvc.com/v1/metrics' ... blocked by CORS policy", on
  // three pages of a control run on 2026-10-01 and absent on a reload): the theme never calls
  // shopifysvc.com, and only that host can send the missing header.
  const isPlatform = (t) => /Content Security Policy|shop\.app|Monorail|Invalid 'X-Frame-Options' header|^Access to fetch at 'https:\/\/[a-z0-9-]+\.shopifysvc\.com\//.test(t);
  const ownErrors = rec.consoleErrors.filter((t) => !isResource(t) && !isPlatform(t));
  check(rec, 'no console errors from page code', ownErrors.length === 0 && rec.codeErrors.length === 0, [...ownErrors, ...rec.codeErrors].join(' | ') || 'none');
  rec.resourceErrorLines = rec.consoleErrors.filter(isResource).length;
  rec.platformErrorLines = rec.consoleErrors.filter(isPlatform).length;

  await page.screenshot({ path: path.join(OUT, `independence-${MODE}-${name}.png`), fullPage: false }).catch(() => {});
  results.pages.push(rec);
  await page.close();
  return rec;
}

async function pickThinSearchTerm(context) {
  for (const term of THIN_TERMS) {
    const r = await backgroundRequest(context, `search "${term}"`, 'get', `${BASE}/search?q=${encodeURIComponent(term)}&type=product`);
    const html = await r.text();
    const m = html.match(/data-have="(\d+)"/);
    const have = m ? parseInt(m[1], 10) : -1;
    if (have >= 1 && have <= 3) return { term, have };
  }
  return { term: 'dog', have: null };
}

// Share and search metadata, read from the SERVED HTML: an HTML parser decodes one level of
// escaping, so a DOM read hides exactly the second level this checks for. Shopify hands the theme
// page_title and page_description already escaped, and a further `escape` sent "Teeth &amp;amp;
// Gum Care" to every share preview and "pet&amp;#39;s" to search engines, while `url_encode` put
// "&amp;" into the X, Pinterest, WhatsApp and email share text of every page but a product's
// (measured on live 2026-11-20, Entry 52). The pages are picked from the catalogue, the first
// product and collection whose title holds an ampersand or an apostrophe (preferring one whose
// description holds one too), so the case is exercised whatever the titles say this season.
const DOUBLE_ESCAPED_RE = /&amp;(?:amp|quot|lt|gt|#39|#x27);/;
const ENTITY_RE = /&(?:amp|quot|lt|gt|#39|#x27);/;
const decodeAttr = (s) => s.replace(/&quot;/g, '"').replace(/&#39;|&#x27;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
const SHARE_META_RE = /<meta (?:property|name)="(og:title|twitter:title|og:description|twitter:description|description|og:image:alt|twitter:image:alt)" content="([^"]*)"/g;
// The affiliate form's title, set by the layout (Entry 59). The worker's script sets the same
// words as document.title, so they must match the worker's.
const AFFILIATE_TITLE = 'Apply to the Partner Program';
// Its description, also set by the layout (Entry 61): the form's hero line and pill, no figures.
const AFFILIATE_DESCRIPTION = 'Recommend pet products you love and earn commission on every tracked order from your audience. Open to creators of any size.';
const SHARE_LINK_RE =/href="((?:https:\/\/twitter\.com\/intent\/tweet|https:\/\/pinterest\.com\/pin\/create\/button\/|https:\/\/wa\.me\/|mailto:)\?[^"]*)"/g;
async function shareMarkup(context) {
  const pick = async (label, url, key) => {
    const r = await backgroundRequest(context, label, 'get', url);
    const list = r.ok() ? ((await r.json())[key] || []) : [];
    const marked = (s) => /[&']/.test(s || ''); // an escaped apostrophe (&#39;) holds an & too
    return { status: r.status(), item: list.find((x) => marked(x.title) && marked(x.body_html || x.description)) || list.find((x) => marked(x.title)) || null };
  };
  const picks = [
    ['share-product', 'products', await pick('product list', `${BASE}/products.json?limit=250`, 'products')],
    ['share-collection', 'collections', await pick('collection list', `${BASE}/collections.json?limit=250`, 'collections')],
  ];
  for (const [name, kind, { status, item }] of picks) {
    const rec = { name, url: item ? `${BASE}/${kind}/${item.handle}` : null, checks: [], consoleErrors: [], codeErrors: [], blocked: [] };
    results.pages.push(rec);
    if (status !== 200) { // a refused list is not an empty catalogue
      check(rec, `the ${kind} list answered`, false, `/${kind}.json status ${status}`);
      continue;
    }
    if (!item) {
      check(rec, `a ${kind.slice(0, -1)} whose title holds & or an apostrophe (informational)`, false, 'none in the catalogue, so the case is not exercised', false);
      continue;
    }
    const r = await backgroundRequest(context, name, 'get', rec.url);
    const html = await r.text();
    rec.status = r.status();
    check(rec, 'http 200', rec.status === 200, `status ${rec.status}`);
    if (PREVIEW) {
      const themeId = (html.match(/Shopify\.theme\s*=\s*\{[^}]*?"id":(\d+)/) || [])[1] || '';
      check(rec, 'served by the preview theme', themeId === PREVIEW, `Shopify.theme.id ${themeId || 'unknown'}`);
    }
    const metas = [...html.matchAll(SHARE_META_RE)].map((m) => ({ key: m[1], value: m[2] }));
    const twice = metas.filter((m) => DOUBLE_ESCAPED_RE.test(m.value));
    check(rec, 'share and search tags are escaped once, never twice', metas.length >= 3 && twice.length === 0, twice.map((m) => `${m.key}: ${decodeAttr(m.value).slice(0, 80)}`).join(' | ') || `${metas.length} tags, title "${item.title}"`);
    const title = decodeAttr((html.match(/<title>([^<]*)<\/title>/) || [])[1] || '').trim();
    const shareTitles = metas.filter((m) => m.key === 'og:title' || m.key === 'twitter:title').map((m) => decodeAttr(m.value));
    check(rec, 'the share title reads as the page title does', shareTitles.length === 2 && shareTitles.every((t) => t.length > 0 && title.startsWith(t)), `title "${title}", share ${shareTitles.map((t) => `"${t}"`).join(', ')}`);
    const said = [...html.matchAll(SHARE_LINK_RE)].map((m) => {
      const u = new URL(decodeAttr(m[1]));
      return ['text', 'description', 'subject'].map((k) => u.searchParams.get(k)).filter((v) => v !== null).join(' ');
    });
    const garbled = said.filter((t) => ENTITY_RE.test(t));
    check(rec, 'the share buttons send the title as text, with no HTML entity in it', said.length === 4 && garbled.length === 0, garbled.map((t) => t.slice(0, 80)).join(' | ') || `${said.length} links, e.g. "${(said[0] || '').slice(0, 80)}"`);
  }
}

// Supplier cards carry no price (pricing sync, 2026-12-03, Entry 62). The worker prices each size
// on the product page, so that is the first price a shopper sees: the search asks the worker for
// cards without one (noprice=1), and the theme builds no price row whatever an answer carries.
// These stand-in cards DO carry a price and a currency, as an older cached answer would, so a
// theme that read either would show it. The fourth card is overseas, so the note is measured too.
// The money sample is still checked: the add-on cards print Shopify's own prices with it.
// The answer is fulfilled here, so the rule is exercised whether or not the worker has stock
// for the market, and in blocked mode too (a page route outranks the context's abort).
const PIXEL = 'data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==';
const STUB_CARDS = [undefined, 'GBP', 'USD', 'EUR'].map((currency, i) => ({ pid: `stand-in-${i + 1}`, title: `Stand-in supplier match ${i + 1}`, image: PIXEL, price: 12345.67, currency, delivery: i === 3 ? { overseas: true, days: '8-21' } : { overseas: false, days: null } }));
// Every parameter the search sent before noprice was added; none may be dropped.
const SEARCH_PARAMS = ['q', 'have', 'limit', 'exclude', 'country', 'overseas'];
// Anything that reads as an amount or a currency: "12345.67", "£12.50", "GBP", "NaN".
const MONEY_TEXT_RE = /\d[.,]\d{2}\b|[£$€]|\b(?:GBP|USD|EUR)\b|NaN/;
async function supplierPrices(context, name) {
  const thin = await pickThinSearchTerm(context);
  const asked = [];
  const standIn = (page) => page.route(/\/apps\/pawscout\/search/, (route) => {
    asked.push(route.request().url());
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, products: STUB_CARDS }) });
  });
  await visit(context, name, `${BASE}/search?q=${encodeURIComponent(thin.term)}&type=product`, async (page, rec) => {
    await page.locator('.pawscout-ghost').first().waitFor({ timeout: 8000 }).catch(() => {});
    const read = () => page.evaluate((reSource) => {
      const money = new RegExp(reSource);
      return {
        sample: (document.body.getAttribute('data-money-sample') || '').trim(),
        ghosts: [...document.querySelectorAll('.pawscout-ghost')].map((c) => {
          const body = c.querySelector('.commerce-card-body');
          const parts = body ? [...body.children] : [];
          const text = c.textContent.replace(/\s+/g, ' ').trim();
          return {
            priceParts: c.querySelectorAll('.commerce-price-row, .pawscout-price').length,
            money: money.test(text) ? text.slice(0, 90) : null,
            parts: parts.map((n) => n.tagName.toLowerCase() + (n.classList.length ? `.${n.classList[0]}` : '')),
            empty: parts.filter((n) => !n.textContent.trim() || n.getBoundingClientRect().height === 0).length,
          };
        }),
        native: [...document.querySelectorAll('.search-results-grid .commerce-card:not(.pawscout-ghost)')].map((c) => {
          const s = c.querySelector('.commerce-price-row strong');
          return s ? s.textContent.trim() : '';
        }),
      };
    }, MONEY_TEXT_RE.source);
    const seen = await read();
    rec.searchTerm = thin.term;
    // The cards arrive after load on purpose, so the generic no-growth rule does not apply here;
    // the two generic checks that do are repeated.
    if (PREVIEW) {
      const themeId = await page.evaluate(() => String((window.Shopify && window.Shopify.theme && window.Shopify.theme.id) || '')).catch(() => '');
      check(rec, 'served by the preview theme', themeId === PREVIEW, `Shopify.theme.id ${themeId || 'unknown'}`);
    }
    check(rec, 'http 200', rec.status === 200, `status ${rec.status}`);
    check(rec, 'the layout says how the storefront prints money (the add-on cards use it)', /12\D?345\D67/.test(seen.sample), `data-money-sample "${seen.sample}"`);
    check(rec, 'the search asks the worker for cards without a price, and keeps every parameter it sent before', asked.length > 0 && asked.every((u) => {
      const s = new URL(u).searchParams;
      return s.get('noprice') === '1' && SEARCH_PARAMS.every((k) => s.has(k));
    }), asked.map((u) => new URL(u).search).join(' | ') || 'not asked');
    const priced = seen.ghosts.filter((g) => g.priceParts > 0 || g.money);
    check(rec, 'supplier cards show no price, even when the answer carries one', seen.ghosts.length === STUB_CARDS.length && priced.length === 0, `${seen.ghosts.length} of ${STUB_CARDS.length} cards, ${priced.length} with a price${priced.length ? `: ${priced[0].money || `${priced[0].priceParts} price element(s)`}` : ''}`);
    const expectedParts = STUB_CARDS.map((c) => (c.delivery.overseas ? ['h3', 'p.pawscout-overseas', 'div.commerce-card-action'] : ['h3', 'div.commerce-card-action']));
    const shapes = seen.ghosts.map((g) => g.parts.join(' + '));
    check(rec, 'a supplier card is its title, its overseas note when it has one, and its button, with no empty row', seen.ghosts.length === STUB_CARDS.length && seen.ghosts.every((g, i) => g.empty === 0 && shapes[i] === expectedParts[i].join(' + ')), shapes.join(' | ') || 'no cards');
    check(rec, "the store's own cards on the same page still show their prices", seen.native.length > 0 && seen.native.every((t) => /\d/.test(t)), `${seen.native.length} cards: ${seen.native.slice(0, 4).join(' | ') || 'none'}`);
    // Phone and desktop: nothing scrolls sideways and every card's button sits inside its card.
    // A picture of the grid at each width goes into the artefact, to be looked at.
    const misfits = [];
    for (const w of [390, 1280]) {
      await page.setViewportSize({ width: w, height: 900 });
      await page.waitForTimeout(250);
      const m = await page.evaluate(() => ({
        scroll: document.documentElement.scrollWidth,
        client: document.documentElement.clientWidth,
        loose: [...document.querySelectorAll('.pawscout-ghost')].filter((c) => {
          const card = c.getBoundingClientRect();
          const btn = c.querySelector('.commerce-card-action button');
          const b = btn ? btn.getBoundingClientRect() : null;
          return !b || b.height === 0 || b.top < card.top || b.bottom > card.bottom + 1 || b.left < card.left || b.right > card.right + 1;
        }).length,
      }));
      if (m.scroll > m.client + 1) misfits.push(`${w}px: ${m.scroll - m.client}px past the window`);
      if (m.loose) misfits.push(`${w}px: ${m.loose} card(s) with the button outside the card`);
      await page.locator('[data-pawscout-grid]').screenshot({ path: path.join(OUT, `independence-${MODE}-${name}-grid-${w}.png`) }).catch(() => {});
    }
    check(rec, 'at phone and desktop width the supplier cards fit: no sideways scroll, every button inside its card', seen.ghosts.length > 0 && misfits.length === 0, misfits.join(' | ') || 'both widths fit');
  }, false, standIn);
}

// Overseas items (channel rounds 288 and 290; owner rule 2026-09-30). The worker marks an item
// stocked only overseas with `delivery: { overseas: true, days }`, and the customer must be told:
// a note on its card, and on its preview in place of the market's supplier line, so the preview
// never states two times. Local cards carry no note, a figure that is not a plain range is left
// out, and no country is named. A stand-in answers both proxy calls (a page route outranks the
// context's abort), so the rule is exercised whatever the worker's switch says, in both modes.
const OVERSEAS_NOTE = 'Ships from overseas · estimated 8-21 days to your door';
const OVERSEAS_CARDS = [
  { pid: 'stand-in-local', title: 'Stand-in local match', image: PIXEL, price: 12.5, delivery: { overseas: false, days: null } },
  { pid: 'stand-in-overseas', title: 'Stand-in overseas match', image: PIXEL, price: 12.5, delivery: { overseas: true, days: '8-21' } },
  { pid: 'stand-in-overseas-odd', title: 'Stand-in overseas match, odd figure', image: PIXEL, price: 12.5, delivery: { overseas: true, days: 'soon' } },
];
async function overseasNotes(context, name, term) {
  const asked = { search: [], product: [] };
  let previewDelivery = { overseas: true, days: '8-21' };
  const standIn = async (page) => {
    // No sale in this visit (Entry 71): during one, the offer modal opens after 3 s and covers the
    // preview buttons clicked below. In blocked mode the feed is refused, so it cannot open.
    if (!BLOCK) await page.route((url) => url.href.startsWith(EVENT_FEED_URL), (route) => route.fulfill({ status: 200, contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: JSON.stringify({ active: false }) }));
    await page.route(/\/apps\/pawscout\/search/, (route) => {
      asked.search.push(route.request().url());
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, products: OVERSEAS_CARDS }) });
    });
    await page.route(/\/apps\/pawscout\/product/, (route) => {
      asked.product.push(route.request().url());
      const product = { pid: 'stand-in-overseas', title: 'Stand-in overseas match', images: [PIXEL], priceFrom: 12.5, variants: [{ name: 'One size' }], descriptionText: 'Stand-in preview.', url: `${BASE}/search`, delivery: previewDelivery };
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, product }) });
    });
  };
  await visit(context, name, `${BASE}/search?q=${encodeURIComponent(term)}&type=product`, async (page, rec) => {
    rec.searchTerm = term;
    if (PREVIEW) {
      const themeId = await page.evaluate(() => String((window.Shopify && window.Shopify.theme && window.Shopify.theme.id) || '')).catch(() => '');
      check(rec, 'served by the preview theme', themeId === PREVIEW, `Shopify.theme.id ${themeId || 'unknown'}`);
    }
    check(rec, 'http 200', rec.status === 200, `status ${rec.status}`);
    const notes = await page.evaluate(() => [...document.querySelectorAll('.pawscout-ghost')].map((c) => {
      const n = c.querySelector('.pawscout-overseas');
      return n ? n.textContent.trim() : null;
    }));
    rec.cardNotes = notes;
    check(rec, 'the search asks the worker for overseas items', asked.search.length > 0 && asked.search.every((u) => new URL(u).searchParams.get('overseas') === '1'), asked.search.map((u) => new URL(u).search).join(' | ') || 'not asked');
    const expected = [null, OVERSEAS_NOTE, 'Ships from overseas'];
    check(rec, 'overseas cards say so, with a figure only when it is a plain range; local cards say nothing', notes.length === expected.length && notes.every((n, i) => n === expected[i]), `shown ${JSON.stringify(notes)} :: expected ${JSON.stringify(expected)}`);

    // The preview of the overseas card: the note replaces the market's supplier line.
    // No overseas card (no thin grid, say) fails the checks below; it must not end the whole run.
    // Each preview is also read for a price: the stand-in answer carries priceFrom, and the
    // preview shows none (owner, 2026-12-03, Entry 62).
    const previews = [];
    const preview = async (card = 1) => {
      const view = page.locator('.pawscout-ghost').nth(card).locator('.pawscout-view');
      if (!(await view.count())) return [];
      await view.click({ timeout: 5000 }).catch(() => {});
      await page.locator('.pawscout-content .pawscout-ship').waitFor({ timeout: 8000 }).catch(() => {});
      previews.push(await page.evaluate((reSource) => {
        const c = document.querySelector('.pawscout-content');
        if (!c) return null;
        // The delivery line is the merchant's own Delivery setting, which may name a threshold
        // ("free over £40"); it is checked above, so it is left out of the money scan.
        const copy = c.cloneNode(true);
        copy.querySelectorAll('.pawscout-ship').forEach((n) => n.remove());
        const text = copy.textContent.replace(/\s+/g, ' ').trim();
        return { priceParts: c.querySelectorAll('.pawscout-price').length, money: new RegExp(reSource).test(text) ? text.slice(0, 90) : null };
      }, MONEY_TEXT_RE.source));
      const lines = await page.evaluate(() => [...document.querySelectorAll('.pawscout-content .pawscout-ship')].map((e) => ({ text: e.textContent.trim(), overseas: e.classList.contains('pawscout-overseas') })));
      await page.locator('.pawscout-close').click({ timeout: 3000 }).catch(() => {});
      return lines;
    };
    const confirmed = await preview();
    check(rec, 'the overseas preview states one time, the overseas one', confirmed.length === 1 && confirmed[0].overseas && confirmed[0].text === OVERSEAS_NOTE, JSON.stringify(confirmed));
    previewDelivery = null;
    const unconfirmed = await preview();
    check(rec, 'a preview whose route was not confirmed says overseas with no figure', unconfirmed.length === 1 && unconfirmed[0].overseas && unconfirmed[0].text === 'Ships from overseas', JSON.stringify(unconfirmed));
    // A local item's preview keeps the market's Delivery setting line and states no time: the line
    // used to tell a GB visitor "estimated 7-12 days to the UK", the supplier lane of June 2026.
    previewDelivery = { overseas: false, days: null };
    const local = await preview(0);
    check(rec, "a local item's preview keeps the market's delivery line and states no time", local.length === 1 && !local[0].overseas && local[0].text.startsWith('Ships from our supplier network.') && !/\bdays?\b/i.test(local[0].text), JSON.stringify(local));
    const pricedPreviews = previews.filter((s) => !s || s.priceParts > 0 || s.money);
    check(rec, 'the preview shows no price, even when the answer carries one', previews.length === 3 && pricedPreviews.length === 0, `${previews.length} previews read, ${pricedPreviews.length} with a price or unread${pricedPreviews.length && pricedPreviews[0] ? `: ${pricedPreviews[0].money || `${pricedPreviews[0].priceParts} price element(s)`}` : ''}`);
    check(rec, 'the ghost click asks for the overseas preview', asked.product.length === 3 &&asked.product.every((u) => new URL(u).searchParams.get('overseas') === '1'), asked.product.map((u) => new URL(u).search).join(' | ') || 'not asked');
    const said = [...notes, ...confirmed.map((l) => l.text), ...unconfirmed.map((l) => l.text)].filter(Boolean).join(' ');
    check(rec, 'the overseas notes name no country', !/\b(UK|United Kingdom|Britain|China|CN|GB)\b/i.test(said), said);
  }, false, standIn);
}

// Layout: no page may scroll sideways, no container may spill into its own padding, and every
// visible control needs a name. All three were found by hand on 2026-09-21 (header, footer,
// product columns and service cards between 901 and about 1300px; two icon buttons with no
// name on phones), so they are a standing check now. It runs in a browser of its own that
// KEEPS its scrollbar: Playwright hides scrollbars, and a media query sees the whole window
// while the layout gets about 15px less, so a row that "fits" in the default browser scrolls
// sideways in a shopper's. One load per page, then resized, so the store sees two requests.
const LAYOUT_WIDTHS = [1400, 1321, 1320, 1280, 1261, 1260, 1241, 1240, 1201, 1200, 1160, 1100, 1041, 1040, 1024, 960, 901, 900, 768, 701, 700, 621, 620, 390, 360];
const measureLayout = () => {
  const de = document.documentElement;
  const client = de.clientWidth;
  const css = (e) => window.getComputedStyle(e);
  const label = (e) => `${e.tagName.toLowerCase()}${typeof e.className === 'string' && e.className.trim() ? `.${e.className.trim().split(/\s+/).slice(0, 2).join('.')}` : ''}`;
  const clippedAbove = (e) => {
    for (let n = e.parentElement; n && n !== de; n = n.parentElement) {
      const s = css(n);
      if (s.overflowX !== 'visible' || s.position === 'fixed') return true;
    }
    return false;
  };
  const out = { inner: window.innerWidth, client, scroll: de.scrollWidth, spill: [], squeezed: [], unnamed: [] };
  for (const e of document.querySelectorAll('body *')) {
    const s = css(e);
    if (s.display === 'none' || s.position === 'fixed') continue;
    const box = e.getBoundingClientRect();
    if (box.width === 0 || clippedAbove(e)) continue;
    if (box.right > client + 1 && out.spill.length < 3) out.spill.push(`${label(e)} to ${Math.round(box.right)}`);
    if (!/grid|flex/.test(s.display) || s.overflowX !== 'visible') continue;
    const limit = box.right - (parseFloat(s.paddingRight) || 0) - (parseFloat(s.borderRightWidth) || 0);
    let reach = 0;
    for (const c of e.children) {
      const k = css(c);
      if (k.display === 'none' || k.visibility === 'hidden' || k.position === 'absolute' || k.position === 'fixed') continue;
      const q = c.getBoundingClientRect();
      if (q.width > 0) reach = Math.max(reach, q.right);
    }
    if (reach > limit + 1.5 && out.squeezed.length < 3) out.squeezed.push(`${label(e)} by ${Math.round(reach - limit)}px`);
  }
  // A name a screen reader gets: clipped text counts, display:none and aria-hidden text do not.
  const shown = (e) => {
    const box = e.getBoundingClientRect();
    if (box.width === 0 || box.height === 0) return false;
    for (let n = e; n && n !== de; n = n.parentElement) {
      const s = css(n);
      if (s.display === 'none' || s.visibility === 'hidden' || n.hasAttribute('hidden') || n.getAttribute('aria-hidden') === 'true') return false;
    }
    return true;
  };
  const named = (e) => {
    if ((e.getAttribute('aria-label') || '').trim() || (e.getAttribute('title') || '').trim()) return true;
    const by = (e.getAttribute('aria-labelledby') || '').split(/\s+/).filter(Boolean);
    if (by.some((id) => { const n = document.getElementById(id); return n && n.textContent.trim(); })) return true;
    if ([...e.querySelectorAll('img[alt]')].some((i) => i.alt.trim())) return true;
    const walker = document.createTreeWalker(e, window.NodeFilter.SHOW_TEXT);
    for (let t = walker.nextNode(); t; t = walker.nextNode()) {
      if (!t.textContent.trim()) continue;
      let silent = false;
      for (let n = t.parentElement; n && n !== e.parentElement; n = n.parentElement) {
        const s = css(n);
        if (s.display === 'none' || s.visibility === 'hidden' || n.getAttribute('aria-hidden') === 'true') { silent = true; break; }
      }
      if (!silent) return true;
    }
    if (e.tagName === 'INPUT' || e.tagName === 'SELECT') {
      const l = (e.id && document.querySelector(`label[for="${e.id}"]`)) || e.closest('label');
      return Boolean((l && l.textContent.trim()) || e.getAttribute('placeholder') || e.value);
    }
    return false;
  };
  for (const e of document.querySelectorAll('a[href], button, [role="button"], select, input:not([type="hidden"])')) {
    if (shown(e) && !named(e) && out.unnamed.length < 5) out.unnamed.push(label(e));
  }
  return out;
};
async function layoutFits(browser, name, url) {
  const context = await openContext(browser, null);
  await visit(context, name, url, async (page, rec) => {
    // Resizing moves the page on purpose, so the generic no-growth rule does not apply here;
    // the two generic checks that do are repeated.
    if (PREVIEW) {
      const themeId = await page.evaluate(() => String((window.Shopify && window.Shopify.theme && window.Shopify.theme.id) || '')).catch(() => '');
      check(rec, 'served by the preview theme', themeId === PREVIEW, `Shopify.theme.id ${themeId || 'unknown'}`);
    }
    check(rec, 'http 200', rec.status === 200, `status ${rec.status}`);
    const scrolls = [];
    const squeezed = [];
    const unnamed = [];
    // A clamped card title whose box is taller than two lines shows the top of its third line
    // (every phone card on 2026-10-01: a 42px box over 37.5px of text).
    const slivers = [];
    let withBar = 0;
    for (const w of LAYOUT_WIDTHS) {
      await page.setViewportSize({ width: w, height: 900 });
      await page.waitForTimeout(200);
      const m = await page.evaluate(measureLayout);
      const cut = await page.evaluate(() => [...document.querySelectorAll('.commerce-card h3')].filter((h) => h.offsetParent !== null).map((h) => {
        const twoLines = 2 * parseFloat(window.getComputedStyle(h).lineHeight);
        return { text: h.textContent.trim().slice(0, 30), box: h.clientHeight, content: h.scrollHeight, twoLines };
      }).filter((t) => t.content > t.box + 1 && t.box > t.twoLines + 1));
      if (cut.length) slivers.push(`${w}px: ${cut.length} (${cut[0].text}: box ${cut[0].box}px, two lines ${cut[0].twoLines}px)`);
      if (m.inner > m.client) withBar += 1;
      if (m.scroll > m.client + 1) scrolls.push(`${w}px: ${m.scroll - m.client}px past the window (${m.spill.join('; ') || 'no element named'})`);
      if (m.squeezed.length) squeezed.push(`${w}px: ${m.squeezed.join('; ')}`);
      if (m.unnamed.length) unnamed.push(`${w}px: ${m.unnamed.join('; ')}`);
    }
    rec.layoutWidths = LAYOUT_WIDTHS.length;
    // Without a scrollbar the layout has 15px more room than a shopper's, so a pass proves less.
    check(rec, 'measured with a real scrollbar (informational)', withBar === LAYOUT_WIDTHS.length, `${withBar} of ${LAYOUT_WIDTHS.length} widths had one`, false);
    check(rec, `no sideways scroll at ${LAYOUT_WIDTHS.length} widths from 1400 to 360px`, scrolls.length === 0, scrolls.slice(0, 4).join(' | ') || 'none');
    check(rec, 'no container spills into its own padding', squeezed.length === 0, squeezed.slice(0, 4).join(' | ') || 'none');
    check(rec, 'every visible button, link and field has a name', unnamed.length === 0, unnamed.slice(0, 4).join(' | ') || 'none');
    check(rec, 'no card title shows part of a third line', slivers.length === 0, slivers.slice(0, 4).join(' | ') || 'none');
  }, false);
  await context.close();
}

// One browser context per visitor. `country` sets Shopify's localization cookie: the store has
// no market web presences, so that cookie is the only thing that moves a visitor off the GB market.
async function openContext(browser, country, options = {}) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, ...(options.timezoneId ? { timezoneId: options.timezoneId } : {}) });
  if (country) await context.addCookies([{ name: 'localization', value: country, url: `${BASE}/` }]);
  await context.addInitScript(() => {
    window.__cls = 0;
    try {
      new PerformanceObserver((list) => {
        for (const e of list.getEntries()) if (!e.hadRecentInput) window.__cls += e.value;
      }).observe({ type: 'layout-shift', buffered: true });
    } catch { /* observer unsupported: cls stays 0 and the check is skipped */ }
  });
  if (PREVIEW) {
    const p = await context.newPage();
    await p.goto(`${BASE}/?preview_theme_id=${PREVIEW}`, { waitUntil: 'load', timeout: 45000 });
    await p.close();
  }
  if (BLOCK) {
    await context.route(WORKER_RE, (route) => route.abort('failed'));
  }
  // The control that must FAIL: on the home page, a theme inline script and a theme file each leave
  // a fetch rejection uncaught. Each fires three seconds after it runs, so Shopify's fetch wrappers
  // are on top of its stack, as they would be on a real theme fetch. Only the home document changes.
  if (process.env.INJECT_THEME_PAGE_ERRORS === '1') {
    const probe = "setTimeout(function () { fetch('https://theme-probe.invalid/'); }, 3000);";
    await context.route(/\/cdn\/shop\/t\/0\/assets\/__probe\.js$/, (route) => route.fulfill({ status: 200, contentType: 'application/javascript', body: probe }));
    await context.route((u) => u.origin === STORE_ORIGIN && u.pathname === '/', async (route) => {
      if (route.request().resourceType() !== 'document') return route.fallback();
      const response = await route.fetch();
      const body = (await response.text()).replace('</body>', `<script>${probe}</script><script src="/cdn/shop/t/0/assets/__probe.js"></script></body>`);
      return route.fulfill({ response, body });
    });
  }
  // The control that must PASS: refuse Shopify's own metrics host on every page, so its bundles
  // throw "TypeError: Failed to fetch" for certain rather than now and then.
  if (process.env.ABORT_SHOPIFY_TELEMETRY === '1') {
    await context.route(/^https:\/\/otlp-http-production\.shopifysvc\.com\//, (route) => route.abort('failed'));
  }
  return context;
}

// ---- Storewide event surfaces (PRD phase 5, T21 to T26) ----
// PawScout's /public/event drives the hero seal, the announcement bar line and the welcome offer.
// A stand-in answers it through a PAGE route (which outranks the blocked mode's context abort),
// so every state is exercised in both modes whatever the worker says today. No check clicks
// anything that reaches Shopify's /discount/ route: the one chip click is answered by a stand-in page.
const EVENT_FEED_URL = 'https://pawscout.activepaw.co.uk/public/event';
const EVENT_FEED_RE = /^https:\/\/pawscout\.activepaw\.co\.uk\/public\/event/;
const EVENT_CODE = 'STANDINCODE15'; // 13 characters, longer than the real BLACKFRIDAY, so the layout is tried harder
const EVENT_NAME = 'Black Friday to Cyber Monday';
const EVENT_LONG_NAME = 'Black Friday to Cyber Monday Weekend Sale';
const EVENT_WIDTHS = [1440, 1280, 1100, 960, 390, 320];
const ALL_PRODUCTS = '/collections/all';
const LONDON = 'Europe/London';
const NEW_YORK = 'America/New_York';
const utcDay = (days, h, m, s) => {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + days);
  d.setUTCHours(h, m, s, 0);
  return d.toISOString();
};
const runningEvent = (extra = {}) => ({ active: true, name: EVENT_NAME, code: EVENT_CODE, pctOff: 15, endsAt: utcDay(3, 23, 59, 59), endsLabel: 'LABEL-THE-THEME-MUST-NOT-PRINT', ...extra });
// The oracle states the rule independently of the theme's code: times in the visitor's zone, en-GB, 24-hour.
const zoned = (iso, timeZone, options) => new Intl.DateTimeFormat('en-GB', { ...options, timeZone }).format(new Date(iso));
const DAY = { weekday: 'long', day: 'numeric', month: 'long' };
const CLOCK = { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' };
const endText = (iso, timeZone) => `${zoned(iso, timeZone, CLOCK)} on ${zoned(iso, timeZone, DAY)}`;
const nextDates = (startIso, endIso, timeZone) => {
  const whole = zoned(startIso, timeZone, CLOCK) === '00:00' && zoned(endIso, timeZone, CLOCK) === '23:59';
  const when = (iso) => (whole ? zoned(iso, timeZone, DAY) : `${zoned(iso, timeZone, DAY)}, ${zoned(iso, timeZone, CLOCK)}`);
  return `${when(startIso)} to ${when(endIso)}`;
};
// `payload` may be a function, evaluated when the feed is asked, so "ends in 25 s" is relative to the visit.
const eventStandIn = (payload, { delayMs = 0, dismissWelcome = false, discountAsked = null, usedCodes = null, viewport = null, barOff = false } = {}) => async (page) => {
  if (viewport) await page.setViewportSize(viewport);
  // The home page as Liquid renders it with the bar's "Show the running storewide event"
  // switch off (PRD T21): no event line at all. T21 measured that the setting removes the
  // line; this serves that page without touching the theme's settings.
  if (barOff) {
    await page.route((url) => url.pathname === '/', async (route) => {
      if (route.request().resourceType() !== 'document') return route.fallback();
      const response = await route.fetch();
      const html = await response.text();
      const body = html.replace(/<div class="announcement-event" data-announcement-event[^>]*>[\s\S]*?<\/div>/, '');
      const headers = { ...response.headers() };
      delete headers['content-encoding'];
      delete headers['content-length'];
      return route.fulfill({ status: response.status(), headers, body });
    });
  }
  // The seal as the page is parsed, before any feed answer can paint it (PRD T28).
  await page.addInitScript(() => {
    document.addEventListener('DOMContentLoaded', () => {
      const s = document.querySelector('[data-event-badge]');
      window.__sealAtStart = s ? { hidden: s.hidden, text: s.textContent.replace(/\s+/g, ' ').trim() } : null;
    });
  });
  // Stands in for Liquid's list of codes a signed-in customer's orders used (no such customer exists on the store).
  if (usedCodes) {
    await page.addInitScript((codes) => {
      document.addEventListener('DOMContentLoaded', () => {
        const m = document.querySelector('[data-welcome-modal]');
        if (m) m.setAttribute('data-welcome-used-codes', codes);
      });
    }, usedCodes);
  }
  await page.route(EVENT_FEED_RE, async (route) => {
    if (delayMs) await new Promise((resolve) => setTimeout(resolve, delayMs));
    const body = typeof payload === 'function' ? payload() : payload;
    await route.fulfill({ status: 200, contentType: 'application/json', headers: { 'access-control-allow-origin': '*', 'cache-control': 'no-store' }, body: JSON.stringify(body) });
  });
  // The modal locks the page's scroll, which takes the scrollbar and so changes the layout being measured.
  if (dismissWelcome) await page.addInitScript((code) => { try { localStorage.setItem(`ap_welcome_dismissed:${code}`, '1'); } catch { /* no storage: the modal stays closed anyway */ } }, EVENT_CODE);
  if (discountAsked) {
    await page.route(/\/discount\//, (route) => {
      discountAsked.push(route.request().url());
      return route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><title>stand-in for the discount route</title>' });
    });
  }
};
const readEventBar = () => {
  const bar = document.querySelector('.announcement');
  const line = document.querySelector('[data-announcement-event]');
  const link = line ? line.querySelector('[data-event-link]') : null;
  const part = (n) => (line ? line.querySelector(`[data-event-part="${n}"]`) : null);
  const box = (el) => { if (!el) return null; const r = el.getBoundingClientRect(); return { l: r.left, r: r.right, t: r.top, b: r.bottom, h: r.height, mid: r.top + r.height / 2 }; };
  const visible = Boolean(line) && !line.hidden && window.getComputedStyle(line).display !== 'none';
  const shown = (el) => Boolean(el) && !el.hidden && el.getBoundingClientRect().width > 0;
  const code = part('code');
  const offer = part('offer');
  return {
    barHeight: bar ? Math.round(bar.getBoundingClientRect().height) : null,
    rendered: Boolean(line),
    visible,
    label: link ? link.getAttribute('aria-label') || '' : '',
    href: link ? link.getAttribute('href') || '' : '',
    offerText: offer ? offer.textContent : '',
    link: box(link),
    // The icon is decorative and left out below 380px; a box of width 0 is no icon.
    icon: (() => { const i = line ? line.querySelector('.announcement-icon') : null; return i && i.getBoundingClientRect().width > 0 ? box(i) : null; })(),
    offer: box(offer),
    code: box(code),
    codeWhole: Boolean(code) && code.scrollWidth <= code.clientWidth + 1,
    offerCut: Boolean(offer) && offer.scrollWidth > offer.clientWidth + 1,
    parts: ['connector', 'name', 'end'].filter((n) => shown(part(n))),
    lineText: visible && link ? link.innerText.replace(/\s+/g, ' ').trim() : '',
  };
};
// One line, icon first, code whole and inside the line: the layout rules of T22 at one width.
const barLayoutProblems = (b) => {
  const out = [];
  if (!b.visible) return ['line not visible'];
  if (!(b.link && b.offer && b.code)) return ['line parts missing'];
  if ((b.icon && Math.abs(b.icon.mid - b.offer.mid) > 4) || Math.abs(b.code.mid - b.offer.mid) > 4) out.push('parts on different rows');
  if (b.link.h > b.barHeight) out.push(`line ${Math.round(b.link.h)}px taller than the bar ${b.barHeight}px`);
  if (b.icon && b.icon.r > b.offer.l + 1) out.push('icon not before the offer');
  if (!b.codeWhole || b.code.l < b.link.l - 1 || b.code.r > b.link.r + 1) out.push('code cut');
  return out;
};
// The bar's benefit strip (Entry 60): where its first item sits, whether it animates, and whether
// scrolling the strip brings the end of its last item into view. That is the requirement: every
// part of every item can be reached. "Whole on screen at once" is not: with a classic scrollbar a
// 320px window leaves the bar 305px, and the widest UK item is 319px. The failure this catches is
// the old one, a strip that could not scroll while items sat out of reach.
const readStrip = () => {
  const t = document.querySelector('.announcement-track');
  const first = t ? t.querySelector('.announcement-set p') : null;
  return first ? { x: first.getBoundingClientRect().left, anim: window.getComputedStyle(t).animationName } : { x: 0, anim: 'strip missing' };
};
const stripEndReachable = async () => {
  const t = document.querySelector('.announcement-track');
  const items = t ? [...t.querySelectorAll('.announcement-set:not(.announcement-dup) p')] : [];
  if (!items.length) return { ok: false, lastW: 0, barW: 0 };
  t.scrollTo({ left: t.scrollWidth, behavior: 'instant' });
  await new Promise((r) => setTimeout(r, 400));
  // The visible bar, not the track: the old stopped marquee's track was wider than the screen.
  const bar = t.closest('.announcement').getBoundingClientRect();
  const last = items[items.length - 1].getBoundingClientRect();
  t.scrollTo({ left: 0, behavior: 'instant' });
  return { ok: last.width > 0 && last.left < bar.right && last.right <= bar.right + 0.5, lastW: Math.round(last.width), barW: Math.round(bar.width) };
};
// The trust strip (Entry 64), measured the same way: where its first card sits, whether it animates,
// how many cards are laid out (the loop needs both copies, a still strip only one), whether the copy
// is hidden from screen readers, and whether the first card starts inside the bar at rest (the old
// left fade lay over it).
const readTrust = () => {
  const t = document.querySelector('.trust-track');
  const first = t ? t.querySelector('.trust-card') : null;
  if (!first) return { x: 0, anim: 'strip missing', shown: 0, dupAria: null, firstLeft: -1, fade: 'n/a' };
  const bar = t.closest('.trust-bar').getBoundingClientRect();
  const dup = t.querySelector('.trust-dup');
  return {
    x: first.getBoundingClientRect().left,
    anim: window.getComputedStyle(t).animationName,
    shown: [...t.querySelectorAll('.trust-card')].filter((c) => c.getClientRects().length > 0).length,
    dupAria: dup ? dup.getAttribute('aria-hidden') : null,
    firstLeft: Math.round(first.getBoundingClientRect().left - bar.left),
    fade: window.getComputedStyle(t.parentElement, '::before').display,
  };
};
const trustEndReachable = async () => {
  const t = document.querySelector('.trust-track');
  const cards = t ? [...t.querySelectorAll('.trust-card')].filter((c) => c.getClientRects().length > 0) : [];
  if (!cards.length) return { ok: false, lastW: 0, barW: 0 };
  t.scrollTo({ left: t.scrollWidth, behavior: 'instant' });
  await new Promise((r) => setTimeout(r, 400));
  const bar = t.closest('.trust-bar').getBoundingClientRect();
  const last = cards[cards.length - 1].getBoundingClientRect();
  t.scrollTo({ left: 0, behavior: 'instant' });
  return { ok: last.width > 0 && last.left < bar.right && last.right <= bar.right + 0.5, lastW: Math.round(last.width), barW: Math.round(bar.width) };
};
// The pills on home collection cards that follow the event (PRD T39), with each block's own badge.
const readCardPills = () => Array.from(document.querySelectorAll('[data-event-card-badge]'))
  .map((p) => ({ text: p.textContent.trim(), own: p.getAttribute('data-default-badge') || '', hidden: p.hidden }));
const pillsAtOwn = (pills) => pills.length > 0 && pills.every((p) => p.text === p.own && p.hidden === !p.own && !/off with code/.test(p.text));
const pillSummary = (pills) => {
  const counts = {};
  for (const p of pills) { const k = p.hidden ? '(none)' : p.text; counts[k] = (counts[k] || 0) + 1; }
  return `${pills.length} pills: ${Object.entries(counts).map(([k, n]) => `${k} x${n}`).join(', ') || 'none'}`;
};
const readSeal = () => {
  const s = document.querySelector('[data-event-badge]');
  // textContent: the seal's CSS uppercases its title, and innerText would return it uppercased.
  return s ? { hidden: s.hidden || window.getComputedStyle(s).display === 'none', text: s.textContent.replace(/\s+/g, ' ').trim(), state: s.getAttribute('data-event-state') } : null;
};
const readModal = () => {
  const m = document.querySelector('[data-welcome-modal]');
  if (!m) return null;
  const q = (sel) => { const el = m.querySelector(sel); return el ? el.textContent.replace(/\s+/g, ' ').trim() : ''; };
  const browse = m.querySelector('[data-welcome-browse]');
  const dialog = m.querySelector('.welcome-modal__dialog');
  const active = document.activeElement;
  // textContent, not innerText: CSS may uppercase the eyebrow.
  return { open: m.classList.contains('is-open'), eyebrow: q('.welcome-modal__eyebrow'), focus: active === dialog ? 'dialog' : (active && dialog && dialog.contains(active) ? 'inside' : 'outside'), heading: q('#WelcomeModalTitle'), code: q('.welcome-modal__code strong'), ends: q('.welcome-modal__ends'), text: m.textContent.replace(/\s+/g, ' ').trim(), chips: m.querySelectorAll('[data-welcome-chip]').length, browse: browse ? browse.getAttribute('href') : '' };
};
const servedByPreview = async (page, rec) => {
  if (!PREVIEW) return;
  const themeId = await page.evaluate(() => String((window.Shopify && window.Shopify.theme && window.Shopify.theme.id) || '')).catch(() => '');
  check(rec, 'served by the preview theme', themeId === PREVIEW, `Shopify.theme.id ${themeId || 'unknown'}`);
};
const discountHref = (path) => `/discount/${EVENT_CODE}?redirect=${encodeURIComponent(path)}`;
// Follows a link after the event's end, before the end timer has run: the page's clock is moved
// past the end (its timers keep real time, so the timer stays days away) and the element is
// clicked. The landing page is a stand-in. Returns where the click went.
const followAfterEnd = async (page, endIso, selector, landing) => {
  await page.route(landing, (route) => route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><title>stand-in landing</title>' }));
  await page.evaluate((endMs) => {
    const offset = endMs + 60000 - Date.now();
    const real = Date.now.bind(Date);
    Date.now = () => real() + offset;
  }, Date.parse(endIso));
  await Promise.all([
    page.waitForURL(landing, { timeout: 8000 }).catch(() => {}),
    page.evaluate((sel) => { const el = document.querySelector(sel); if (el) el.click(); }, selector).catch(() => {}),
  ]);
  return new URL(page.url());
};

// The surfaces in every feed state, in one browser with the usual (hidden) scrollbar.
async function eventSurfaces(browser) {
  const context = await openContext(browser, null, { timezoneId: LONDON });

  // A planned event: the seal names it with dates built from the timestamps; nothing else shows.
  const nextStart = utcDay(10, 0, 0, 0);
  const nextEnd = utcDay(13, 23, 59, 59);
  await visit(context, 'event-next', `${BASE}/`, async (page, rec) => {
    await servedByPreview(page, rec);
    const seal = await page.evaluate(readSeal);
    const bar = await page.evaluate(readEventBar);
    const modal = await page.evaluate(readModal);
    const dates = nextDates(nextStart, nextEnd, LONDON);
    check(rec, 'a planned event: the seal names it with its dates in the visitor\'s time zone', seal && !seal.hidden && seal.text.includes(`Next: ${EVENT_NAME}`) && seal.text.includes(dates), seal ? `${seal.text} :: expected ${dates}` : 'no seal');
    check(rec, 'a planned event: no bar line and no offer', !bar.visible && !(modal && modal.open), `bar ${bar.visible}, modal ${modal && modal.open}`);
  }, false, eventStandIn({ active: false, next: { key: 'stand-in', name: EVENT_NAME, startsAt: nextStart, endsAt: nextEnd, startsLabel: 'LABEL-THE-THEME-MUST-NOT-PRINT', endsLabel: 'LABEL-THE-THEME-MUST-NOT-PRINT' } }));

  // A running event whose end has passed: no surface may state the offer.
  await visit(context, 'event-ended', `${BASE}/`, async (page, rec) => {
    await servedByPreview(page, rec);
    const seal = await page.evaluate(readSeal);
    const bar = await page.evaluate(readEventBar);
    const modal = await page.evaluate(readModal);
    check(rec, 'an event past its end: no bar line, no offer modal, no seal offer', !bar.visible && !(modal && modal.open) && !(seal && !seal.hidden && seal.text.includes(EVENT_CODE)), `bar ${bar.visible}, modal ${modal && modal.open}, seal ${seal ? (seal.hidden ? 'hidden' : seal.text) : 'none'}`);
  }, false, eventStandIn(() => runningEvent({ endsAt: new Date(Date.now() - 60000).toISOString() })));

  // Malformed fields: each one is dropped, the offer still opens, nothing prints "[object Object]".
  await visit(context, 'event-bad-fields', `${BASE}/`, async (page, rec) => {
    await servedByPreview(page, rec);
    const modal = await page.evaluate(readModal);
    check(rec, 'malformed fields: the offer still opens with its own heading and the settings chips', modal && modal.open && modal.heading === '15% off everything' && modal.chips > 0, modal ? `open ${modal.open}, heading "${modal.heading}", ${modal.chips} chips` : 'no modal');
    check(rec, 'malformed fields: nothing malformed is printed', modal && !/\[object Object\]|\b42\b/.test(modal.text), modal ? modal.text.slice(0, 160) : 'no modal');
  }, false, eventStandIn(runningEvent({ chips: 'Cat trees', headline: { text: 'x' }, subline: 42, name: 42 })));

  // A signed-in customer whose orders already used this code (the code is once per customer):
  // the offer stays closed; the bar still announces the event to everyone.
  await visit(context, 'event-code-used', `${BASE}/`, async (page, rec) => {
    await servedByPreview(page, rec);
    await page.waitForTimeout(1500);
    const modal = await page.evaluate(readModal);
    const bar = await page.evaluate(readEventBar);
    check(rec, 'a customer who already used the code is not offered it', modal && !modal.open && bar.visible, `modal ${modal && modal.open}, bar ${bar.visible}`);
  }, false, eventStandIn(runningEvent(), { delayMs: 1000, usedCodes: `WELCOME10,${EVENT_CODE.toLowerCase()}` }));

  // The seal appearing late on a phone moves nothing (it is positioned absolutely at every width).
  await visit(context, 'event-next-phone', `${BASE}/`, async (page, rec) => {
    await servedByPreview(page, rec);
    const seal = await page.evaluate(readSeal);
    const cls = await page.evaluate(() => (typeof window.__cls === 'number' ? +window.__cls.toFixed(4) : null)).catch(() => null);
    check(rec, 'at 390px the seal shows the planned event once the feed answers', seal && !seal.hidden && seal.text.includes(`Next: ${EVENT_NAME}`), seal ? seal.text : 'no seal');
    check(rec, 'at 390px no layout shift when the seal appears after first paint (CLS below 0.05)', cls !== null && cls < 0.05, `CLS ${cls}`);
  }, false, eventStandIn({ active: false, next: { key: 'stand-in', name: EVENT_NAME, startsAt: nextStart, endsAt: nextEnd } }, { delayMs: 2000, viewport: { width: 390, height: 844 } }));

  // An event that ends while the page is open: everything stating it goes away at the end.
  let endsAt = null;
  await visit(context, 'event-ends-now', `${BASE}/`, async (page, rec) => {
    await servedByPreview(page, rec);
    const before = await page.evaluate(readEventBar);
    check(rec, 'an event ending soon shows until its end', before.visible, `bar ${before.visible}`);
    await page.waitForTimeout(Math.max(0, Date.parse(endsAt) - Date.now()) + 2000);
    const bar = await page.evaluate(readEventBar);
    const modal = await page.evaluate(readModal);
    const seal = await page.evaluate(readSeal);
    check(rec, 'at its end the bar line, the open offer and the seal offer go away without a reload', !bar.visible && !(modal && modal.open) && !(seal && !seal.hidden && seal.text.includes(EVENT_CODE)), `bar ${bar.visible}, modal ${modal && modal.open}, seal ${seal ? (seal.hidden ? 'hidden' : seal.text) : 'none'}`);
    const pills = await page.evaluate(readCardPills);
    check(rec, 'at its end every card pill goes back to its block\'s own badge, or to none', pillsAtOwn(pills), pillSummary(pills));
  }, false, eventStandIn(() => { endsAt = new Date(Date.now() + 25000).toISOString(); return runningEvent({ endsAt }); }));

  // The bar's switch (T21) is the no-deploy rollback during an event, so it takes the offer
  // off the card pills too (T39). The seal has its own setting and still shows the offer here,
  // which proves the event was running while the pills kept their own badges.
  await visit(context, 'event-bar-off', `${BASE}/`, async (page, rec) => {
    await servedByPreview(page, rec);
    const bar = await page.evaluate(readEventBar);
    const seal = await page.evaluate(readSeal);
    check(rec, 'bar switch off: no bar line is rendered, and the seal still states the running offer', !bar.rendered && seal && !seal.hidden && seal.state === 'active' && seal.text.includes(EVENT_CODE), `bar rendered ${bar.rendered}, seal ${seal ? (seal.hidden ? 'hidden' : seal.text) : 'none'}`);
    const pills = await page.evaluate(readCardPills);
    check(rec, 'bar switch off: every card pill keeps its block\'s own badge, or none, while the event runs', pillsAtOwn(pills), pillSummary(pills));
  // No dismissWelcome: it is stored for the whole context and would keep event-running's offer closed.
  }, false, eventStandIn(runningEvent(), { barOff: true }));

  // A running event, answering 2 s late so the line lands after first paint, as it does for real.
  const discountAsked = [];
  const ends = utcDay(3, 23, 59, 59);
  await visit(context, 'event-running', `${BASE}/`, async (page, rec) => {
    await servedByPreview(page, rec);
    check(rec, 'http 200', rec.status === 200, `status ${rec.status}`);
    const bar = await page.evaluate(readEventBar);
    const cls = await page.evaluate(() => (typeof window.__cls === 'number' ? +window.__cls.toFixed(4) : null)).catch(() => null);
    const end = endText(ends, LONDON);
    rec.eventBar = bar;
    check(rec, 'the bar line shows the offer, the code, the name and the end in the visitor\'s time zone', bar.visible && bar.label === `15% off everything with code ${EVENT_CODE}, ${EVENT_NAME}, until ${end}.`,`"${bar.label}" :: end expected "${end}"`);
    check(rec, 'the bar line\'s accessible name starts with its visible offer', bar.label.startsWith(bar.offerText) && bar.offerText === '15% off everything', `offer "${bar.offerText}"`);
    check(rec, 'the bar line applies the code on the way to all products', bar.href === discountHref(ALL_PRODUCTS), bar.href);
    check(rec, 'the bar line: one line, icon first, code whole (1280px)', barLayoutProblems(bar).length === 0, barLayoutProblems(bar).join('; ') || 'ok');
    check(rec, 'no layout shift when the event lands after first paint (CLS below 0.05)', cls !== null && cls < 0.05, `CLS ${cls}`);
    check(rec, 'the worker\'s prose labels are never printed', !(await page.evaluate(() => document.body.innerText.includes('LABEL-THE-THEME-MUST-NOT-PRINT'))));
    // The seal's offer line takes the end only while the whole line fits the seal (52 characters).
    const seal = await page.evaluate(readSeal);
    const sealBase = `15% off with code ${EVENT_CODE}`;
    const sealOffer = `${sealBase} until ${end}`.length <= 52 ? `${sealBase} until ${end}` : sealBase;
    check(rec, 'the seal names the running event and states its offer', seal && !seal.hidden && seal.state === 'active' && seal.text.includes(EVENT_NAME) && seal.text.endsWith(sealOffer), seal ? `"${seal.text}" :: expected to end "${sealOffer}"` : 'no seal');
    // T39: every home collection card's pill states the event's offer while it runs.
    const pills = await page.evaluate(readCardPills);
    check(rec, 'every home collection card pill reads "15% off with code" while the event runs', pills.length > 0 && pills.every((p) => !p.hidden && p.text === '15% off with code'), pillSummary(pills));
    const modal = await page.evaluate(readModal);
    check(rec, 'the offer opens with the heading, the code and the end in the visitor\'s time zone', modal && modal.open && modal.heading === '15% off everything' && modal.code === EVENT_CODE && modal.ends === `Ends at ${end}`, modal ? `open ${modal.open}, "${modal.heading}", "${modal.code}", "${modal.ends}"` : 'no modal');
    check(rec, 'the offer\'s browse link applies the code on the way', modal && modal.browse === discountHref(ALL_PRODUCTS), modal ? modal.browse : 'no modal');
    // T28: before the feed answers (it answers 2 s late here) the seal shows nothing at all.
    const sealAtStart = await page.evaluate(() => window.__sealAtStart);
    check(rec, 'before the feed answers, the seal is hidden and states nothing', sealAtStart && sealAtStart.hidden === true, sealAtStart ? `hidden ${sealAtStart.hidden}, "${sealAtStart.text}"` : 'no seal');
    // T29: the eyebrow names the event and welcomes no one in particular.
    check(rec, 'the offer\'s eyebrow names the event', modal && modal.eyebrow === EVENT_NAME && !/welcome to/i.test(modal.text), modal ? `"${modal.eyebrow}"` : 'no modal');
    // T30: the dialog takes focus on open; the Tab trap keeps focus inside from there, and Tab reaches the search field.
    check(rec, 'the offer focuses its dialog, not the search field', modal && modal.focus === 'dialog', modal ? `focus ${modal.focus}` : 'no modal');
    // Start from the dialog itself whatever the open did, so this tests the trap, not the open.
    await page.evaluate(() => { const d = document.querySelector('.welcome-modal__dialog'); if (d) d.focus(); });
    await page.keyboard.press('Shift+Tab');
    const back = await page.evaluate(readModal);
    check(rec, 'Shift+Tab from the dialog stays inside the offer', back && back.focus === 'inside', back ? `focus ${back.focus}` : 'no modal');
    await page.evaluate(() => { const d = document.querySelector('.welcome-modal__dialog'); if (d) d.focus(); });
    await page.keyboard.press('Tab');
    await page.keyboard.press('Tab');
    const reached = await page.evaluate(() => (document.activeElement ? document.activeElement.matches('[data-welcome-input]') : false));
    check(rec, 'Tab from the dialog reaches the search field', reached, `active ${reached ? 'search field' : 'elsewhere'}`);
    // Last, because it leaves the page: a chip navigates through the discount route with its query kept.
    const chip = await page.locator('[data-welcome-chip]').first().getAttribute('data-welcome-chip').catch(() => null);
    if (chip) {
      await Promise.all([page.waitForURL(/\/discount\//, { timeout: 8000 }).catch(() => {}), page.locator('[data-welcome-chip]').first().click().catch(() => {})]);
    }
    const asked = discountAsked[0] ? new URL(discountAsked[0]) : null;
    check(rec, 'a chip navigates through the discount route with its search kept', Boolean(chip) && asked && `${asked.pathname}${asked.search}` === discountHref(`/search?q=${encodeURIComponent(chip)}`), asked ? `${asked.pathname}${asked.search}` : `chip ${chip}, no discount request`);
  }, false, eventStandIn(runningEvent({ endsAt: ends }), { delayMs: 2000, discountAsked }));
  await context.close();

  // The same event for a visitor in New York: the end is 18:59 there, not 23:59.
  const newYork = await openContext(browser, null, { timezoneId: NEW_YORK });
  const afterEndAsked = [];
  const chipAfterEndAsked = [];
  await visit(newYork, 'event-new-york', `${BASE}/`, async (page, rec) => {
    await servedByPreview(page, rec);
    const bar = await page.evaluate(readEventBar);
    const modal = await page.evaluate(readModal);
    const end = endText(ends, NEW_YORK);
    check(rec, 'a New York visitor reads the end in New York time, on the bar and in the offer', bar.label.endsWith(`until ${end}.`) && modal && modal.ends === `Ends at ${end}`, `bar "${bar.label}", offer "${modal && modal.ends}" :: expected ${end}`);
    // Last, because it leaves the page.
    const landed = await followAfterEnd(page, ends, '[data-event-link]', /\/collections\/all(\?|$)/);
    check(rec, 'past the end, the bar link goes on without the code even before the end timer runs', landed.pathname === ALL_PRODUCTS && afterEndAsked.length === 0, `${landed.pathname}${landed.search}, discount asked ${afterEndAsked.length}`);
  }, false, eventStandIn(runningEvent({ endsAt: ends }), { discountAsked: afterEndAsked }));
  await visit(newYork, 'event-chip-after-end', `${BASE}/`, async (page, rec) => {
    await servedByPreview(page, rec);
    const chip = await page.locator('[data-welcome-chip]').first().getAttribute('data-welcome-chip').catch(() => null);
    const landed = await followAfterEnd(page, ends, '[data-welcome-chip]', /\/search\?/);
    check(rec, 'past the end, an offer chip goes on to its search without the code even before the end timer runs', Boolean(chip) && `${landed.pathname}${landed.search}` === `/search?q=${encodeURIComponent(chip)}` && chipAfterEndAsked.length === 0, `chip ${chip}: ${landed.pathname}${landed.search}, discount asked ${chipAfterEndAsked.length}`);
  }, false, eventStandIn(runningEvent({ endsAt: ends }), { discountAsked: chipAfterEndAsked }));
  await newYork.close();

  // Shopify's cookie banner comes first. Which branch runs depends on where the browser is:
  // a UK visitor gets the banner, a US runner does not. The branch is recorded either way.
  const fresh = await openContext(browser, null, { timezoneId: LONDON });
  await visit(fresh, 'event-consent', `${BASE}/`, async (page, rec) => {
    await servedByPreview(page, rec);
    const consent = await page.evaluate(() => new Promise((resolve) => {
      setTimeout(() => resolve({ api: false }), 4000);
      if (!window.Shopify || typeof window.Shopify.loadFeatures !== 'function') { resolve({ api: false }); return; }
      window.Shopify.loadFeatures([{ name: 'consent-tracking-api', version: '0.2' }], (error) => {
        if (error) { resolve({ api: false }); return; }
        const p = window.Shopify.customerPrivacy;
        const a = p.currentVisitorConsent() || {};
        resolve({ api: true, waiting: p.shouldShowBanner() === true && ['marketing', 'analytics', 'preferences'].every((k) => a[k] === '') });
      });
    }));
    rec.consentBranch = consent.api ? (consent.waiting ? 'banner waiting' : 'no banner waiting') : 'consent API unavailable';
    const first = await page.evaluate(readModal);
    if (consent.api && consent.waiting) {
      check(rec, 'while the cookie banner waits, the offer stays closed', first && !first.open, `modal ${first && first.open}`);
      await acceptCookies(page);
      await page.waitForTimeout(1500);
      const after = await page.evaluate(readModal);
      check(rec, 'once the visitor answers the banner, the offer opens', after && after.open, `modal ${after && after.open}`);
    } else if (consent.api) {
      check(rec, 'no cookie banner waiting: the offer opens after 3 s', first && first.open, `modal ${first && first.open}`);
    } else {
      check(rec, 'consent API unavailable: the offer stays closed (fails closed)', first && !first.open, `modal ${first && first.open}`);
    }
    check(rec, `consent branch exercised: ${rec.consentBranch} (informational)`, true, rec.consentBranch, false);
  }, false, eventStandIn(runningEvent({ endsAt: ends })), { keepConsentBanner: true });
  await fresh.close();

  await eventMarkets(browser);

  // Shopify's banner and consent API blocked, as a privacy blocker does (both are served from the
  // shop's own /cdn/shopifycloud/, measured 2026-11-14): the theme cannot learn whether a banner
  // waits, so the offer stays closed in every region (fails closed, the accepted trade-off).
  const blockedConsent = await openContext(browser, null, { timezoneId: LONDON });
  const standIn = eventStandIn(runningEvent({ endsAt: ends }));
  await visit(blockedConsent, 'event-consent-blocked', `${BASE}/`, async (page, rec) => {
    await servedByPreview(page, rec);
    await page.waitForTimeout(2500);
    const modal = await page.evaluate(readModal);
    check(rec, 'consent script blocked: the offer stays closed past its 3 s trigger', modal && !modal.open, `modal ${modal && modal.open}`);
  }, false, async (page) => {
    await standIn(page);
    await page.route(/\/cdn\/shopifycloud\/(consent-tracking-api|privacy-banner)\//, (route) => route.abort());
  }, { keepConsentBanner: true });
  await blockedConsent.close();

  // The real feed's shape, read once in control mode: a malformed field is caught here before
  // a visitor meets it (the stand-ins above prove the theme survives one; this proves none is sent).
  if (!BLOCK) {
    const rec = { name: 'event-feed', url: EVENT_FEED_URL, checks: [], consoleErrors: [], codeErrors: [], blocked: [] };
    const plain = await browser.newContext();
    try {
      const r = await backgroundRequest(plain, 'event feed', 'get', EVENT_FEED_URL);
      const body = await r.json().catch(() => null);
      const iso = (v) => typeof v === 'string' && Number.isFinite(Date.parse(v));
      const str = (v) => typeof v === 'string' && v.trim().length > 0;
      const problems = [];
      if (!body || typeof body !== 'object') problems.push('not a JSON object');
      else {
        if (typeof body.active !== 'boolean') problems.push('active is not a boolean');
        if (body.active === true) {
          if (!str(body.code)) problems.push('code');
          if (!iso(body.endsAt)) problems.push('endsAt (an end the theme can state)');
          if ('pctOff' in body && !(Number(body.pctOff) > 0)) problems.push('pctOff');
          for (const k of ['name', 'headline', 'subline', 'endsLabel']) if (k in body && typeof body[k] !== 'string') problems.push(k);
          if ('chips' in body && !(Array.isArray(body.chips) && body.chips.every((c) => typeof c === 'string'))) problems.push('chips');
        }
        if (body.next != null) {
          if (typeof body.next !== 'object' || !str(body.next.name)) problems.push('next.name');
          for (const k of ['startsAt', 'endsAt']) if (k in body.next && !iso(body.next[k])) problems.push(`next.${k}`);
        }
        // markets (Entry 68): "all" or a non-empty list of market handles, wherever it is sent.
        const marketsOk = (m) => m === 'all' || (Array.isArray(m) && m.length > 0 && m.every(str));
        if ('markets' in body && !marketsOk(body.markets)) problems.push('markets');
        if (body.next && typeof body.next === 'object' && 'markets' in body.next && !marketsOk(body.next.markets)) problems.push('next.markets');
        if ('generatedAt' in body && !iso(body.generatedAt)) problems.push('generatedAt');
      }
      rec.status = r.status();
      rec.feed = body;
      check(rec, 'the real event feed has the shape the theme reads', r.status() === 200 && problems.length === 0, problems.join(', ') || `status ${r.status()}, active ${body && body.active}`);
    } finally {
      await plain.close();
    }
    results.pages.push(rec);
  }
}

// Footer newsletter (Entry 70). Shopify sends the visitor back with ?customer_posted=true after a
// signup and ?contact_posted=true after a contact message, so the two results are read from those
// addresses: nothing is submitted and no customer is created.
const readNewsletter = () => {
  const f = document.querySelector('form.footer-newsletter');
  const r = f && f.querySelector('[data-newsletter-result]');
  return {
    id: f ? f.id : '',
    field: Boolean(f && f.querySelector('input[type="email"][name="contact[email]"]')),
    result: r ? r.textContent.replace(/\s+/g, ' ').trim() : '',
    shown: Boolean(r && r.getClientRects().length),
    contact: Boolean(document.querySelector('#ContactForm .contact-confirm')),
  };
};
async function newsletterResult(context) {
  for (const [name, query, thanks] of [
    ['newsletter-idle', '', false],
    ['newsletter-thanks', '?customer_posted=true', true],
    ['newsletter-after-contact', '?contact_posted=true', false],
  ]) {
    await visit(context, name, `${BASE}/${query}`, async (page, rec) => {
      await servedByPreview(page, rec);
      const n = await page.evaluate(readNewsletter);
      const got = `form "${n.id}", field ${n.field}, result "${n.result}", contact thanks ${n.contact}`;
      if (thanks) check(rec, 'after a signup the footer thanks the visitor and asks them to confirm by email', n.shown && /check your email/i.test(n.result) && !n.contact, got);
      else check(rec, 'the footer shows the signup field and no thanks', n.field && !n.shown, got);
    }, false);
  }
}

// Markets (Entry 68), its own function so ONLY=markets can run it alone.
async function eventMarkets(browser) {
  const nextStart = utcDay(10, 0, 0, 0);
  const nextEnd = utcDay(13, 23, 59, 59);
  const ends = utcDay(3, 23, 59, 59);
  // Markets (Entry 68): the feed's `markets` is "all", a list of market handles, or absent. An
  // event limited to other markets shows nowhere on the page; one whose list holds this page's
  // market (read from the page, since the runner's market depends on where it runs) shows as
  // usual; "all" and a list with no usable handle keep today's behaviour. Each visit has its own
  // code, in its own context, so no earlier offer's "seen" mark can keep a modal closed.
  const OUT = ['no-such-market'];
  const marketCtx = await openContext(browser, null, { timezoneId: LONDON });
  let here = '';
  await visit(marketCtx, 'event-market-next-other', `${BASE}/`, async (page, rec) => {
    await servedByPreview(page, rec);
    here = await page.evaluate(() => { const b = document.querySelector('[data-market-handle]'); return b ? b.getAttribute('data-market-handle').trim() : ''; });
    check(rec, 'the page states its market (data-market-handle)', Boolean(here), here || 'no data-market-handle');
    await page.waitForTimeout(1500);
    const seal = await page.evaluate(readSeal);
    check(rec, 'a planned event limited to other markets: the seal does not name it', !(seal && !seal.hidden && seal.text.includes('Next:')), seal ? (seal.hidden ? 'hidden' : seal.text) : 'no seal');
  }, false, eventStandIn({ active: false, next: { key: 'stand-in', name: EVENT_NAME, startsAt: nextStart, endsAt: nextEnd, markets: OUT } }));
  const marketCase = async (name, code, markets, shown) => {
    const ctx = await openContext(browser, null, { timezoneId: LONDON });
    await visit(ctx, name, `${BASE}/`, async (page, rec) => {
      await servedByPreview(page, rec);
      await page.waitForTimeout(3500); // past the offer's 3 s trigger
      const bar = await page.evaluate(readEventBar);
      const seal = await page.evaluate(readSeal);
      const modal = await page.evaluate(readModal);
      const pills = await page.evaluate(readCardPills);
      const sealOffer = Boolean(seal && !seal.hidden && seal.text.includes(code));
      const got = `markets ${JSON.stringify(markets)}, page ${here || 'none'}: bar ${bar.visible}, seal ${seal ? (seal.hidden ? 'hidden' : seal.text) : 'none'}, modal ${modal && modal.open}, ${pillSummary(pills)}`;
      if (shown) {
        check(rec, `markets ${JSON.stringify(markets)}: the bar line, the seal offer and the offer modal show`, bar.visible && sealOffer && Boolean(modal && modal.open), got);
      } else {
        check(rec, `markets ${JSON.stringify(markets)}: no bar line, no seal offer, no offer modal, card pills at their own badges`, !bar.visible && !sealOffer && !(modal && modal.open) && pillsAtOwn(pills), got);
      }
    }, false, eventStandIn(runningEvent({ code, endsAt: ends, ...(markets === undefined ? {} : { markets }) })));
    await ctx.close();
  };
  await marketCase('event-market-other', 'MARKETOUT1', OUT, false);
  // This page's handle, padded and uppercased: the theme compares trimmed and lowercased.
  await marketCase('event-market-here', 'MARKETHERE1', ['no-such-market', ` ${(here || 'no-handle-read').toUpperCase()} `], true);
  await marketCase('event-market-all', 'MARKETALL1', 'all', true);
  await marketCase('event-market-empty', 'MARKETNONE1', [], true);
  await marketCtx.close();
}

// The bar line at six widths, in the browser that keeps its scrollbar: as tall as the idle bar at
// every width (so nothing moves), one line, code whole, also for a long event name.
async function eventBarWidths(browser) {
  const context = await openContext(browser, null, { timezoneId: LONDON });
  const idle = {};
  const sweep = async (page) => {
    const out = {};
    for (const w of EVENT_WIDTHS) {
      await page.setViewportSize({ width: w, height: 900 });
      await page.waitForTimeout(300);
      out[w] = await page.evaluate(readEventBar);
    }
    return out;
  };
  await visit(context, 'event-idle', `${BASE}/`, async (page, rec) => {
    await servedByPreview(page, rec);
    const seal = await page.evaluate(readSeal);
    check(rec, 'nothing running or planned: the seal hides', seal && seal.hidden, seal ? seal.text : 'no seal');
    const widths = await sweep(page);
    for (const w of EVENT_WIDTHS) idle[w] = widths[w].barHeight;
    check(rec, 'nothing running: no bar line at any width', EVENT_WIDTHS.every((w) => !widths[w].visible), EVENT_WIDTHS.map((w) => `${w}:${widths[w].barHeight}px`).join(' '));
    const pills = await page.evaluate(readCardPills);
    check(rec, 'nothing running: each card pill shows its block\'s own badge, or none', pillsAtOwn(pills), pillSummary(pills));
    // The bar never moves by itself (Entry 60): the old phone marquee looped with no way to pause
    // it (WCAG 2.2.2). On phones the benefits are a strip the visitor swipes to the end.
    const strip = [];
    for (const w of [390, 320]) {
      await page.setViewportSize({ width: w, height: 900 });
      await page.waitForTimeout(300);
      const before = await page.evaluate(readStrip);
      await page.waitForTimeout(1500);
      const after = await page.evaluate(readStrip);
      strip.push({ w, moved: Math.round(after.x - before.x), anim: before.anim, end: await page.evaluate(stripEndReachable) });
    }
    check(rec, 'the bar never moves by itself, and on phones it swipes to the end of its last item', strip.every((s) => s.moved === 0 && s.anim === 'none' && s.end.ok),
      strip.map((s) => `${s.w}px: moved ${s.moved}px, animation ${s.anim}, end reachable ${s.end.ok} (last item ${s.end.lastW}px, bar ${s.end.barW}px)`).join(' | '));
  }, false, eventStandIn({ active: false }));
  for (const [name, label] of [[EVENT_NAME, 'event-widths'], [EVENT_LONG_NAME, 'event-long-name']]) {
    await visit(context, label, `${BASE}/`, async (page, rec) => {
      await servedByPreview(page, rec);
      const widths = await sweep(page);
      rec.eventWidths = widths;
      const heights = EVENT_WIDTHS.filter((w) => Math.abs(widths[w].barHeight - idle[w]) > 1).map((w) => `${w}px: ${idle[w]} -> ${widths[w].barHeight}`);
      check(rec, `the bar is as tall with the event as without it at ${EVENT_WIDTHS.join(', ')}px`, heights.length === 0, heights.join(' | ') || EVENT_WIDTHS.map((w) => `${w}:${widths[w].barHeight}px`).join(' '));
      const layout = EVENT_WIDTHS.map((w) => [w, barLayoutProblems(widths[w])]).filter(([, p]) => p.length).map(([w, p]) => `${w}px: ${p.join(', ')}`);
      check(rec, 'one line, icon first, code whole at every width', layout.length === 0, layout.join(' | ') || EVENT_WIDTHS.map((w) => `${w}:${widths[w].parts.join('+') || 'offer+code'}`).join(' '));
      const cutAt = (keep) => EVENT_WIDTHS.filter((w) => keep(w) && widths[w].offerCut).map((w) => `${w}px`);
      check(rec, 'the offer itself is never cut short from 360px up', cutAt((w) => w >= 360).length === 0, cutAt((w) => w >= 360).join(', ') || 'none');
      check(rec, 'the offer below 360px (informational)', cutAt((w) => w < 360).length === 0, cutAt((w) => w < 360).join(', ') || 'not cut', false);
    }, false, eventStandIn(runningEvent({ name }), { dismissWelcome: true }));
  }
  await context.close();
}

(async () => {
  const browser = await chromium.launch();

  // ONLY=events runs just the storewide event checks, for iterating on them without asking the
  // storefront for every page (it throttles a machine that asks for many in a row). CI runs all.
  // ONLY=markets runs just the market checks (Entry 68): five home page visits.
  if (process.env.ONLY === 'markets') {
    await eventMarkets(browser);
    await browser.close();
    finish();
    return;
  }
  // ONLY=newsletter runs just the footer signup's result check (Entry 70): three home page visits.
  if (process.env.ONLY === 'newsletter') {
    const newsletterContext = await openContext(browser, null);
    await newsletterResult(newsletterContext);
    await newsletterContext.close();
    await browser.close();
    finish();
    return;
  }
  // ONLY=overseas runs just the overseas card and preview check (Entry 71). Every supplier answer
  // is a stand-in: opening a real preview imports that product into the store.
  if (process.env.ONLY === 'overseas') {
    const overseasContext = await openContext(browser, null);
    await overseasNotes(overseasContext, 'overseas', 'sisal');
    await overseasContext.close();
    await browser.close();
    finish();
    return;
  }
  if (process.env.ONLY === 'events') {
    await eventSurfaces(browser);
    await browser.close();
    const barOnly = await chromium.launch({ ignoreDefaultArgs: ['--hide-scrollbars'] });
    await eventBarWidths(barOnly);
    await barOnly.close();
    finish();
    return;
  }
  // ONLY=share runs just the share and search metadata check (four background requests).
  if (process.env.ONLY === 'share') {
    const shareContext = await openContext(browser, null);
    await shareMarkup(shareContext);
    await shareContext.close();
    await browser.close();
    finish();
    return;
  }
  // ONLY=fields runs the form field edge check on the pages that carry the theme's fields:
  // home (header search, footer, contact and welcome modals), a product page and the contact page.
  if (process.env.ONLY === 'fields') {
    const fieldsContext = await openContext(browser, null);
    let firstProduct = null;
    await visit(fieldsContext, 'home', `${BASE}/`, async (page) => {
      firstProduct = await page.locator('a[href*="/products/"]').first().getAttribute('href').catch(() => null);
    });
    if (firstProduct) await visit(fieldsContext, 'product', new URL(firstProduct, BASE).href);
    await visit(fieldsContext, 'contact', `${BASE}/pages/contact`);
    await fieldsContext.close();
    await browser.close();
    finish();
    return;
  }

  const context = await openContext(browser, null);

  // Home: with the feed unreachable the hero seal stays hidden and states nothing (PRD T28).
  await visit(context, 'home', `${BASE}/`, async (page, rec) => {
    const badge = (await text(page, '[data-event-badge]')).replace(/\s+/g, ' ').trim();
    const badgeVisible = await page.locator('[data-event-badge]:visible').count();
    if (BLOCK) check(rec, 'hero seal hidden while the feed is unreachable, with no copy of its own', badgeVisible === 0 && badge === '', `${badgeVisible} visible, "${badge}"`);
    else rec.heroBadge = badge;
    // Entry 55: the footer's Affiliates link goes straight to the worker's form, and no
    // link anywhere on the page still points at the retired /pages/affiliates.
    const aff = await page.evaluate(() => ({
      footer: [...document.querySelectorAll('footer.site-footer a')].filter((a) => a.textContent.trim() === 'Affiliates').map((a) => a.getAttribute('href')),
      retired: document.querySelectorAll('a[href*="/pages/affiliates"]').length,
    })).catch(() => ({ footer: [], retired: -1 }));
    check(rec, 'footer Affiliates link goes straight to the application form', aff.footer.length === 1 && /\/apps\/pawscout\/affiliate\/apply$/.test(aff.footer[0] || ''), `${aff.footer.length} link(s): ${aff.footer.join(' ') || 'none'}`);
    check(rec, 'no link to the retired /pages/affiliates', aff.retired === 0, `${aff.retired} link(s)`);
    // T31: one preconnect to PawScout's origin, matching the feed's anonymous fetch.
    const pre = await page.evaluate(() => {
      const src = document.body.getAttribute('data-storewide-event-src') || '';
      const links = Array.from(document.querySelectorAll('link[rel="preconnect"]')).filter((l) => src.startsWith(l.getAttribute('href') || '\u0000'));
      return { count: links.length, anonymous: links.length === 1 && links[0].crossOrigin === 'anonymous', src };
    });
    check(rec, 'one preconnect to the event feed\'s origin, anonymous like the fetch', pre.count === 1 && pre.anonymous, `${pre.count} matching, anonymous ${pre.anonymous}, feed ${pre.src}`);
    // The line is rendered hidden and shows only for a running event, which a blocked feed can never report.
    if (BLOCK) check(rec, 'no announcement event line', (await count(page, '[data-announcement-event]:visible')) === 0);
    check(rec, 'collection showcase cards', (await count(page, '.category-showcase .commerce-grid > *')) > 0);
    check(rec, 'product cards on the home page', (await count(page, '.commerce-grid .commerce-card')) > 0);
    await deliveryPromise(page, rec);
    await countrySelector(page, rec);
    // The trust strip never moves by itself at 900px and below (Entry 64): its loop paused only on
    // a mouse hover (WCAG 2.2.2). There the visitor swipes through the five cards once. On desktop
    // the loop stays, with both copies laid out, and the copy is hidden from screen readers.
    const desk = await page.evaluate(readTrust);
    check(rec, 'on desktop the trust strip keeps its loop, both copies laid out, the copy hidden from screen readers', desk.anim === 'trust-marquee' && desk.shown === 10 && desk.dupAria === 'true', `animation ${desk.anim}, ${desk.shown} cards laid out, copy aria-hidden ${desk.dupAria}`);
    const trust = [];
    for (const w of [900, 390, 320]) {
      await page.setViewportSize({ width: w, height: 900 });
      await page.waitForTimeout(300);
      const before = await page.evaluate(readTrust);
      await page.waitForTimeout(1500);
      const after = await page.evaluate(readTrust);
      trust.push({ w, moved: Math.round(after.x - before.x), ...before, end: await page.evaluate(trustEndReachable) });
    }
    await page.setViewportSize({ width: 1280, height: 900 });
    check(rec, 'at 900px and below the trust strip never moves by itself: five cards, the first in full view, swiped to the end of the last', trust.every((s) => s.moved === 0 && s.anim === 'none' && s.shown === 5 && s.firstLeft >= 0 && s.fade === 'none' && s.end.ok),
      trust.map((s) => `${s.w}px: moved ${s.moved}px, animation ${s.anim}, ${s.shown} cards, first at ${s.firstLeft}px, fade ${s.fade}, end reachable ${s.end.ok} (last ${s.end.lastW}px, bar ${s.end.barW}px)`).join(' | '));
  });

  await newsletterResult(context);

  // Collection, and the first product in it.
  let productUrl = null;
  await visit(context, 'collection', `${BASE}/collections/pet-toys`, async (page, rec) => {
    const cards = await count(page, '.commerce-grid .commerce-card');
    check(rec, 'collection grid has products', cards > 0, `${cards} cards`);
    const hrefs = await page.locator('a[href^="/products/"]').evaluateAll((as) => [...new Set(as.map((a) => a.getAttribute('href').split('?')[0]))]);
    for (const href of hrefs.slice(0, 8)) {
      const r = await backgroundRequest(context, 'product lookup', 'get', `${BASE}${href}.js`);
      const p = r.ok() ? await r.json() : null;
      if (p && p.available) { productUrl = href; break; }
    }
    check(rec, 'an available product exists in the grid', Boolean(productUrl), productUrl || 'none of the first 8 are available');
  });

  let variantId = null;
  await visit(context, 'product', `${BASE}${productUrl || '/products/automatic-ball-launcher-for-dogs'}`, async (page, rec) => {
    check(rec, 'add-to-cart form present', (await count(page, 'form[action*="/cart/add"]')) > 0);
    variantId = await page.locator('form[action*="/cart/add"] [name="id"]').first().inputValue().catch(() => null);
    check(rec, 'variant id resolvable', Boolean(variantId), variantId || 'none');
    const banner = (await text(page, '.pdp-delivery-banner')).replace(/\s+/g, ' ').trim();
    check(rec, 'availability banner rendered', banner.length > 0, banner.slice(0, 120));
    const addonsHidden = await page.locator('[data-pawscout-pdp-addons][hidden]').count();
    if (BLOCK) check(rec, 'add-on row stays hidden', addonsHidden === 1);
    else rec.addonRowHidden = addonsHidden === 1;
    // Rule 3 of the contract: internal sourcing is never customer-visible (PRD R5).
    const detailsText = await page.locator('[data-details-modal]').first().evaluate((el) => el.textContent || '').catch(() => '');
    check(rec, 'product details never name the supplier', !/Fulfilled by/i.test(detailsText), detailsText.replace(/\s+/g, ' ').trim().slice(0, 100));
    rec.pawscoutPid = await page.locator('meta[name="pawscout-pid"]').getAttribute('content').catch(() => null);
    // The delivery estimate a GB shopper reads is the one the order carries (owner ruling
    // 2026-09-22: the product's own figure where it has one). Before the ruling the page
    // showed the origin's figure and the order the product's, so they disagreed on five
    // products; this holds for whichever product the grid offered.
    const estimate = await page.evaluate(() => {
      const li = [...document.querySelectorAll('.delivery-info li')].map((e) => e.textContent.replace(/\s+/g, ' ').trim());
      const shown = (li.find((t) => /days to your door/.test(t)) || '').match(/Estimated (\S+) days/);
      const prop = document.querySelector('input[name="properties[Estimated delivery]"]');
      return { shown: shown ? shown[1] : null, order: prop ? prop.value.replace(/ days$/, '') : null };
    });
    rec.deliveryEstimate = estimate;
    if (estimate.order !== null) check(rec, 'the delivery estimate on the page is the one the order carries', estimate.shown === estimate.order, `page ${estimate.shown}, order ${estimate.order}`);
  });

  // Search: a thin native grid is exactly where the proxy would add ghost cards.
  // The search's own matches are the cards before the grid's first separator; after it come the
  // Liquid 'Suggested' cards (a term that hits a keyword rule) and the supplier's ghosts. They are
  // compared with the count the same render prints in data-have, not with the picker's earlier
  // request: the catalogue's answer can move between the two (run 35994930886, 2026-09-24:
  // "fountain" read 3 for the picker, then the page rendered 5 and said 5).
  // The real request to the worker is recorded in both modes (blocked mode aborts it after it is
  // made), and in control mode the real cards are read for a price (Entry 62).
  const thin = await pickThinSearchTerm(context);
  const searchAsked = [];
  const recordSearch = (page) => page.on('request', (r) => { if (/\/apps\/pawscout\/search/.test(r.url())) searchAsked.push(r.url()); });
  await visit(context, 'search', `${BASE}/search?q=${encodeURIComponent(thin.term)}&type=product`, async (page, rec) => {
    if (!BLOCK) await page.locator('.pawscout-ghost').first().waitFor({ timeout: 8000 }).catch(() => {});
    const grid = await page.evaluate(() => {
      const host = document.querySelector('[data-pawscout-search]');
      let matches = 0;
      for (const n of document.querySelectorAll('.search-results-grid .commerce-card, .search-results-grid .search-suggested-sep')) {
        if (n.classList.contains('search-suggested-sep')) break;
        if (!n.classList.contains('pawscout-ghost')) matches += 1;
      }
      return { matches, have: host ? parseInt(host.getAttribute('data-have'), 10) : null };
    });
    const ghosts = await count(page, '.pawscout-ghost');
    rec.searchTerm = thin.term;
    rec.nativeCount = grid.matches;
    rec.pageCount = grid.have;
    rec.pickerCount = thin.have;
    rec.ghostCount = ghosts;
    check(rec, 'native results rendered', grid.matches > 0 && grid.matches === grid.have, `${grid.matches} search matches rendered, the page says ${grid.have} (the picker read ${thin.have})`);
    // A term that is no longer thin when the page renders leaves the ghost path untested.
    check(rec, 'search term still thin when the page rendered (informational)', grid.have >= 1 && grid.have <= 3, `"${thin.term}": the picker read ${thin.have}, the page ${grid.have}`, false);
    if (BLOCK) check(rec, 'no supplier ghost cards', ghosts === 0, `${ghosts} ghost cards`);
    check(rec, 'no empty-state message', (await count(page, '.search-empty')) === 0);
    // The theme asks only when the grid is thin, so a term that rendered 4 or more leaves this
    // informational rather than failing for a catalogue change.
    const thinNow = grid.have >= 1 && grid.have <= 3;
    check(rec, `the search asks the worker for cards without a price${thinNow ? '' : ' (informational: the grid was not thin)'}`, searchAsked.length > 0 && searchAsked.every((u) => new URL(u).searchParams.get('noprice') === '1'), searchAsked.map((u) => new URL(u).search).join(' | ') || 'not asked', thinNow);
    if (!BLOCK) {
      const priced = await page.evaluate((reSource) => [...document.querySelectorAll('.pawscout-ghost')].map((c) => c.textContent.replace(/\s+/g, ' ').trim()).filter((t, i) => new RegExp(reSource).test(t) || document.querySelectorAll('.pawscout-ghost')[i].querySelector('.commerce-price-row, .pawscout-price')), MONEY_TEXT_RE.source);
      check(rec, "the worker's own supplier cards show no price", priced.length === 0, `${ghosts} supplier cards, ${priced.length} with a price${priced.length ? `: ${priced[0].slice(0, 90)}` : ''}`);
    }
  }, true, recordSearch);
  await supplierPrices(context, 'prices');
  await overseasNotes(context, 'overseas', thin.term);

  let articleUrl = null;
  await visit(context, 'blog', `${BASE}/blogs/guides`, async (page, rec) => {
    const n = await count(page, '.blog-grid > *');
    check(rec, 'blog grid has articles', n > 0, `${n} entries`);
    articleUrl = await page.locator('a[href^="/blogs/guides/"]').first().getAttribute('href').catch(() => null);
  });

  await visit(context, 'article', `${BASE}${articleUrl || '/blogs/guides'}`, async (page, rec) => {
    const body = await text(page, '#MainContent');
    check(rec, 'article body rendered', body.trim().length > 500, `${body.trim().length} chars`);
    rec.shopThisGuideCards = await count(page, '.commerce-grid .commerce-card');
  });

  await visit(context, 'contact', `${BASE}/pages/contact`, async (page, rec) => {
    check(rec, 'contact form present', (await count(page, 'form[action^="/contact"]')) > 0);
  });

  await shareMarkup(context);

  // Affiliates (owner decision 2026-11-20, Entry 55): the footer links straight to the
  // worker's application form, which carries the programme copy itself. The Shopify page
  // /pages/affiliates (PRD T10) repeated that copy and was retired. The link is the theme's
  // and is checked on the home visit; the form is the worker's, so it is informational here
  // (with the worker blocked it cannot render, which the owner accepted).
  await visit(context, 'affiliate', `${BASE}/apps/pawscout/affiliate/apply`, async (page, rec) => {
    check(rec, 'affiliate form renders (worker dependency, informational)', rec.status === 200, `status ${rec.status}`, false);
    // The form's title is the theme's (Entry 59): Shopify gives an app-proxy page the shop's name
    // as page_title, and a shared link's preview reads the HTML as served, never the worker's
    // document.title, so the title is read from the served HTML. It needs the page rendered,
    // which it is not while the worker is blocked.
    if (rec.status !== 200) return;
    const r = await backgroundRequest(context, 'affiliate html', 'get', rec.url);
    const html = await r.text();
    const themeId = (html.match(/Shopify\.theme\s*=\s*\{[^}]*?"id":(\d+)/) || [])[1] || '';
    // Whether Shopify wraps an app-proxy page in a preview theme is not documented. When it
    // does not, a preview run cannot prove the title, so the check is informational there.
    const provable = !PREVIEW || themeId === PREVIEW;
    if (PREVIEW) check(rec, 'served by the preview theme (app proxy, informational)', themeId === PREVIEW, `Shopify.theme.id ${themeId || 'unknown'}`, false);
    const title = decodeAttr((html.match(/<title>([^<]*)<\/title>/) || [])[1] || '').trim();
    const shareTitles = [...html.matchAll(SHARE_META_RE)].filter((m) => m[1] === 'og:title' || m[1] === 'twitter:title').map((m) => decodeAttr(m[2]));
    check(rec, `the application form is titled "${AFFILIATE_TITLE}" in the tab and in shared-link previews${provable ? '' : ' (informational: not served by the preview theme)'}`,
      r.status() === 200 && title.startsWith(`${AFFILIATE_TITLE} - `) && shareTitles.length === 2 && shareTitles.every((t) => t === AFFILIATE_TITLE),
      `status ${r.status()}, title "${title}", share ${shareTitles.map((t) => `"${t}"`).join(', ') || 'none'}`, provable);
    const descriptions = [...html.matchAll(SHARE_META_RE)].filter((m) => ['description', 'og:description', 'twitter:description'].includes(m[1])).map((m) => `${m[1]}=${decodeAttr(m[2])}`);
    check(rec, `the application form describes the programme in search results and shared-link previews${provable ? '' : ' (informational: not served by the preview theme)'}`,
      descriptions.length === 3 && descriptions.every((d) => d.endsWith(`=${AFFILIATE_DESCRIPTION}`)),
      descriptions.map((d) => d.slice(0, 90)).join(' | ') || 'none', provable);
  }, false);

  // Cart and checkout with a real line in the basket, then clear it.
  if (variantId) {
    const add = await backgroundRequest(context, 'cart add', 'post', `${BASE}/cart/add.js`, { form: { id: variantId, quantity: '1' } });
    await visit(context, 'cart', `${BASE}/cart`, async (page, rec) => {
      check(rec, 'cart/add.js accepted the line', add.ok(), `status ${add.status()}`);
      check(rec, 'cart line rendered', (await count(page, '.cart-items')) > 0);
      check(rec, 'checkout button present', (await count(page, 'button[name="checkout"]')) > 0);
    });
    await visit(context, 'checkout', `${BASE}/checkout`, async (page, rec) => {
      const where = page.url().replace(BASE, '').slice(0, 70);
      check(rec, 'checkout reachable', /\/checkouts\//.test(page.url()) && rec.status === 200, where);
      check(rec, 'checkout has no stock problem', !/stock-problems/.test(page.url()), where);
    }, false);
    await backgroundRequest(context, 'cart clear', 'post', `${BASE}/cart/clear.js`).catch(() => {});
  }

  // A sparse market (PRD T19). The worker keeps products out of a market's catalogue unless
  // they can be delivered there, so a collection can be empty for that visitor. Both checks
  // hold however full the market is: a block either shows products or is left out, and a
  // collection page shows either a grid or the message, never an empty grid.
  const sparse = await openContext(browser, SPARSE_MARKET);
  const cc = SPARSE_MARKET.toLowerCase();
  await visit(sparse, `home-${cc}`, `${BASE}/`, async (page, rec) => {
    rec.country = await page.evaluate(() => (window.Shopify && window.Shopify.country) || null).catch(() => null);
    check(rec, `visitor is in the ${SPARSE_MARKET} market (informational)`, rec.country === SPARSE_MARKET, `Shopify.country ${rec.country}`, false);
    const blocks = await count(page, '.category-block');
    const filled = await count(page, '.category-block:has(.commerce-card)');
    check(rec, 'every collection block on show has products', blocks > 0 && blocks === filled, `${filled} of ${blocks} blocks have cards`);
    check(rec, 'no merchant hint on the storefront', (await count(page, '.category-showcase .empty-category')) === 0);
    await deliveryPromise(page, rec);
    await countrySelector(page, rec);
    await noUkDeliveryClaim(page, rec);
  });
  await visit(sparse, `collection-${cc}`, `${BASE}/collections/pet-toys`, async (page, rec) => {
    const cards = await count(page, '.commerce-grid .commerce-card');
    const message = (await text(page, '.empty-category')).replace(/\s+/g, ' ').trim();
    rec.cards = cards;
    check(rec, 'a grid of products or the empty message, never neither', cards > 0 || message.length > 0, cards > 0 ? `${cards} cards` : message.slice(0, 120));
    if (cards === 0) check(rec, 'empty message offers the products that are available', (await count(page, '.empty-category a[href]')) === 1);
    await noUkDeliveryClaim(page, rec);
  });
  await supplierPrices(sparse, `prices-${cc}`);
  await sparse.close();

  // The country switch, end to end, as a visitor with no cookie does it: choose a country in
  // the footer, land back on the same page and query in that market, then choose the UK again.
  const switcher = await openContext(browser, null);
  const startPath = '/collections/all?sort_by=price-ascending';
  await visit(switcher, 'switch', `${BASE}${startPath}`, async (page, rec) => {
    const state = () => page.evaluate(() => {
      const select = document.querySelector('[data-country-select]');
      const promise = document.querySelector('[data-delivery-promise]');
      return {
        country: (window.Shopify && window.Shopify.country) || null,
        where: window.location.pathname + window.location.search,
        promise: promise ? promise.textContent.trim() : '',
        selected: select ? select.value : null,
        name: select && select.selectedOptions[0] ? select.selectedOptions[0].textContent.trim().replace(/\s*\(.*$/, '') : '',
      };
    });
    const choose = async (code) => {
      await Promise.all([
        page.waitForNavigation({ waitUntil: 'load', timeout: 45000 }),
        page.selectOption('[data-country-select]', code, { timeout: 8000 }),
      ]);
      return state();
    };
    const before = await state();
    check(rec, 'a visitor with no cookie starts in the GB market', before.country === 'GB' && before.selected === 'GB', `Shopify.country ${before.country}, selected ${before.selected}`);
    let after = null;
    try { after = await choose(SPARSE_MARKET); } catch (e) { rec.switchError = String(e).slice(0, 160); }
    check(rec, `choosing ${SPARSE_MARKET} moves the visitor to that market`, after && after.country === SPARSE_MARKET && after.selected === SPARSE_MARKET, after ? `Shopify.country ${after.country}, selected ${after.selected}` : rec.switchError);
    check(rec, 'the visitor stays on the page and query they were on', after && after.where === startPath, after ? after.where : 'no navigation');
    check(rec, 'the delivery promise names the chosen country', after && after.name.length > 0 && after.promise.includes(after.name) && !/\bUK\b/.test(after.promise), after ? `${after.promise} (chosen: ${after.name})` : 'no navigation');
    let back = null;
    try { back = await choose('GB'); } catch (e) { rec.switchBackError = String(e).slice(0, 160); }
    check(rec, 'choosing the United Kingdom brings the UK promise back', back && back.country === 'GB' && /\bUK\b/.test(back.promise), back ? `Shopify.country ${back.country}, ${back.promise}` : rec.switchBackError);
  });
  await switcher.close();

  // The storewide event surfaces in every feed state (PRD phase 5).
  await eventSurfaces(browser);

  await browser.close();

  // Layout, in a browser that keeps its scrollbar (see layoutFits).
  const barBrowser = await chromium.launch({ ignoreDefaultArgs: ['--hide-scrollbars'] });
  await layoutFits(barBrowser, 'layout-home', `${BASE}/`);
  await layoutFits(barBrowser, 'layout-pdp', `${BASE}${productUrl || '/products/automatic-ball-launcher-for-dogs'}`);
  await eventBarWidths(barBrowser);
  await barBrowser.close();

  finish();
})().catch((e) => { console.error(e); process.exit(2); });

function finish() {
  const file = path.join(OUT, `independence-${MODE}.json`);
  fs.writeFileSync(file, JSON.stringify(results, null, 2));
  let total = 0;
  let passed = 0;
  for (const p of results.pages) {
    for (const c of p.checks) {
      total += 1;
      if (c.ok) passed += 1;
      const mark = c.ok ? 'ok  ' : (c.hard ? 'FAIL' : 'info');
      console.log(`${mark} ${p.name.padEnd(10)} ${c.name}${c.detail ? ` :: ${c.detail}` : ''}`);
    }
    if (p.blocked.length) console.log(`     ${p.name.padEnd(10)} blocked requests: ${p.blocked.length}`);
    if (p.resourceErrorLines) console.log(`     ${p.name.padEnd(10)} browser resource-load error lines: ${p.resourceErrorLines}`);
    if (p.platformErrorLines) console.log(`     ${p.name.padEnd(10)} Shopify platform console errors (not theme code): ${p.platformErrorLines}`);
    if (p.platformSourceErrorLines) console.log(`     ${p.name.padEnd(10)} console errors logged by Shopify's own scripts (not theme code): ${p.platformSourceErrorLines}`);
    if (p.turnstileErrorLines) console.log(`     ${p.name.padEnd(10)} Cloudflare Turnstile console errors (not theme code): ${p.turnstileErrorLines}`);
    if (p.name === 'search') console.log(`     ${p.name.padEnd(10)} term=${p.searchTerm} native=${p.nativeCount} page=${p.pageCount} picker=${p.pickerCount} ghost=${p.ghostCount}`);
  }
  // A retried refusal passes the run, so it is printed where a reader of a green run sees it:
  // the log, and on GitHub a warning on the run's summary page.
  for (const r of results.retries) {
    const then = r.notRetried ? `not retried (${r.notRetried})` : `then ${r.retryError ? `no answer again (${r.retryError})` : (r.retryStatus === null ? 'no response' : r.retryStatus)} after ${r.pauseMs / 1000} s`;
    const first = r.error ? `gave no answer (${r.error})` : `answered ${r.status}`;
    const line = `${r.page} ${first} at ${r.at}, ${then} (${Object.entries(r.headers).map(([k, v]) => `${k}: ${v}`).join('; ') || 'no identifying headers'})`;
    console.log(`     refused    ${line}`);
    if (process.env.GITHUB_ACTIONS) console.log(`::warning title=Storefront refused a request (${MODE})::${line}`);
  }
  console.log(`\n${MODE}: ${passed}/${total} checks passed, ${hardFailures} hard failure(s); details in ${file}`);
  process.exit(BLOCK && hardFailures ? 1 : 0);
}
