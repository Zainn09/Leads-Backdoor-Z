import config from '../config.js';
import jobManager from '../jobs/jobManager.js';
import { runScrapeJob } from '../services/scrapeOrchestrator.js';
import { buildExcelBuffer } from '../services/exportService.js';
import sheetsService from '../services/sheetsService.js';
import statsService from '../services/statsService.js';
import logger from '../utils/logger.js';
import { buildExportFilename, buildSheetTitle } from '../utils/labelBuilder.js';
import { validateZipCodes } from '../utils/zipValidation.js';

const COUNTRY_CODE_REGEX = /^\+\d{1,4}$/;

// Strips only the characters that could break out of an HTML tag context
// (`<`, `>`) — this is never rendered as raw HTML anywhere in the frontend
// (React escapes text nodes automatically, and no `dangerouslySetInnerHTML`
// is used), so that's all the protection this input actually needs.
//
// IMPORTANT: this deliberately does NOT use validator.escape(), which used
// to run here. escape() HTML-entity-encodes apostrophes/quotes/ampersands
// (e.g. "St. Mary's" -> "St. Mary&#x27;s"), and that mangled string was
// then sent straight into the Google/Serper/Bing search query as a quoted
// phrase — no real webpage contains the literal text "&#x27;", so any town
// or country name typed with an apostrophe, ampersand, or quote silently
// returned zero results, while the pre-selected dropdown towns (which
// happen to avoid that punctuation) worked fine. Stripping only `<`/`>`
// keeps the query text intact so typed input searches exactly as well as
// picking from the dropdown.
function sanitizeSearchText(value) {
  return value.replace(/[<>]/g, '');
}

export async function startScrape(req, res) {
  try {
    const { countryCode, countryName, maxPages, zipCode, zipCodes, source, productType, sheetUrl } = req.body;

    const cleanSource = source === 'shopify_catalog' ? 'shopify_catalog' : 'google';

    if (!countryCode || !COUNTRY_CODE_REGEX.test(countryCode.trim())) {
      return res.status(400).json({ error: 'A valid "countryCode" is required in the format "+1", "+44", "+92".' });
    }
    const cleanCountryCode = countryCode.trim();
    const cleanCountryName =
      countryName && typeof countryName === 'string' ? sanitizeSearchText(countryName.trim()).slice(0, 100) : '';
    // Was capped at 20 chars, which silently truncated (and broke the exact
    // quoted-phrase match for) any typed town/city name longer than that
    // (e.g. "Rancho Santa Margarita" -> "Rancho Santa Margari"). Raised to
    // 100 to match countryName's limit — comfortably longer than any real
    // town/city name, typed or from the dropdown.
    const cleanZipCode = zipCode && typeof zipCode === 'string' ? sanitizeSearchText(zipCode.trim()).slice(0, 100) : '';

    // OPTIONAL multi-ZIP batch. If the user never adds any ZIP chips,
    // `zipCodes` is undefined/empty and the job runs exactly as it always
    // has (single search using cleanZipCode above, i.e. the Town/ZIP
    // field). If they do add ZIP codes, the job runs a separate search
    // per ZIP (see zipBatchManager.js) — up to config.maxZipCodes.
    const { zipCodes: cleanZipCodes, error: zipCodesError } = validateZipCodes(zipCodes);
    if (zipCodesError) {
      return res.status(400).json({ error: zipCodesError });
    }

    const cleanProductType =
      productType && typeof productType === 'string' ? productType.trim().slice(0, 100) : '';

    if (cleanSource === 'shopify_catalog' && !cleanProductType) {
      return res.status(400).json({ error: 'A "productType" (e.g. "Skincare") is required when source is "shopify_catalog".' });
    }

    const pages = maxPages ? Math.max(parseInt(maxPages, 10) || 0, 1) : null;

    // OPTIONAL "bring your own Google Sheet, linked live". If the user
    // pasted + connected a sheet in the search form, sheetUrl is sent along
    // with the start request — validate it here (same checks as
    // validateGoogleSheet/exportToGoogleSheet below) so a bad/unshared link
    // fails fast with a clear message instead of silently never writing any
    // live rows once scraping starts.
    let sheetSpreadsheetId = null;
    if (sheetUrl) {
      if (!sheetsService.isServiceAccountConfigured()) {
        return res.status(400).json({
          error: 'Google Sheets isn\'t configured on the server (GOOGLE_SERVICE_ACCOUNT_EMAIL / GOOGLE_PRIVATE_KEY).',
        });
      }
      sheetSpreadsheetId = sheetsService.extractSpreadsheetId(sheetUrl);
      if (!sheetSpreadsheetId) {
        return res.status(400).json({ error: 'That doesn\'t look like a valid Google Sheets link.' });
      }
      const access = await sheetsService.validateSheetAccess(sheetSpreadsheetId);
      if (!access.ok) {
        const messages = {
          not_found: 'Sheet not found. Double-check the link.',
          no_access: `This app can't access that sheet yet. Share it with ${sheetsService.getServiceAccountEmail()} (Editor access), then try again.`,
          unknown: 'Could not verify access to that sheet. Please try again.',
        };
        return res.status(400).json({ error: messages[access.reason] || messages.unknown, reason: access.reason });
      }
    }

    const job = jobManager.createJob({
      countryCode: cleanCountryCode,
      countryName: cleanCountryName,
      zipCode: cleanZipCode,
      zipCodes: cleanZipCodes,
      maxPages: pages,
      source: cleanSource,
      productType: cleanProductType,
      sheetSpreadsheetId,
    });

    runScrapeJob(job.id).catch((err) => {
      logger.error(`Unhandled error in job ${job.id}:`, err);
    });

    return res.status(202).json({ jobId: job.id, status: job.status });
  } catch (err) {
    logger.error('startScrape error:', err);
    return res.status(500).json({ error: 'Failed to start scrape job.' });
  }
}

export function getProgress(req, res) {
  const { jobId } = req.params;
  let job = jobManager.getJob(jobId);
  if (!job) job = jobManager.loadPersistedJob(jobId);
  if (!job) return res.status(404).json({ error: 'Job not found.' });

  return res.json({
    jobId: job.id,
    status: job.status,
    countryCode: job.countryCode,
    countryName: job.countryName,
    zipCodes: job.zipCodes || [],
    progress: job.progress,
    resultsCount: job.results.length,
    error: job.error,
    recoveredFromDisk: !!job.recoveredFromDisk,
  });
}

export function getResults(req, res) {
  const { jobId } = req.params;
  let job = jobManager.getJob(jobId);
  if (!job) job = jobManager.loadPersistedJob(jobId);
  if (!job) return res.status(404).json({ error: 'Job not found.' });

  return res.json({
    jobId: job.id,
    status: job.status,
    results: job.results,
    total: job.results.length,
    recoveredFromDisk: !!job.recoveredFromDisk,
  });
}

export async function exportResults(req, res) {
  const { jobId } = req.params;
  let job = jobManager.getJob(jobId);
  if (!job) job = jobManager.loadPersistedJob(jobId);
  if (!job) return res.status(404).json({ error: 'Job not found.' });

  if (!job.results.length) {
    return res.status(400).json({ error: 'No results available to export yet.' });
  }

  // ?mode=all -> export every scraped row (including "Not found" phone/email)
  // ?mode=numbers (or omitted) -> only rows with a found phone number
  const cleanMode = req.query.mode === 'all' ? 'all' : 'numbers';

  try {
    const buffer = await buildExcelBuffer(
      job.results,
      {
        countryName: job.countryName,
        countryCode: job.countryCode,
        town: job.zipCode,
      },
      buildSheetTitle(job),
      cleanMode
    );

    const filename = buildExportFilename(job, cleanMode);

    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    return res.send(Buffer.from(buffer));
  } catch (err) {
    logger.error('exportResults error:', err);
    return res.status(500).json({ error: 'Failed to generate Excel export.' });
  }
}

// Tells the frontend whether Google Sheets export is available at all, and
// (if so) which email the user needs to share their OWN sheet with, so
// their scraped leads can be written there. The email itself isn't a
// secret — it's exactly what you'd give anyone to grant them Editor access
// to a sheet — so it's safe to return here.
export function getSheetsInfo(req, res) {
  return res.json({
    enabled: sheetsService.isServiceAccountConfigured(),
    serviceAccountEmail: sheetsService.getServiceAccountEmail(),
  });
}

// Validates a user-pasted Google Sheet link BEFORE a job runs an export
// against it — lets the frontend show "✓ Sheet connected" or a clear error
// ("share it with <email> first") right after they paste the link, instead
// of only finding out when they hit Export.
export async function validateGoogleSheet(req, res) {
  const { sheetUrl } = req.body || {};

  if (!sheetsService.isServiceAccountConfigured()) {
    return res.status(400).json({
      error: 'Google Sheets isn\'t configured on the server (GOOGLE_SERVICE_ACCOUNT_EMAIL / GOOGLE_PRIVATE_KEY).',
    });
  }

  const spreadsheetId = sheetsService.extractSpreadsheetId(sheetUrl);
  if (!spreadsheetId) {
    return res.status(400).json({ error: 'That doesn\'t look like a valid Google Sheets link.' });
  }

  const result = await sheetsService.validateSheetAccess(spreadsheetId);
  if (!result.ok) {
    const messages = {
      not_found: 'Sheet not found. Double-check the link.',
      no_access: `This app can't access that sheet yet. Share it with ${sheetsService.getServiceAccountEmail()} (Editor access), then try again.`,
      not_configured: 'Google Sheets isn\'t configured on the server.',
      invalid_url: 'That doesn\'t look like a valid Google Sheets link.',
      unknown: 'Could not verify access to that sheet. Please try again.',
    };
    return res.status(400).json({ error: messages[result.reason] || messages.unknown, reason: result.reason });
  }

  return res.json({ ok: true, spreadsheetId, title: result.title });
}

// "Export → Google sheet" button — pushes the job's current results into a
// Google Sheet, filtered by ?mode=all|numbers, same as the .xlsx export.
//
// If the request includes a `sheetUrl` (a user pasted their own sheet's
// link in the export menu), it writes there instead — as long as that
// sheet has been shared with the service account (see validateGoogleSheet
// above / getSheetsInfo for the email to share with). Otherwise it falls
// back to the single .env-configured default sheet (GOOGLE_SHEETS_ID),
// same as before.
export async function exportToGoogleSheet(req, res) {
  const { jobId } = req.params;
  let job = jobManager.getJob(jobId);
  if (!job) job = jobManager.loadPersistedJob(jobId);
  if (!job) return res.status(404).json({ error: 'Job not found.' });

  const rawSheetUrl = req.query.sheetUrl || req.body?.sheetUrl;

  let targetSpreadsheetId = null;
  if (rawSheetUrl) {
    if (!sheetsService.isServiceAccountConfigured()) {
      return res.status(400).json({
        error: 'Google Sheets isn\'t configured on the server (GOOGLE_SERVICE_ACCOUNT_EMAIL / GOOGLE_PRIVATE_KEY).',
      });
    }
    targetSpreadsheetId = sheetsService.extractSpreadsheetId(rawSheetUrl);
    if (!targetSpreadsheetId) {
      return res.status(400).json({ error: 'That doesn\'t look like a valid Google Sheets link.' });
    }
    const access = await sheetsService.validateSheetAccess(targetSpreadsheetId);
    if (!access.ok) {
      const messages = {
        not_found: 'Sheet not found. Double-check the link.',
        no_access: `This app can't access that sheet yet. Share it with ${sheetsService.getServiceAccountEmail()} (Editor access), then try again.`,
        unknown: 'Could not verify access to that sheet. Please try again.',
      };
      return res.status(400).json({ error: messages[access.reason] || messages.unknown, reason: access.reason });
    }
  } else if (!sheetsService.isEnabled()) {
    return res.status(400).json({
      error: 'Google Sheets export isn\'t configured on the server (GOOGLE_SHEETS_ID / GOOGLE_SERVICE_ACCOUNT_EMAIL / GOOGLE_PRIVATE_KEY), and no sheet link was provided.',
    });
  }

  if (!job.results.length) {
    return res.status(400).json({ error: 'No results available to export yet.' });
  }

  const cleanMode = req.query.mode === 'all' ? 'all' : 'numbers';

  try {
    const result = await sheetsService.exportJobResults(job, cleanMode, targetSpreadsheetId);
    if (!result.ok && result.reason === 'no_rows') {
      return res.status(400).json({ error: 'No matching rows to export for the selected filter.' });
    }
    if (!result.ok) {
      return res.status(500).json({ error: 'Failed to export to Google Sheet.' });
    }
    return res.json({ ok: true, rowCount: result.rowCount });
  } catch (err) {
    logger.error('exportToGoogleSheet error:', err);
    return res.status(500).json({ error: 'Failed to export to Google Sheet.' });
  }
}

export function cancelScrape(req, res) {
  const { jobId } = req.params;
  const job = jobManager.cancelJob(jobId);
  if (!job) return res.status(404).json({ error: 'Job not found.' });
  return res.json({ jobId: job.id, status: job.status });
}

export function getStats(req, res) {
  return res.json(statsService.getStats());
}

export default {
  startScrape,
  getProgress,
  getResults,
  exportResults,
  exportToGoogleSheet,
  getSheetsInfo,
  validateGoogleSheet,
  cancelScrape,
  getStats,
};