import dotenv from 'dotenv';
dotenv.config();

const config = {
  port: parseInt(process.env.PORT || '5000', 10),
  nodeEnv: process.env.NODE_ENV || 'development',
  // Comma-separated list allowed, e.g. "http://localhost:5173,http://localhost:5174"
  corsOrigins: (process.env.CORS_ORIGIN || 'http://localhost:5173')
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean),

  // Search step now uses Serper.dev (Google-results API) as the primary
  // search provider — see services/searchService.js. Google CSE and Bing are
  // kept as optional fallback providers if their keys are also configured.
  serperApiKey: process.env.SERPER_API_KEY || '',
  googleApiKey: process.env.GOOGLE_API_KEY || '',
  googleCseId: process.env.GOOGLE_CSE_ID || '',
  bingApiKey: process.env.BING_API_KEY || '',

  // --- Shopify Global Catalog (optional second lead source) ---
  shopifyCatalogEndpoint: process.env.SHOPIFY_CATALOG_ENDPOINT || 'https://catalog.shopify.com/api/ucp/mcp',
  shopifyTokenEndpoint: process.env.SHOPIFY_TOKEN_ENDPOINT || 'https://api.shopify.com/auth/access_token',
  shopifyAgentProfile: process.env.SHOPIFY_AGENT_PROFILE || '',
  shopifyClientId: process.env.SHOPIFY_CLIENT_ID || '',
  shopifyClientSecret: process.env.SHOPIFY_CLIENT_SECRET || '',
  shopifyUcpVersion: process.env.SHOPIFY_UCP_VERSION || '2026-04-08',
  // Shopify documents a max pagination depth of 1000 results per query, in
  // pages of up to 50 — see the "Pagination and large searches" section of
  // the Global Catalog guide.
  shopifyCatalogPageSize: 50,
  shopifyCatalogMaxResultsPerQuery: 1000,

  // --- ZIP code batch search (optional — see services/zipBatchManager.js) ---
  // Lets a user supply MULTIPLE ZIP codes (up to maxZipCodes) in one search
  // instead of the single Town/ZIP field. Purely additive: if a job has no
  // zipCodes[] array, everything behaves exactly as before (single search
  // using job.zipCode as the town/ZIP term).
  zipBatchEnabled: (process.env.ZIP_BATCH_ENABLED || 'true') === 'true',
  maxZipCodes: parseInt(process.env.MAX_ZIP_CODES || '10', 10),
  // How many ZIP codes are searched (discovery stage only) at the same
  // time. Deliberately separate from storeConcurrency below, which still
  // governs the actual per-store scraping pool once all ZIP searches are
  // merged — so batching 10 ZIPs never multiplies store-level load by 10.
  zipConcurrency: parseInt(process.env.ZIP_CONCURRENCY || '3', 10),
  zipTimeoutMs: parseInt(process.env.ZIP_TIMEOUT_MS || '60000', 10),

  maxGooglePages: parseInt(process.env.MAX_GOOGLE_PAGES || '5', 10),
  // Safety ceiling only — prevents a runaway loop if a provider keeps
  // returning "new" junk pages forever. Real pagination normally stops much
  // earlier via the "no new results" / provider-error checks in searchService.js.
  autoPaginationSafetyCeiling: parseInt(process.env.AUTO_PAGINATION_SAFETY_CEILING || '200', 10),
  storeConcurrency: parseInt(process.env.STORE_CONCURRENCY || '3', 10),
  // How many pages the shared Puppeteer browser serves before it's closed
  // and relaunched fresh — keeps Chromium's own memory footprint from
  // creeping up over the course of one big job. See browserPool.js.
  maxPagesPerBrowser: parseInt(process.env.MAX_PAGES_PER_BROWSER || '50', 10),
  requestTimeoutMs: parseInt(process.env.REQUEST_TIMEOUT_MS || '15000', 10),
  minRequestIntervalMs: parseInt(process.env.MIN_REQUEST_INTERVAL_MS || '350', 10),
  maxRetries: parseInt(process.env.MAX_RETRIES || '3', 10),

  puppeteerHeadless: (process.env.PUPPETEER_HEADLESS || 'true') === 'true',

  // --- Live Google Sheets export (optional) ---
  // If all three are set, every scrape job writes a "search header" row
  // followed by a live-updating row per lead directly into a Google Sheet,
  // in addition to the normal in-app results table / .xlsx export.
  // See services/sheetsService.js.
  googleSheetsId: process.env.GOOGLE_SHEETS_ID || '',
  googleServiceAccountEmail: process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL || '',
  // .env files can't hold real newlines, so the private key is stored with
  // literal "\n" sequences and unescaped here.
  googlePrivateKey: (process.env.GOOGLE_PRIVATE_KEY || '').replace(/\\n/g, '\n'),
  googleSheetsTabName: process.env.GOOGLE_SHEETS_TAB_NAME || 'Leads',

  // A phone/email is only blanked as "shared/inauthentic" (see
  // dedupe.js -> filterAuthenticContacts) if it repeats across MORE than
  // this many different domains in the same batch. Default 4: small
  // multi-brand groups (2-4 sibling stores sharing one real number) are
  // kept; a number spread across a large, unrelated swath of the batch
  // (the real signature of a shared widget/theme default) still gets
  // cleared. Raise this if you're scraping a niche known to have big
  // legitimate multi-store groups; lower it (e.g. to 1, the old behavior)
  // if you'd rather be maximally aggressive about stripping repeats.
  sharedContactMinDomains: parseInt(process.env.SHARED_CONTACT_MIN_DOMAINS || '4', 10),

  // OFF by default. If enabled, when no phone number matching the
  // requested country's calling code can be found anywhere on a store's
  // pages, extractors.extractBestGuessPhone() is used as an absolute last
  // resort to report ANY valid phone number found instead of "Not found",
  // flagged via the `phoneNumberIsBestGuess` field on the result. See
  // storeScraper.js step 7.
  allowBestGuessPhoneCountry: (process.env.ALLOW_BEST_GUESS_PHONE_COUNTRY || 'false') === 'true',

  userAgents: [
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
    'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:128.0) Gecko/20100101 Firefox/128.0',
  ],
};

export function randomUserAgent() {
  const list = config.userAgents;
  return list[Math.floor(Math.random() * list.length)];
}

export default config;