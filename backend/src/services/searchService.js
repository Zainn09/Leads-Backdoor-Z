import axios from 'axios';
import config from '../config.js';
import logger from '../utils/logger.js';
import { sleep } from '../utils/retry.js';

const EXCLUDED_DOMAINS = [
  'google.com',
  'google.',
  'bing.com',
  'youtube.com',
  'facebook.com',
  'instagram.com',
  'twitter.com',
  'x.com',
  'linkedin.com',
  'pinterest.com',
  'wikipedia.org',
  'support.google.com',
  'maps.google.com',
  'shopify.com', // exclude Shopify's own marketing pages, we want merchant stores
  'apps.shopify.com',
];

function isExcluded(url) {
  try {
    const { hostname } = new URL(url);
    return EXCLUDED_DOMAINS.some((d) => hostname.includes(d));
  } catch {
    return true;
  }
}

/**
 * ccTLD suffixes that are unambiguously tied to ONE specific country other
 * than the one being searched. Keyed by calling-code DIGITS (e.g. "44" for
 * the UK, "1" for the US/Canada/NANP).
 *
 * WHY THIS EXISTS: buildQuery() intentionally does NOT quote the country
 * name as a strict phrase (see the big comment above it), and the town name
 * alone (e.g. "Harlow") is often also a common product/collection name used
 * by stores with nothing to do with that town. Search providers therefore
 * return a real mix of genuinely-local stores AND stores from completely
 * different countries that merely happen to sell a product called "Harlow"
 * (or whatever the town is). Those wrong-country candidates then get
 * scraped for nothing — and, since their phone numbers naturally don't
 * match the requested country's calling code, they show up as confusing
 * "Not found" phone rows even though the store's own number is sitting
 * right there on the page, just for the wrong country.
 *
 * This filter removes candidates whose domain ends in a ccTLD that belongs
 * to a DIFFERENT, specific country before they're ever fetched/scraped.
 *
 * IMPORTANT — what this does NOT do, so accuracy of kept results is
 * unaffected:
 *   - It is NOT a positive allowlist. Generic/international TLDs used by
 *     stores from every country (.com, .shop, .store, .co, .net, .io, ...)
 *     are never touched — a genuine UK store on a ".com" domain is kept
 *     exactly as before.
 *   - It never touches phone/email extraction or validation in
 *     extractors.js. Every number/email that's still reported for a kept
 *     store goes through the exact same libphonenumber/regex validation as
 *     before, so this cannot cause a wrong number to be reported — it can
 *     only prevent an obviously-wrong-country store from being scraped and
 *     shown with "Not found" contact fields in the first place.
 *   - A calling code with no entry here (any country not in this curated
 *     list) is simply not filtered at all — nothing changes for it.
 */
const FOREIGN_TLD_EXCLUSIONS = {
  // Target: United Kingdom (+44)
  '44': [
    '.com.au', '.co.za', '.co.nz', '.ca', '.com.br', '.co.in', '.in',
    '.de', '.fr', '.it', '.es', '.nl', '.pl', '.se', '.dk', '.no', '.fi',
    '.jp', '.cn', '.ae', '.sg', '.mx', '.com.mx', '.co.kr', '.ru', '.ie',
  ],
  // Target: United States (+1) — deliberately does NOT exclude .ca, since
  // +1 itself is shared by the US/Canada/NANP.
  '1': [
    '.co.uk', '.com.au', '.co.za', '.co.nz', '.com.br', '.co.in', '.in',
    '.de', '.fr', '.it', '.es', '.nl', '.pl', '.se', '.dk', '.no', '.fi',
    '.jp', '.cn', '.ae', '.sg', '.co.kr', '.ru', '.ie',
  ],
};

function isForeignDomain(url, countryCodeInput) {
  if (!countryCodeInput) return false;
  const digits = String(countryCodeInput).replace(/[^\d]/g, '');
  const exclusions = FOREIGN_TLD_EXCLUSIONS[digits];
  if (!exclusions || exclusions.length === 0) return false;
  try {
    const hostname = new URL(url).hostname.toLowerCase();
    return exclusions.some((tld) => hostname.endsWith(tld));
  } catch {
    return false;
  }
}

function normalizeUrl(url) {
  try {
    const u = new URL(url);
    return `${u.protocol}//${u.hostname}${u.pathname === '/' ? '' : u.pathname}`.replace(/\/$/, '') || `${u.protocol}//${u.hostname}`;
  } catch {
    return url;
  }
}

/**
 * Builds the search query.
 *
 * BUG FIX (was missing `town`): this query used to only include the country
 * name, never the town. Since a scrape with no `maxPages` set pages through
 * ALL available results, this country-wide query alone supplied the vast
 * majority of candidate URLs — town was only added via the small, additive
 * buildZipQuery() pass below. Two different towns in the same country would
 * therefore both pull from the same big, town-agnostic result set and end
 * up with heavy overlap. `town` is now included directly in the primary
 * query so results are scoped to the requested town from the very first
 * page, not just supplemented afterwards.
 *
 * Note: the country CODE is intentionally NOT included as a quoted phrase —
 * real store pages almost never contain the literal text "+1"/"+44"/etc, so
 * quoting it caused near-zero results. The country code is instead used
 * later to filter/validate extracted phone numbers per-store.
 *
 * The country NAME, however, is a normal word stores actually use (in
 * shipping info, "based in X", regional taglines, etc.), so it's included
 * unquoted to nudge results toward that region without over-constraining
 * them the way a strict quoted phrase would.
 *
 * The TOWN is quoted (like the old zip/postal code was) since it's a much
 * more specific, low-frequency term — an unquoted town name risks matching
 * unrelated pages that just happen to contain the word somewhere.
 *
 * NICHE is also quoted, same reasoning as town — a specific enough phrase
 * (e.g. "Skincare", "Pet Supplies") that quoting scopes results toward
 * stores actually selling in that category, without needing to touch the
 * Shopify Catalog provider at all.
 */
export function buildQuery(countryCode, countryName, town, niche) {
  const parts = [
    countryName,
    '"powered by shopify"',
    niche && `"${niche}"`,
    town && `"${town}"`,
  ].filter(Boolean);
  return parts.join(' ');
}

/**
 * Google Programmable Search Engine (Custom Search JSON API).
 * Docs: https://developers.google.com/custom-search/v1/overview
 * Free tier: 100 queries/day. Each call returns up to 10 results;
 * `start` is 1-indexed and capped at 91 by the API (max 10 pages).
 */
async function fetchGooglePage(query, startIndex) {
  const { data } = await axios.get('https://www.googleapis.com/customsearch/v1', {
    params: {
      key: config.googleApiKey,
      cx: config.googleCseId,
      q: query,
      start: startIndex, // 1, 11, 21, ...
      num: 10,
    },
    timeout: config.requestTimeoutMs,
  });
  const items = data.items || [];
  return items.map((item) => item.link).filter(Boolean);
}

/**
 * Serper.dev — a commercial Google-results API. Simplest provider to set up
 * (email signup only, no cloud billing account or Azure needed).
 * Docs: https://serper.dev/playground
 * Free trial: 2500 queries, no card required.
 */
async function fetchSerperPage(query, pageNum) {
  const { data } = await axios.post(
    'https://google.serper.dev/search',
    { q: query, page: pageNum, num: 10 },
    {
      headers: {
        'X-API-KEY': config.serperApiKey,
        'Content-Type': 'application/json',
      },
      timeout: config.requestTimeoutMs,
    }
  );
  const items = data.organic || [];
  return items.map((item) => item.link).filter(Boolean);
}

/**
 * Bing Web Search API (Azure Cognitive Services).
 * Docs: https://learn.microsoft.com/en-us/bing/search-apis/bing-web-search/reference/endpoints
 * Used as a fallback when the Google CSE daily quota is exhausted or a key isn't configured.
 */
async function fetchBingPage(query, offset) {
  const { data } = await axios.get('https://api.bing.microsoft.com/v7.0/search', {
    headers: { 'Ocp-Apim-Subscription-Key': config.bingApiKey },
    params: {
      q: query,
      count: 10,
      offset,
      mkt: 'en-US',
    },
    timeout: config.requestTimeoutMs,
  });
  const items = (data.webPages && data.webPages.value) || [];
  return items.map((item) => item.url).filter(Boolean);
}

/**
 * Fetches search results for a query across both configured providers.
 * Google Custom Search runs first (if configured); if it's not configured,
 * errors out (e.g. daily quota exceeded), or simply returns fewer results
 * than requested, Bing Web Search fills in the rest (if configured).
 *
 * Returns a de-duplicated list of external result URLs (candidate Shopify stores).
 *
 * @param {string} query
 * @param {number} maxPages - max pages of 10 results to request per provider
 * @param {Function} onPageScraped - callback(pageIndex, urlsFoundSoFar) for progress reporting
 * @param {Function} isCancelled - () => boolean, checked between pages to allow early abort
 * @param {string} [countryCodeInput] - the calling code the job was searched
 *   for, e.g. "+44". Used ONLY to drop candidate URLs on an obviously
 *   wrong-country domain (see FOREIGN_TLD_EXCLUSIONS above) before they're
 *   ever scraped. Optional — pass nothing to keep the old, unfiltered
 *   behavior.
 */
export async function fetchSearchResults(
  query,
  maxPages,
  onPageScraped,
  isCancelled = () => false,
  countryCodeInput = null
) {
  const urls = new Set();
  const providerErrors = {};
  let pageIndex = 0;
  let foreignDomainsSkipped = 0;

  const addUrls = (rawUrls) => {
    let added = 0;
    for (const url of rawUrls) {
      if (isExcluded(url)) continue;
      if (isForeignDomain(url, countryCodeInput)) {
        foreignDomainsSkipped++;
        continue;
      }
      const normalized = normalizeUrl(url);
      if (!urls.has(normalized)) {
        urls.add(normalized);
        added++;
      }
    }
    return added;
  };

  // --- Serper.dev (easiest setup — recommended primary) ---
  if (config.serperApiKey) {
    for (let i = 0; i < maxPages; i++) {
      if (isCancelled()) break;
      const pageNum = i + 1; // 1-indexed
      try {
        const pageUrls = await fetchSerperPage(query, pageNum);
        pageIndex++;
        const added = addUrls(pageUrls);
        logger.info(`Serper page ${pageNum}: found ${added} new candidate URLs (total ${urls.size})`);
        if (onPageScraped) onPageScraped(pageIndex, urls.size);
        if (pageUrls.length === 0) break;
        await sleep(150);
      } catch (err) {
        const status = err.response?.status;
        logger.warn(`Serper request failed (page ${pageNum}, status ${status}): ${err.message}`);
        providerErrors.serper = err.message;
        break;
      }
    }
  } else {
    logger.info('Serper not configured (SERPER_API_KEY missing) — skipping.');
  }

  // --- Google Custom Search (only works if this engine still has
  //     "Search the entire web" enabled — new engines created after
  //     Jan 20, 2026 can no longer turn this on) ---
  if ((urls.size < maxPages * 10) && config.googleApiKey && config.googleCseId) {
    for (let i = 0; i < maxPages && i < 10; i++) {
      if (isCancelled()) break;
      const startIndex = i * 10 + 1;
      try {
        const pageUrls = await fetchGooglePage(query, startIndex);
        pageIndex++;
        const added = addUrls(pageUrls);
        logger.info(`Google CSE page ${i + 1}: found ${added} new candidate URLs (total ${urls.size})`);
        if (onPageScraped) onPageScraped(pageIndex, urls.size);
        if (pageUrls.length === 0) break;
        await sleep(150);
      } catch (err) {
        const status = err.response?.status;
        logger.warn(`Google CSE request failed (page ${i + 1}, status ${status}): ${err.message}`);
        providerErrors.google = err.message;
        break; // stop paginating Google, fall through to Bing
      }
    }
  } else {
    logger.info('Google CSE not configured (GOOGLE_API_KEY / GOOGLE_CSE_ID missing) — skipping.');
  }

  // --- Bing Web Search (fallback / supplement) ---
  const wantMore = urls.size < maxPages * 10;
  if (wantMore && config.bingApiKey) {
    for (let i = 0; i < maxPages; i++) {
      if (isCancelled()) break;
      const offset = i * 10;
      try {
        const pageUrls = await fetchBingPage(query, offset);
        pageIndex++;
        const added = addUrls(pageUrls);
        logger.info(`Bing page ${i + 1}: found ${added} new candidate URLs (total ${urls.size})`);
        if (onPageScraped) onPageScraped(pageIndex, urls.size);
        if (pageUrls.length === 0) break;
        await sleep(150);
      } catch (err) {
        const status = err.response?.status;
        logger.warn(`Bing request failed (page ${i + 1}, status ${status}): ${err.message}`);
        providerErrors.bing = err.message;
        break;
      }
    }
  } else if (wantMore) {
    logger.info('Bing API not configured (BING_API_KEY missing) — skipping.');
  }

  const anyProviderConfigured = !!(
    config.serperApiKey ||
    (config.googleApiKey && config.googleCseId) ||
    config.bingApiKey
  );
  const bothFailed =
    anyProviderConfigured &&
    urls.size === 0 &&
    (providerErrors.google || providerErrors.bing || !anyProviderConfigured);

  if (foreignDomainsSkipped > 0) {
    logger.info(`Skipped ${foreignDomainsSkipped} candidate URL(s) on an obviously wrong-country domain (see FOREIGN_TLD_EXCLUSIONS).`);
  }

  return {
    urls: Array.from(urls),
    noProviderConfigured: !anyProviderConfigured,
    failed: bothFailed,
    providerErrors,
    foreignDomainsSkipped,
  };
}

export default { buildQuery, fetchSearchResults };