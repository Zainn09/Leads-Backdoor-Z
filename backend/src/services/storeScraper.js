import axios from 'axios';
import * as cheerio from 'cheerio';
import Bottleneck from 'bottleneck';
import config, { randomUserAgent } from '../config.js';
import logger from '../utils/logger.js';
import { withRetry } from '../utils/retry.js';
import {
  extractPrimaryEmail,
  extractPrimaryPhone,
  extractFooterHtml,
  extractHeaderHtml,
  extractFloatingCallHtml,
  sanitizeHtmlForExtraction,
  isGmailAddress,
  extractGmailAddress,
  hasPhoneEvidence,
  extractBestGuessPhone,
  extractPrimaryPhoneStrict,
  extractPrimaryEmailStrict,
} from './extractors.js';
import { withPage } from './browserPool.js';

// Rate limiter shared across all outbound store requests to avoid hammering any single host too fast
const limiter = new Bottleneck({
  maxConcurrent: config.storeConcurrency,
  minTime: config.minRequestIntervalMs,
});

const CONTACT_LINK_PATTERN = /contact|support|reach[-_\s]?us|customer[-_\s]?service|help|get[-_\s]?in[-_\s]?touch|speak[-_\s]?to[-_\s]?us|talk[-_\s]?to[-_\s]?us|say[-_\s]?hell?o|say[-_\s]?hey|drop[-_\s]?us[-_\s]?a[-_\s]?line|here[-_\s]?to[-_\s]?help|help[-_\s]?cent(?:er|re)|support[-_\s]?cent(?:er|re)|enquir(?:y|ies)|inquir(?:y|ies)|\bquery\b|ask[-_\s]?a[-_\s]?question|get[-_\s]?in[-_\s]?contact|reach[-_\s]?out|connect[-_\s]?with[-_\s]?us|our[-_\s]?team|kontakt|contacto|contactez[-_\s]?nous/i;
const ABOUT_LINK_PATTERN = /about[-_]?us|about/i;

// Third, weakest tier: many stores with a physical location or in-person
// service (salons, skincare studios, pop-ups) publish their real phone
// number on a page that isn't labelled "Contact" at all — e.g. "Book an
// Appointment", "Our Locations", "Store Locator", "Visit Us", "Services".
// Also includes weaker/generic phrases (FAQs, "Need Help?", "Questions?")
// that sometimes carry contact info but are too generic/noisy to trust as
// a strong-tier match on their own.
// Only used after the two stronger tiers above have both been tried, and
// still bounded by the same MAX_CONTACT_ATTEMPTS cap below, so it adds no
// extra requests for stores that already resolve via Contact/About.
const LOCATION_LINK_PATTERN = /store[-_\s]?locator|find[-_\s]?us|visit[-_\s]?us|our[-_\s]?location|\blocations?\b|book(?:[-_\s]?an?)?[-_\s]?appointment|\bbook[-_\s]?now\b|opening[-_\s]?hours|\bservices?\b|\bfaqs?\b|need[-_\s]?help|\bquestions?\b/i;

// The store's own linked social/map profiles are checked only as a last
// resort, and only when the store itself links to them — we never search
// for or guess a profile URL, and we never pull from a cache or any
// third-party dataset. Everything here is a live fetch of a URL the
// business itself published on its own site.
const FACEBOOK_LINK_PATTERN = /facebook\.com\//i;
const FACEBOOK_UTILITY_PATTERN = /facebook\.com\/(sharer|share\.php|dialog|plugins|tr\?)/i;
// A Facebook GROUP (facebook.com/groups/...) is a community discussion space,
// not an official business listing — anyone can post in it, so a phone
// number appearing there can't be reliably attributed to the store itself.
// A Facebook PAGE (facebook.com/<pagename>, no "/groups/") is the business's
// own official profile and its "About"/Page-info phone number is just as
// trustworthy as one on the store's own website, so it's fine to extract
// phone from Pages — only Groups need to be excluded from phone extraction.
const FACEBOOK_GROUP_PATTERN = /facebook\.com\/groups\//i;

// Common Shopify contact-page paths to try directly if no contact link could
// be found on the page itself (many themes put a "Contact" link only in a
// mobile menu, a JS-rendered nav, or don't link it in the footer at all).
const GUESSED_CONTACT_PATHS = [
  '/pages/contact',
  '/pages/contact-us',
  '/pages/contact-us-1',
  '/pages/customer-service',
  '/pages/support',
  '/contact',
  '/contact-us',
  '/pages/store-locator',
  '/pages/locations',
  '/pages/visit-us',
];

async function fetchHtml(url) {
  const response = await axios.get(url, {
    timeout: config.requestTimeoutMs,
    maxRedirects: 5,
    headers: {
      'User-Agent': randomUserAgent(),
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'en-US,en;q=0.9',
    },
    validateStatus: (status) => status >= 200 && status < 400,
  });
  return response.data;
}

/**
 * Fallback fetch using a headless browser for JS-rendered stores where
 * axios returns a shell page with no useful content.
 *
 * Uses a single shared browser instance (see browserPool.js) and only opens
 * a lightweight page/tab per call, instead of launching a brand-new Chrome
 * process for every store. Launching a full browser per store is what was
 * previously starving the Node event loop and causing the frontend's
 * progress-poll requests to time out under load.
 */
async function fetchHtmlWithPuppeteer(url) {
  return withPage(async (page) => {
    await page.setUserAgent(randomUserAgent());
    await page.goto(url, { waitUntil: 'networkidle2', timeout: config.requestTimeoutMs * 2 });
    return page.content();
  });
}

function looksLikeThinPage(html) {
  if (!html) return true;
  const textLength = html.replace(/<[^>]*>/g, '').trim().length;
  return textLength < 200;
}

function isShopifyStore(html) {
  if (!html) return false;
  const signals = [
    'cdn.shopify.com',
    'Shopify.theme',
    'shopify-features',
    'myshopify.com',
    'x-shopid',
    '/cdn/shop/',
  ];
  return signals.some((s) => html.includes(s));
}

function extractStoreName(html, url) {
  const $ = cheerio.load(html);
  const ogSiteName = $('meta[property="og:site_name"]').attr('content');
  if (ogSiteName && ogSiteName.trim()) return ogSiteName.trim();

  const title = $('title').first().text();
  if (title && title.trim()) {
    // Titles are often "Store Name – Tagline" or "Store Name | Tagline"
    return title.split(/[-–|]/)[0].trim();
  }

  const h1 = $('h1').first().text();
  if (h1 && h1.trim()) return h1.trim();

  try {
    return new URL(url).hostname.replace('www.', '');
  } catch {
    return url;
  }
}

/**
 * Finds all plausible contact/support-style page links on a page, sorted by
 * priority: pages whose link text/href explicitly say "contact"/"support"
 * come first (most likely to have a phone/email), "about us" style links
 * come last (often no contact info at all, just a brand story).
 * Returns a de-duplicated list of absolute URLs.
 */
function findContactPageUrls(html, baseUrl) {
  const strong = [];
  const weak = [];
  const weakest = [];
  const seen = new Set();

  // Only ever follow a "contact"/"about"/"location"-style link that points
  // back at the store's OWN domain. Without this check, a footer "site by…"
  // credit, partner badge, ad, or leftover template link pointing at some
  // unrelated third-party site (which may itself have a "Contact" link) gets
  // treated as if it were the store's own contact page — and that
  // third-party business's address/phone/email then gets extracted and
  // reported as if it belonged to the store being scraped. www./non-www are
  // treated as equivalent; anything else (a different registrable domain,
  // or a different subdomain) is rejected.
  let baseHostname;
  try {
    baseHostname = new URL(baseUrl).hostname.replace(/^www\./i, '').toLowerCase();
  } catch {
    baseHostname = null;
  }

  try {
    const $ = cheerio.load(html);
    $('a[href]').each((_, el) => {
      const href = $(el).attr('href') || '';
      const text = $(el).text() || '';
      if (!href || href.startsWith('#') || href.startsWith('mailto:') || href.startsWith('tel:')) return;

      let absolute;
      try {
        absolute = new URL(href, baseUrl).toString();
      } catch {
        return;
      }
      if (seen.has(absolute)) return;

      if (baseHostname) {
        let linkHostname;
        try {
          linkHostname = new URL(absolute).hostname.replace(/^www\./i, '').toLowerCase();
        } catch {
          return;
        }
        if (linkHostname !== baseHostname) return;
      }

      if (CONTACT_LINK_PATTERN.test(href) || CONTACT_LINK_PATTERN.test(text)) {
        seen.add(absolute);
        strong.push(absolute);
      } else if (ABOUT_LINK_PATTERN.test(href) || ABOUT_LINK_PATTERN.test(text)) {
        seen.add(absolute);
        weak.push(absolute);
      } else if (LOCATION_LINK_PATTERN.test(href) || LOCATION_LINK_PATTERN.test(text)) {
        seen.add(absolute);
        weakest.push(absolute);
      }
    });
  } catch {
    // ignore parse errors, fall through to whatever was collected (likely empty)
  }

  return [...strong, ...weak, ...weakest];
}

/**
 * Finds the store's own linked Facebook Page on a page — only a real link
 * the business itself put on its own site (footer, header, "Find us" block,
 * etc.), never a guessed or search-derived URL. Utility links (share
 * buttons, tracking pixels, embed dialogs) are filtered out since those
 * aren't the store's own profile page.
 *
 * NOTE: Google Maps listing scraping was removed here on purpose — an
 * unauthenticated fetch of a Maps listing page returns almost no usable
 * server-rendered content, and what little text-based content came back
 * frequently included nearby/unrelated business data with no way to tell it
 * apart from the target store's own info, which was leaking wrong phone/
 * email results into scrapes. Facebook Page scraping is kept since a
 * store's own official Page is a link the store itself published.
 */
function findSocialAndMapLinks(html, baseUrl) {
  const facebook = [];
  const seen = new Set();

  try {
    const $ = cheerio.load(html);
    $('a[href]').each((_, el) => {
      const href = $(el).attr('href') || '';
      if (!href || href.startsWith('#') || href.startsWith('mailto:') || href.startsWith('tel:')) return;

      let absolute;
      try {
        absolute = new URL(href, baseUrl).toString();
      } catch {
        return;
      }
      if (seen.has(absolute)) return;

      if (FACEBOOK_LINK_PATTERN.test(absolute) && !FACEBOOK_UTILITY_PATTERN.test(absolute)) {
        seen.add(absolute);
        facebook.push(absolute);
      }
    });
  } catch {
    // ignore parse errors, fall through to whatever was collected (likely empty)
  }

  return { facebook };
}

/**
 * Fetches a URL live (axios first, headless-browser fallback if the page
 * looks JS-rendered/thin) and returns raw HTML, or null if both attempts
 * fail. Used for the store's own homepage, contact/about pages, and its
 * linked Facebook/Google Maps profiles — always a real, live network
 * request, never a cache or a fabricated result.
 */
async function fetchPageBestEffort(url) {
  try {
    const html = await withRetry(() => fetchHtml(url), {
      retries: 1,
      baseDelayMs: 500,
      label: `fetch ${url}`,
    });
    if (!looksLikeThinPage(html)) return html;
    try {
      const rendered = await fetchHtmlWithPuppeteer(url);
      return rendered && !looksLikeThinPage(rendered) ? rendered : html;
    } catch {
      return html;
    }
  } catch (err) {
    logger.debug(`Axios fetch failed for ${url}: ${err.message}`);
    try {
      return await fetchHtmlWithPuppeteer(url);
    } catch (err2) {
      logger.debug(`Puppeteer fallback also failed for ${url}: ${err2.message}`);
      return null;
    }
  }
}

// How many EXTRA times to re-scrape a store when phone and/or email came
// back "Not found" on the first pass. Real-world cause: the info genuinely
// IS on the page, but that particular fetch hit a slow/half-rendered
// response, a momentary block, or a flaky network blip, so the extractors
// had nothing to find that one time. A second, completely fresh attempt
// (new request, new random User-Agent, sometimes landing on Puppeteer where
// the first attempt didn't) often succeeds where the first one didn't.
// Only retries when something is still missing — a store that already came
// back with BOTH phone and email is never re-scraped.
const NOT_FOUND_RETRY_ATTEMPTS = 1;
const NOT_FOUND_RETRY_DELAY_MS = 900;

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Scrapes a single candidate store URL and returns a structured lead, or null if
 * the site isn't a usable/valid Shopify store.
 */
// `isCancelled` is an optional () => boolean callback (see scrapeOrchestrator.js)
// checked at every stage boundary below so a cancelled job stops opening new
// requests for a store as soon as possible, instead of working all the way
// through every fallback stage (contact pages, Facebook, homepage, gmail
// check, combined scan) before noticing. It never aborts a request that's
// already in flight — see browserPool.closeActivePages() for that part.
export async function scrapeStore(url, countryCode, isCancelled = () => false) {
  return limiter.schedule(() => scrapeStoreWithMissingContactRetry(url, countryCode, isCancelled));
}

async function scrapeStoreWithMissingContactRetry(url, countryCode, isCancelled = () => false) {
  if (isCancelled()) return null;

  let result = await scrapeStoreInternal(url, countryCode, isCancelled);
  if (!result) return result; // not a real Shopify store / totally unreachable — retrying won't fix that

  const missing = () => result.phoneNumber === 'Not found' || result.email === 'Not found';

  let attempts = 0;
  while (missing() && attempts < NOT_FOUND_RETRY_ATTEMPTS && !isCancelled()) {
    attempts++;
    logger.debug(
      `[${url}] Phone and/or email still "Not found" after attempt ${attempts} — re-scraping once more before giving up.`
    );
    await delay(NOT_FOUND_RETRY_DELAY_MS);
    if (isCancelled()) break;

    let retryResult;
    try {
      retryResult = await scrapeStoreInternal(url, countryCode, isCancelled);
    } catch (err) {
      logger.debug(`[${url}] Retry attempt ${attempts} failed: ${err.message}`);
      break;
    }
    if (!retryResult) break; // retry couldn't even re-confirm it's a Shopify store — keep what we already had

    // Merge field-by-field: whichever attempt actually found a given field
    // wins. A successful first-pass value is NEVER overwritten by a second
    // "Not found" — this only ever fills in gaps, never loses information.
    if (result.phoneNumber === 'Not found' && retryResult.phoneNumber !== 'Not found') {
      result.phoneNumber = retryResult.phoneNumber;
      result.phoneNumberIsBestGuess = retryResult.phoneNumberIsBestGuess;
      result.phoneSource = retryResult.phoneSource;
    }
    if (result.email === 'Not found' && retryResult.email !== 'Not found') {
      result.email = retryResult.email;
      result.emailSource = retryResult.emailSource;
    }

    if (!missing()) {
      logger.debug(`[${url}] Retry found the missing contact info.`);
    }
  }

  return result;
}

async function scrapeStoreInternal(url, countryCode, isCancelled = () => false) {
  let html;
  try {
    html = await withRetry(() => fetchHtml(url), {
      retries: config.maxRetries,
      baseDelayMs: 600,
      label: `fetch ${url}`,
    });
  } catch (err) {
    logger.warn(`Axios fetch failed for ${url}, trying Puppeteer fallback: ${err.message}`);
    try {
      html = await fetchHtmlWithPuppeteer(url);
    } catch (err2) {
      logger.warn(`Puppeteer fallback also failed for ${url}: ${err2.message}`);
      return null;
    }
  }

  // If the page looks empty/thin (JS-only render), retry with Puppeteer
  if (!isCancelled() && looksLikeThinPage(html)) {
    try {
      const rendered = await fetchHtmlWithPuppeteer(url);
      if (rendered && !looksLikeThinPage(rendered)) html = rendered;
    } catch (err) {
      logger.debug(`Puppeteer render retry failed for ${url}: ${err.message}`);
    }
  }

  if (!isShopifyStore(html)) {
    logger.debug(`Skipping non-Shopify site: ${url}`);
    return null;
  }

  // Strip inline JS/CSS/SVG/comments and cap size ONCE here, then reuse this
  // single cleaned copy for every extraction step below. Previously each
  // extractor (name, footer, phone, email) ran cheerio.load() and/or regex
  // scans directly on the full raw HTML independently — for a heavy Shopify
  // theme that's several full-document parses of 1-2MB+ of markup per store,
  // which is exactly the kind of synchronous CPU work that was blocking the
  // event loop long enough for the frontend's progress-poll to time out.
  const cleanHtml = sanitizeHtmlForExtraction(html);

  let origin;
  try {
    origin = new URL(url).origin;
  } catch {
    origin = url;
  }
  const homepageUrl = `${origin}/`;
  const candidateIsHomepage = url === homepageUrl || url === origin;

  // homepageHtml is fetched/cached here (rather than only later, in step 4)
  // specifically so the store NAME can always be read off the real
  // homepage. When the URL we landed on is a deep page (a product page
  // from a Catalog-search result, a category/collection page, a blog post,
  // etc.), its <title>/<h1> describe THAT page, not the business — e.g. a
  // product-page title like "Bassano Parquet Easy BP Easy Ten Pepper
  // 10/3x192x1175/2350 mm" instead of the store's actual brand name, which
  // only lives in the homepage's <title>/og:site_name. If this fetch
  // succeeds it's reused below (step 4) instead of being fetched twice.
  let homepageHtml = null;
  if (!candidateIsHomepage && !isCancelled()) {
    const rawHomepageHtml = await fetchPageBestEffort(homepageUrl);
    if (rawHomepageHtml) homepageHtml = sanitizeHtmlForExtraction(rawHomepageHtml);
  }
  const storeName = homepageHtml
    ? extractStoreName(homepageHtml, homepageUrl)
    : extractStoreName(cleanHtml, url);

  // Every piece of HTML we actually, live-fetch gets appended here so the
  // final fallback scan sees everything gathered so far. Nothing is ever
  // added except real fetched HTML from the store's own site or its own
  // linked profiles — never a guess, never cached/third-party data.
  const allFetchedHtml = [cleanHtml];
  if (homepageHtml) allFetchedHtml.push(homepageHtml);

  let phone = null;
  let email = null;
  let phoneSource = null;
  let emailSource = null;
  const haveBoth = () => Boolean(phone && email);
  const tryExtract = (htmlChunk, sourceLabel) => {
    if (!htmlChunk) return;
    if (!phone) {
      const found = extractPrimaryPhone(htmlChunk, countryCode);
      if (found) { phone = found; phoneSource = sourceLabel; }
    }
    if (!email) {
      const found = extractPrimaryEmail(htmlChunk);
      if (found) { email = found; emailSource = sourceLabel; }
    }
  };

  // STRICT counterpart to tryExtract() — for scanning an UNSCOPED, full-page
  // chunk (not footer/header/contact-isolated) where free content (a blog
  // article, product description, review text, etc.) may contain plenty of
  // digit runs and "x@y.z"-shaped strings that have nothing to do with the
  // store's real contact info (locomotive/model numbers, match scores,
  // attendance figures, SKUs, dimensions, prices...). Only a tel: link,
  // JSON-LD structured data, an explicit "Phone:"/"Call us:" label, or a
  // real mailto: link counts — see extractPrimaryPhoneStrict/
  // extractPrimaryEmailStrict for the exact rules. Use this instead of
  // tryExtract() any time the chunk being scanned isn't already scoped to a
  // footer/header/contact-page/floating-call-button section.
  const tryExtractStrict = (htmlChunk, sourceLabel) => {
    if (!htmlChunk) return;
    if (!phone) {
      const found = extractPrimaryPhoneStrict(htmlChunk, countryCode);
      if (found) { phone = found; phoneSource = sourceLabel; }
    }
    if (!email) {
      const found = extractPrimaryEmailStrict(htmlChunk);
      if (found) { email = found; emailSource = sourceLabel; }
    }
  };

  // 1) Footer of the page we actually landed on — the most common place a
  // store's real phone/email lives. If both show up here, we stop right
  // away and don't touch any other page for this store.
  tryExtract(extractFooterHtml(cleanHtml), `${url} (footer)`);
  if (haveBoth()) {
    logger.debug(`[${url}] Found phone and email in the page's own footer — not checking any other page.`);
  }

  // 1a) Header/navbar/top-bar of the page we landed on — same priority tier
  // as the footer (checked immediately after it, before we ever fetch a
  // second page). This is where many stores print a "Call us: ..." strip
  // or a phone number right next to the logo/nav, visible the instant the
  // site opens. Previously this area was only ever picked up by the very
  // last "combined fallback scan" (step 6, after contact pages AND
  // Facebook), so a navbar number was effectively lowest priority instead
  // of one of the most reliable places to look.
  if (!haveBoth()) {
    tryExtract(extractHeaderHtml(cleanHtml), `${url} (header/navbar)`);
    if (haveBoth()) {
      logger.debug(`[${url}] Found phone and email in the page's own header/navbar — not checking any other page.`);
    }
  }

  // 1a-bis) Floating/sticky "click-to-call" widget — same priority tier as
  // the footer and header/navbar above (checked immediately after them,
  // still before we ever fetch a second page). These widgets are frequently
  // positioned as a direct child of <body> rather than living inside the
  // semantic <header>/<footer> tag, so extractHeaderHtml()/extractFooterHtml()
  // above don't catch them — but a store-authored floating call button is
  // exactly as authentic/trustworthy a source as either of those.
  if (!haveBoth()) {
    tryExtract(extractFloatingCallHtml(cleanHtml), `${url} (floating call button)`);
    if (haveBoth()) {
      logger.debug(`[${url}] Found phone and email via a floating call-button widget — not checking any other page.`);
    }
  }

  // 1b) JS-rendered content miss guard: if we still don't have a phone AND
  // the Cheerio-fetched HTML has no structural phone evidence at all (no
  // tel: link, no "Phone:"/"Tel:"/etc label anywhere on the page — see
  // hasPhoneEvidence()), the number is very likely injected client-side by
  // JS after page load rather than actually missing. Re-fetch this exact
  // URL with Puppeteer and retry extraction on the rendered HTML before
  // moving on to other pages. This is checked against the ORIGINAL raw
  // `html` (pre-sanitize) since that's what a static Cheerio fetch actually
  // saw — sanitizing only strips scripts/styles/comments, it doesn't add
  // anything a JS-rendered pass would.
  if (!phone && !hasPhoneEvidence(html) && !isCancelled()) {
    try {
      const renderedHtml = await fetchHtmlWithPuppeteer(url);
      if (renderedHtml) {
        const cleanRendered = sanitizeHtmlForExtraction(renderedHtml);
        allFetchedHtml.push(cleanRendered);
        tryExtract(extractFooterHtml(cleanRendered), `${url} (Puppeteer render, footer)`);
        if (!haveBoth()) tryExtract(extractHeaderHtml(cleanRendered), `${url} (Puppeteer render, header/navbar)`);
        if (!haveBoth()) tryExtract(extractFloatingCallHtml(cleanRendered), `${url} (Puppeteer render, floating call button)`);
        // NOTE: intentionally tryExtractStrict, not tryExtract, here — this
        // is the one point in this pipeline where we're about to scan an
        // ENTIRE re-rendered page's body (not scoped to footer/header/
        // contact), and this branch runs precisely because the page had NO
        // structural phone evidence (hasPhoneEvidence(html) was false). A
        // loose scan over free article/product body text at this point is
        // where a locomotive-number range, a match score, a SKU, or a
        // product dimension gets misread as a phone number, or a stray
        // "x@y.z"-shaped string in body text gets misread as an email — see
        // extractPrimaryPhoneStrict/extractPrimaryEmailStrict for exactly
        // what still counts (tel:/mailto:/structured-data/explicit label).
        if (!haveBoth()) tryExtractStrict(cleanRendered, `${url} (Puppeteer render, strict)`);
        if (haveBoth()) {
          logger.debug(`[${url}] Found phone/email only after a Puppeteer re-render (JS-rendered content).`);
        }
      }
    } catch (err) {
      logger.debug(`Puppeteer phone-evidence re-render failed for ${url}: ${err.message}`);
    }
  }

  // 2) Contact / Support / "Get in touch" pages first, then About Us pages
  // as a weaker fallback (see findContactPageUrls priority ordering). These,
  // together with the footer/header/floating-call-button above and the
  // Facebook Page right after, are the TOP-PRIORITY, fully-trusted sources —
  // checked before we even bother fetching the homepage, and whatever
  // phone/email they surface is accepted as-is (no extra double-check),
  // since a store's own Contact/About page is exactly the place a real
  // business address is meant to be published. Only visited while something
  // is still missing, and we stop the moment both pieces are found instead
  // of working through the rest of the list.
  const contactHtmlPages = [];
  const triedContactUrls = new Set();
  if (!haveBoth() && !isCancelled()) {
    const discoveredContactUrls = [...new Set(findContactPageUrls(cleanHtml, url))]
      .filter((u) => u !== url)
      .filter((u) => {
        // Second, independent same-domain check (findContactPageUrls already
        // enforces this internally) — belt-and-suspenders so a store's
        // "contact" page can never resolve to a different business's site.
        try {
          const uHost = new URL(u).hostname.replace(/^www\./i, '').toLowerCase();
          return uHost === origin.replace(/^https?:\/\//i, '').replace(/^www\./i, '').toLowerCase();
        } catch {
          return false;
        }
      });

    const contactCandidates = discoveredContactUrls.length > 0
      ? discoveredContactUrls
      : GUESSED_CONTACT_PATHS.map((path) => `${origin}${path}`);

    const MAX_CONTACT_ATTEMPTS = 4;
    let attempts = 0;

    for (const contactUrl of contactCandidates) {
      if (haveBoth() || attempts >= MAX_CONTACT_ATTEMPTS || isCancelled()) break;
      attempts++;
      triedContactUrls.add(contactUrl);
      const rawContactHtml = await fetchPageBestEffort(contactUrl);
      if (!rawContactHtml) continue;
      const contactHtml = sanitizeHtmlForExtraction(rawContactHtml);
      contactHtmlPages.push(contactHtml);
      allFetchedHtml.push(contactHtml);
      tryExtract(contactHtml, contactUrl);
      if (haveBoth()) {
        logger.debug(`[${url}] Found phone and email on ${contactUrl} — not checking any other page.`);
      }
    }
  }

  // 3) The store's own linked Facebook Page — same top-priority, fully-
  // trusted tier as the Contact/About pages above (checked right after
  // them, still before the homepage). We only ever follow a facebook.com
  // link the store itself published on one of the pages we already
  // fetched; we never search for or invent one, and every fetch here is a
  // live request, not cached/third-party data. Facebook pages fetched
  // anywhere below are cached here (URL -> cleaned HTML) so the
  // gmail-priority check further down never re-fetches a page we already
  // have.
  //
  // NOTE on phone attribution here: a Facebook PAGE's own "About"/Page-info
  // phone number is official, store-published info — just as trustworthy as
  // a number on the store's own site, so phone extraction runs normally on
  // it. A Facebook GROUP is different — it's a community discussion space
  // where any member can post, so a phone number appearing there can't be
  // reliably attributed to the store. Group URLs are therefore only used
  // for email extraction, never phone.
  const fetchedFacebookHtmlByUrl = new Map();
  if (!haveBoth() && !isCancelled()) {
    const linkSources = [cleanHtml, ...contactHtmlPages].filter(Boolean);
    const facebookUrls = [];
    for (const src of linkSources) {
      const { facebook } = findSocialAndMapLinks(src, url);
      facebook.forEach((f) => { if (!facebookUrls.includes(f)) facebookUrls.push(f); });
    }

    const MAX_SOCIAL_ATTEMPTS = 2;
    const socialCandidates = facebookUrls.slice(0, MAX_SOCIAL_ATTEMPTS);

    for (const socialUrl of socialCandidates) {
      if (haveBoth() || isCancelled()) break;
      const rawSocialHtml = await fetchPageBestEffort(socialUrl);
      if (!rawSocialHtml) continue;
      const socialHtml = sanitizeHtmlForExtraction(rawSocialHtml);
      fetchedFacebookHtmlByUrl.set(socialUrl, socialHtml);

      const isUnreliableForPhone = FACEBOOK_GROUP_PATTERN.test(socialUrl);
      if (!email) {
        const foundEmail = extractPrimaryEmail(socialHtml);
        if (foundEmail) { email = foundEmail; emailSource = socialUrl; }
      }
      if (!phone && !isUnreliableForPhone) {
        const foundPhone = extractPrimaryPhone(socialHtml, countryCode);
        if (foundPhone) { phone = foundPhone; phoneSource = socialUrl; }
      }

      if (haveBoth()) {
        logger.debug(`[${url}] Found remaining contact info via linked profile ${socialUrl} — stopping here.`);
      }
    }
  }

  // 4) Homepage + its footer/header/floating-call-button — only fetched if
  // we still don't have both after the top-priority sources above, and only
  // if the candidate page isn't already the homepage. Also used as one more
  // source of Contact/About links (some themes only put the Contact link in
  // the homepage nav, not on inner pages), and as one more source of a
  // linked Facebook Page if none was found yet.
  // homepageHtml was already fetched above (right after computing
  // origin/homepageUrl) so the store NAME could be read off the real
  // homepage regardless of whether phone/email were already found on the
  // landed page. Re-used here as-is — no second fetch.
  if (!haveBoth() && !candidateIsHomepage && !isCancelled()) {
    if (homepageHtml) {
      tryExtract(extractFooterHtml(homepageHtml), `${homepageUrl} (footer)`);
      if (!haveBoth()) tryExtract(extractHeaderHtml(homepageHtml), `${homepageUrl} (header/navbar)`);
      if (!haveBoth()) tryExtract(extractFloatingCallHtml(homepageHtml), `${homepageUrl} (floating call button)`);
      if (haveBoth()) {
        logger.debug(`[${url}] Found phone and email on the homepage — not checking any other page.`);
      }

      // 4a) Any Contact/About links only discoverable from the homepage nav
      // that weren't already tried above — still top-priority, trusted, and
      // still capped by the same overall attempt budget.
      if (!haveBoth()) {
        const moreContactUrls = findContactPageUrls(homepageHtml, homepageUrl)
          .filter((u) => u !== url && u !== homepageUrl && !triedContactUrls.has(u));
        const MAX_EXTRA_CONTACT_ATTEMPTS = 2;
        let extraAttempts = 0;
        for (const contactUrl of moreContactUrls) {
          if (haveBoth() || extraAttempts >= MAX_EXTRA_CONTACT_ATTEMPTS || isCancelled()) break;
          extraAttempts++;
          triedContactUrls.add(contactUrl);
          const rawContactHtml = await fetchPageBestEffort(contactUrl);
          if (!rawContactHtml) continue;
          const contactHtml = sanitizeHtmlForExtraction(rawContactHtml);
          contactHtmlPages.push(contactHtml);
          allFetchedHtml.push(contactHtml);
          tryExtract(contactHtml, contactUrl);
        }
      }

      // 4b) A Facebook Page only linked from the homepage, if none was
      // found from the landed page/contact pages above.
      if (!haveBoth() && fetchedFacebookHtmlByUrl.size === 0) {
        const { facebook } = findSocialAndMapLinks(homepageHtml, homepageUrl);
        for (const socialUrl of facebook.slice(0, 1)) {
          if (haveBoth() || isCancelled()) break;
          const rawSocialHtml = await fetchPageBestEffort(socialUrl);
          if (!rawSocialHtml) continue;
          const socialHtml = sanitizeHtmlForExtraction(rawSocialHtml);
          fetchedFacebookHtmlByUrl.set(socialUrl, socialHtml);
          const isUnreliableForPhone = FACEBOOK_GROUP_PATTERN.test(socialUrl);
          if (!email) {
            const foundEmail = extractPrimaryEmail(socialHtml);
            if (foundEmail) { email = foundEmail; emailSource = socialUrl; }
          }
          if (!phone && !isUnreliableForPhone) {
            const foundPhone = extractPrimaryPhone(socialHtml, countryCode);
            if (foundPhone) { phone = foundPhone; phoneSource = socialUrl; }
          }
        }
      }
    }
  }

  // 5) Gmail-priority check — a gmail.com address is explicitly preferred
  // over any other business email when one is available. Even when an
  // email was already found on the store's own site (footer/homepage/
  // contact page) and it is NOT a gmail.com address, we still check the
  // store's own linked Facebook Page (never a guessed/searched one) for a
  // gmail.com address and, if found, use that instead. This re-uses a
  // Facebook page already fetched in step 4 above rather than fetching it
  // again.
  if (email && !isGmailAddress(email) && !isCancelled()) {
    let facebookUrls = [];
    for (const [fbUrl] of fetchedFacebookHtmlByUrl) facebookUrls.push(fbUrl);

    if (facebookUrls.length === 0) {
      const linkSources = [cleanHtml, homepageHtml, ...contactHtmlPages].filter(Boolean);
      const seen = new Set();
      for (const src of linkSources) {
        const { facebook } = findSocialAndMapLinks(src, url);
        facebook.forEach((f) => { if (!seen.has(f)) { seen.add(f); facebookUrls.push(f); } });
      }
    }

    const MAX_GMAIL_CHECK_ATTEMPTS = 2;
    let attempts = 0;
    for (const facebookUrl of facebookUrls) {
      if (isGmailAddress(email) || attempts >= MAX_GMAIL_CHECK_ATTEMPTS || isCancelled()) break;
      attempts++;

      let facebookHtml = fetchedFacebookHtmlByUrl.get(facebookUrl);
      if (!facebookHtml) {
        const rawFacebookHtml = await fetchPageBestEffort(facebookUrl);
        if (!rawFacebookHtml) continue;
        facebookHtml = sanitizeHtmlForExtraction(rawFacebookHtml);
        fetchedFacebookHtmlByUrl.set(facebookUrl, facebookHtml);
        allFetchedHtml.push(facebookHtml);
      }

      const gmail = extractGmailAddress(facebookHtml);
      if (gmail) {
        logger.debug(`[${url}] Found a gmail.com address on ${facebookUrl} — preferring it over ${email}.`);
        email = gmail;
        emailSource = `${facebookUrl} (gmail preferred)`;
      }
    }
  }

  // 6) Absolute last resort: one final combined scan across every page we
  // actually fetched, in case a piece of info sat outside the specific
  // footer/contact text we targeted above. By this point we may have pulled
  // in weaker/generic pages (privacy-policy, terms, FAQ, "store locator",
  // etc. — see GUESSED_CONTACT_PATHS / LOCATION_LINK_PATTERN above), and
  // those very often contain a phone number or email that has NOTHING to do
  // with the store itself (a privacy-policy generator/GDPR-compliance app's
  // own support contact, a payment processor's number, a courier's contact
  // baked into boilerplate shipping-policy text, etc.).
  //
  // So this step deliberately uses the STRICT extractors instead of the
  // normal ones: a number only counts if it's a real tel: link, structured
  // JSON-LD data, or sits next to an explicit "Phone:"/"Call us:" label —
  // and an email only counts if it's a real mailto: link. A bare digit run
  // or a bare "x@y.z" string floating in the middle of boilerplate policy
  // text, with no such structural marker, is exactly the kind of false
  // positive this double-check is meant to catch and reject. Still only
  // real, live-fetched HTML — nothing invented.
  if (!haveBoth()) {
    const combinedHtml = allFetchedHtml.join('\n');
    if (!phone) {
      const foundPhone = extractPrimaryPhoneStrict(combinedHtml, countryCode);
      if (foundPhone) {
        phone = foundPhone;
        phoneSource = 'combined fallback scan (double-checked: tel:/structured-data/labeled only)';
      }
    }
    if (!email) {
      const foundEmail = extractPrimaryEmailStrict(combinedHtml);
      if (foundEmail) {
        email = foundEmail;
        emailSource = 'combined fallback scan (double-checked: mailto: link only)';
      }
    }
  }

  // 7) OPT-IN "best guess, any country" — OFF by default (see
  // config.allowBestGuessPhoneCountry / ALLOW_BEST_GUESS_PHONE_COUNTRY env
  // var). A country-code mismatch against the requested calling code isn't
  // technically wrong — it just means whatever number the store publishes
  // doesn't match what was asked for. If explicitly enabled, and every
  // targeted-country attempt above still found nothing, fall back to
  // reporting ANY valid phone number found on the page, clearly flagged as
  // a best guess rather than a confirmed match.
  let phoneIsBestGuess = false;
  if (!phone && config.allowBestGuessPhoneCountry) {
    const guess = extractBestGuessPhone(allFetchedHtml.join('\n'));
    if (guess) {
      phone = guess.number;
      phoneIsBestGuess = true;
      phoneSource = 'best guess (any country, no confirmed match for requested country code)';
      logger.debug(`[${url}] No number matched the requested country code — using best-guess number ${phone}.`);
    }
  }

  // DIAGNOSTIC LOGGING: when phone and/or email end up missing after every
  // stage above, log exactly what was tried (which/how many contact pages,
  // whether a Facebook page was checked, how many pages fed the final
  // combined scan) so a real miss can actually be traced back to a specific
  // stage from the logs, instead of the pipeline just silently returning
  // "Not found" with no trail. Only logs when something is actually
  // missing — no extra noise on stores that resolved fine.
  if (!phone || !email) {
    const missing = [!phone && 'phone', !email && 'email'].filter(Boolean).join(' + ');
    logger.warn(
      `[${url}] Missing ${missing} after full pipeline. ` +
        `Contact pages tried: ${contactHtmlPages.length} (${[...triedContactUrls].join(', ') || 'none'}). ` +
        `Facebook pages checked: ${fetchedFacebookHtmlByUrl.size} (${[...fetchedFacebookHtmlByUrl.keys()].join(', ') || 'none'}). ` +
        `Homepage fetched separately: ${homepageHtml ? 'yes' : 'no (candidate was homepage, or not needed)'}. ` +
        `Total HTML chunks in final combined scan: ${allFetchedHtml.length}.`
    );
  }

  return {
    storeName,
    websiteUrl: url,
    phoneNumber: phone || 'Not found',
    phoneNumberIsBestGuess: phoneIsBestGuess,
    email: email || 'Not found',
    phoneSource: phoneSource || null,
    emailSource: emailSource || null,
  };
}

export default { scrapeStore };