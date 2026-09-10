import pLimit from 'p-limit';
import config from '../config.js';
import logger from '../utils/logger.js';
import jobManager from '../jobs/jobManager.js';
import statsService from './statsService.js';
import { buildQuery, fetchSearchResults } from './searchService.js';
import { fetchCatalogResults } from './shopifyCatalogService.js';
import { scrapeStore } from './storeScraper.js';
import { dedupeStores, filterAuthenticContacts } from './dedupe.js';
import { CALLING_CODE_TO_ISO2 } from '../utils/callingCodeToIso2.js';
import sheetsService from './sheetsService.js';
import { runZipBatchSearch } from './zipBatchManager.js';

async function runGoogleSearch(jobId, job) {
  const query = buildQuery(job.countryCode, job.countryName, job.zipCode, job.productType);
  logger.info(`[job ${jobId}] Google search query: ${query}`);

  const pageLimit = job.maxPages || config.autoPaginationSafetyCeiling;

  return fetchSearchResults(
    query,
    pageLimit,
    (pageIndex, totalUrls) => {
      jobManager.updateProgress(jobId, {
        searchPagesScraped: pageIndex,
        totalUrlsFound: totalUrls,
      });
    },
    () => jobManager.getJob(jobId)?.cancelled,
    job.countryCode
  );
}

async function runCatalogSearch(jobId, job) {
  const catalogCountryCode = job.countryCode;
  const catalogCountryName = job.countryName;
  const catalogTown = job.zipCode;

  const iso2 = CALLING_CODE_TO_ISO2[catalogCountryCode];
  const catalogCountries = iso2 ? [iso2] : [];

  logger.info(
    `[job ${jobId}] Shopify Catalog search. Niche: ${job.productType} ` +
      `(${catalogCountryName || catalogCountryCode}${catalogTown ? `, ${catalogTown}` : ''})`
  );

  return fetchCatalogResults(
    job.productType,
    catalogCountries,
    catalogTown,
    (pageIndex, totalUrls) => {
      jobManager.updateProgress(jobId, {
        searchPagesScraped: pageIndex,
        totalUrlsFound: totalUrls,
      });
    },
    () => jobManager.getJob(jobId)?.cancelled
  );
}

// Discovery stage, unified for both the normal single-search path AND the
// optional ZIP-batch path. Returns `urlToZips` as null for the normal path
// (nothing to attach — behaves exactly as before); ZIP-batch mode returns a
// Map so each scraped store can be tagged with the ZIP(s) that found it.
async function runSearch(jobId, job) {
  if (job.zipCodes && job.zipCodes.length > 0) {
    const result = await runZipBatchSearch(jobId, job, {
      onZipStatus: (zip, status, extra) => {
        const current = jobManager.getJob(jobId);
        if (!current) return;
        const zipProgress = { ...(current.progress.zipProgress || {}) };
        if (extra?.zipResults) {
          // init call — seed every zip as "waiting"
          Object.assign(zipProgress, extra.zipResults);
        } else if (zip) {
          zipProgress[zip] = { status, leads: extra?.leads || 0, error: extra?.error };
        }
        const activeZipCodes = Object.entries(zipProgress)
          .filter(([, v]) => v.status === 'running')
          .map(([z]) => z);
        const completedZipCodes = Object.values(zipProgress).filter((v) =>
          ['completed', 'failed', 'skipped'].includes(v.status)
        ).length;
        jobManager.updateProgress(jobId, { zipProgress, activeZipCodes, completedZipCodes });
      },
      onAggregateProgress: ({ totalUrlsFound }) => {
        jobManager.updateProgress(jobId, { totalUrlsFound });
      },
      isCancelled: () => jobManager.getJob(jobId)?.cancelled,
    });

    return {
      urls: result.urls,
      urlToZips: result.urlToZips,
      noProviderConfigured: result.noProviderConfigured,
      failed: result.failed,
      providerErrors: result.providerErrors,
    };
  }

  if (job.source === 'shopify_catalog') {
    const result = await runCatalogSearch(jobId, job);
    return { ...result, candidateUrls: undefined, urls: result.urls, urlToZips: null };
  }

  const result = await runGoogleSearch(jobId, job);
  return { ...result, urls: result.urls, urlToZips: null };
}

export async function runScrapeJob(jobId) {
  const job = jobManager.getJob(jobId);
  if (!job) return;

  try {
    jobManager.updateJob(jobId, { status: 'searching' });

    const { urls: candidateUrls, urlToZips, noProviderConfigured, failed, providerErrors } = await runSearch(
      jobId,
      job
    );

    if (noProviderConfigured) {
      jobManager.updateProgress(jobId, { searchProviderFailed: true });
      jobManager.updateJob(jobId, {
        status: 'failed',
        error:
          job.source === 'shopify_catalog'
            ? 'Shopify Catalog is not configured. Set SHOPIFY_CLIENT_ID / SHOPIFY_CLIENT_SECRET in the backend .env file.'
            : 'No search provider is configured. Set SERPER_API_KEY in the backend .env file (sign up free at https://serper.dev).',
      });
      return;
    }

    if (failed) {
      const reason = providerErrors?.serper || providerErrors?.google || providerErrors?.bing || providerErrors?.shopify;
      jobManager.updateProgress(jobId, { searchProviderFailed: true });
      jobManager.updateJob(jobId, {
        status: 'failed',
        error: reason
          ? `Search provider returned an error before any results could be collected: ${reason}`
          : 'No results could be collected from the configured search provider(s). Try again shortly.',
      });
      return;
    }

    if (jobManager.getJob(jobId)?.cancelled) {
      jobManager.updateJob(jobId, { status: 'cancelled' });
      return;
    }

    logger.info(`[job ${jobId}] Found ${candidateUrls.length} candidate store URLs. Beginning store scraping.`);

    const allCandidateUrls = candidateUrls;

    jobManager.updateJob(jobId, { status: 'scraping' });
    jobManager.updateProgress(jobId, { totalToProcess: allCandidateUrls.length });

    // Write the sheet's "Search: ... — started" header block once, right as
    // scraping begins — into whichever sheet is linked for this job
    // (job.sheetSpreadsheetId, pasted before hitting "Start Scraping"), or
    // the default .env sheet if none was linked. Fire-and-forget: a
    // slow/failed Sheets call must never delay or break the actual scrape.
    sheetsService.writeSearchHeader(job).catch((err) => {
      logger.warn(`[job ${jobId}] Failed to write Google Sheet search header: ${err.message}`);
    });

    const limit = pLimit(config.storeConcurrency);
    const rawResults = [];

    const tasks = allCandidateUrls.map((url) =>
      limit(async () => {
        if (jobManager.getJob(jobId)?.cancelled) return null;

        jobManager.updateProgress(jobId, { currentStoreUrl: url });

        try {
          const store = await scrapeStore(url, job.countryCode, () => jobManager.getJob(jobId)?.cancelled);
          if (store) {
            store.leadSource = job.source;
            // Only populated in ZIP-batch mode — a normal single search
            // never sets discoveryZip/discoveryZips, same as before.
            if (urlToZips) {
              const zips = Array.from(urlToZips.get(url) || []);
              store.discoveryZip = zips[0] || null;
              store.discoveryZips = zips;
            }
            rawResults.push(store);
            jobManager.addResult(jobId, store);

            // Live-append this exact store to the Google Sheet the instant
            // it's found — the same moment it shows up in the website's
            // results table. Fire-and-forget, same reasoning as the header
            // write above: never let a slow/failed Sheets call slow down or
            // break the scrape itself.
            sheetsService.appendLead(job, store).catch((err) => {
              logger.warn(`[job ${jobId}] Failed to append live row to Google Sheet: ${err.message}`);
            });
          }
        } catch (err) {
          logger.warn(`[job ${jobId}] Failed to scrape ${url}: ${err.message}`);
        } finally {
          const current = jobManager.getJob(jobId);
          jobManager.updateProgress(jobId, {
            storesProcessed: (current?.progress.storesProcessed || 0) + 1,
          });
        }
        return null;
      })
    );

    await Promise.all(tasks);

    // Dedupe + authenticity-clean the results regardless of whether the job
    // finished normally or was cancelled mid-run — a cancelled job still
    // keeps whatever it found, and those results deserve the same cleanup
    // (and the same stats reconciliation below) as a completed one.
    const wasCancelled = jobManager.getJob(jobId)?.cancelled;

    const { unique, duplicatesRemoved } = dedupeStores(rawResults);
    const { stores: authentic, phonesFlagged, emailsFlagged } = filterAuthenticContacts(
      unique,
      config.sharedContactMinDomains
    );

    // Every store found during scraping was already counted live via
    // jobManager.addResult() -> statsService.recordLeadFound() the moment
    // it was scraped, so the "Leads found" dashboard updates in real time
    // while a search runs. Now that duplicates have been removed, correct
    // the lifetime counters down by exactly how many were dropped, so the
    // dashboard total always matches what's actually in the results
    // table/export once a search settles.
    if (duplicatesRemoved > 0) {
      statsService.adjustLeads(job.source, -duplicatesRemoved);
    }

    jobManager.updateJob(jobId, {
      status: wasCancelled ? 'cancelled' : 'completed',
      results: authentic,
    });
    jobManager.updateProgress(jobId, {
      duplicatesRemoved,
      currentStoreUrl: null,
    });

    // NOTE: no separate "final batch" write to the Google Sheet here on
    // purpose — every store was already appended live, row-by-row, the
    // moment it was scraped (see sheetsService.appendLead above), exactly
    // like the website's results table. Writing the deduped final set again
    // here would just duplicate everything already sitting in the sheet.

    logger.info(
      `[job ${jobId}] ${wasCancelled ? 'Cancelled (partial results kept)' : 'Completed'}. ${authentic.length} unique ` +
        `stores found (${duplicatesRemoved} duplicates removed, ${phonesFlagged} repeated phone(s) and ` +
        `${emailsFlagged} repeated email(s) cleared as inauthentic).`
    );
  } catch (err) {
    logger.error(`[job ${jobId}] Fatal error: ${err.message}`);
    jobManager.updateJob(jobId, { status: 'failed', error: err.message });
  }
}

export default { runScrapeJob };