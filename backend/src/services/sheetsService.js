import { google } from 'googleapis';
import config from '../config.js';
import logger from '../utils/logger.js';
import { buildSearchLabelParts } from '../utils/labelBuilder.js';

// Same column order as exportService.js's .xlsx export, so the sheet and
// the downloaded file always look identical.
const HEADER_ROW = ['Store Name', 'Website URL', 'Phone Number', 'Email Address', 'Country', 'Town'];

// Colors for the two "marker" rows that separate one export/search batch
// from the next — the label line (e.g. "Export (Numbers Only): ...") and
// the header row right under it (Store Name, Website URL, ...). Making
// these prominent means you can tell at a glance where new data starts.
const MARKER_ROW_COLOR = { red: 0.10, green: 0.29, blue: 0.60 }; // deep blue banner
const MARKER_ROW_TEXT = { red: 1, green: 1, blue: 1 }; // white text
const HEADER_ROW_COLOR = { red: 1, green: 0.93, blue: 0.68 }; // warm gold
const HEADER_ROW_TEXT = { red: 0.13, green: 0.13, blue: 0.13 }; // near-black

let sheetsClient = null;

// Per-(spreadsheetId + tabName) caches, since we can now target ANY sheet
// the service account has been shared on (a user's own sheet), not just the
// single default one from GOOGLE_SHEETS_ID. Keyed by `${spreadsheetId}::${tabName}`.
const ensuredTabs = new Set();
const sheetIdCache = new Map();

// True if the app has Google service-account credentials configured at
// all — independent of whether a default GOOGLE_SHEETS_ID is also set.
// This is what actually gates "can we write to ANY sheet" (including a
// user-pasted one); isEnabled() below is kept for the old default-sheet
// behavior (live auto-sync to the single .env-configured sheet).
export function isServiceAccountConfigured() {
  return !!(config.googleServiceAccountEmail && config.googlePrivateKey);
}

function isEnabled() {
  return !!(config.googleSheetsId && isServiceAccountConfigured());
}

// The service account's own email — safe to expose to the frontend (it's
// not a secret, it's what a user shares their sheet WITH, the same way
// you'd share a sheet with any other Google account for Editor access).
export function getServiceAccountEmail() {
  return config.googleServiceAccountEmail || '';
}

// With valueInputOption "USER_ENTERED", Google Sheets tries to parse cell
// text the same way a human typing it would — and a leading "+" (e.g.
// "+1 780-674-2053") reads to Sheets like the start of a formula (same as
// typing "+A1"), which throws #ERROR!. Stripping the "+" keeps the digits
// intact and avoids that, while leaving every other export/xlsx column
// untouched (this is Sheets-only formatting).
function stripPlusForSheet(phone) {
  if (!phone) return phone;
  return phone.replace(/\+/g, '');
}

function getClient() {
  if (sheetsClient) return sheetsClient;

  const auth = new google.auth.JWT({
    email: config.googleServiceAccountEmail,
    key: config.googlePrivateKey,
    scopes: ['https://www.googleapis.com/auth/spreadsheets'],
  });

  sheetsClient = google.sheets({ version: 'v4', auth });
  return sheetsClient;
}

// Pulls the spreadsheet ID out of a full Google Sheets URL, e.g.
// "https://docs.google.com/spreadsheets/d/1AbC.../edit#gid=0" -> "1AbC...".
// Also accepts a bare ID typed/pasted directly (no slashes) as-is.
export function extractSpreadsheetId(input) {
  if (!input || typeof input !== 'string') return null;
  const trimmed = input.trim();
  if (!trimmed) return null;

  const match = trimmed.match(/\/spreadsheets\/d\/([a-zA-Z0-9-_]+)/);
  if (match) return match[1];

  // Bare ID pasted directly (no URL at all) — IDs are alphanumeric/-/_ and
  // don't contain "/", "?", or spaces.
  if (/^[a-zA-Z0-9-_]{20,}$/.test(trimmed)) return trimmed;

  return null;
}

// Confirms the service account can actually see + write to this
// spreadsheet (i.e. the user really shared it, with Editor access) before
// we try to use it for a job's export. Returns a small result object
// instead of throwing, so the controller can turn it into a clean 4xx.
export async function validateSheetAccess(spreadsheetId) {
  if (!isServiceAccountConfigured()) {
    return { ok: false, reason: 'not_configured' };
  }
  if (!spreadsheetId) {
    return { ok: false, reason: 'invalid_url' };
  }

  try {
    const sheets = getClient();
    const meta = await sheets.spreadsheets.get({
      spreadsheetId,
      fields: 'properties.title',
    });
    return { ok: true, title: meta.data.properties?.title || 'Untitled spreadsheet' };
  } catch (err) {
    const status = err?.code || err?.response?.status;
    if (status === 404) return { ok: false, reason: 'not_found' };
    if (status === 403) return { ok: false, reason: 'no_access', serviceAccountEmail: getServiceAccountEmail() };
    logger.warn(`[sheets] validateSheetAccess failed for ${spreadsheetId}: ${err.message}`);
    return { ok: false, reason: 'unknown' };
  }
}

// Creates the target tab (e.g. "Leads") if it doesn't exist yet. Safe to
// call repeatedly — swallows the "already exists" error.
async function ensureSheetExists(spreadsheetId, tabName) {
  const cacheKey = `${spreadsheetId}::${tabName}`;
  if (ensuredTabs.has(cacheKey)) return;
  const sheets = getClient();
  try {
    await sheets.spreadsheets.batchUpdate({
      spreadsheetId,
      requestBody: {
        requests: [
          {
            addSheet: {
              properties: { title: tabName },
            },
          },
        ],
      },
    });
    logger.info(`[sheets] Created tab "${tabName}" in spreadsheet ${spreadsheetId}.`);
  } catch (err) {
    // 400 "already exists" is expected on every run after the first —
    // anything else is worth logging.
    const alreadyExists = err?.errors?.[0]?.message?.includes('already exists');
    if (!alreadyExists) {
      logger.warn(`[sheets] Could not ensure tab exists: ${err.message}`);
    }
  }
  ensuredTabs.add(cacheKey);
}

// Looks up the numeric sheetId (gid) for the target tab — formatting
// requests (batchUpdate/repeatCell) need this, unlike values.append which
// works off the tab's name. Cached per spreadsheet+tab for the life of the
// process.
async function getSheetId(spreadsheetId, tabName) {
  const cacheKey = `${spreadsheetId}::${tabName}`;
  if (sheetIdCache.has(cacheKey)) return sheetIdCache.get(cacheKey);
  try {
    const sheets = getClient();
    const meta = await sheets.spreadsheets.get({
      spreadsheetId,
      fields: 'sheets.properties',
    });
    const match = meta.data.sheets?.find((s) => s.properties.title === tabName);
    const resolved = match ? match.properties.sheetId : 0;
    sheetIdCache.set(cacheKey, resolved);
    return resolved;
  } catch (err) {
    logger.warn(`[sheets] Could not resolve sheetId, defaulting to 0: ${err.message}`);
    sheetIdCache.set(cacheKey, 0);
    return 0;
  }
}

// Pulls the first row number out of an append response's updatedRange
// (e.g. "Leads!A5:F12" -> 5), so we know exactly which rows in the batch
// we just wrote correspond to the label line and the header line.
function parseStartRow(updatedRange) {
  if (!updatedRange) return null;
  const match = updatedRange.match(/![A-Za-z]+(\d+):/);
  return match ? parseInt(match[1], 10) : null;
}

async function appendRows(rows, spreadsheetId, tabName) {
  if (!isServiceAccountConfigured() || !spreadsheetId) return null;
  try {
    await ensureSheetExists(spreadsheetId, tabName);
    const sheets = getClient();
    const res = await sheets.spreadsheets.values.append({
      spreadsheetId,
      range: `${tabName}!A:F`,
      valueInputOption: 'USER_ENTERED',
      insertDataOption: 'INSERT_ROWS',
      requestBody: { values: rows },
    });
    return res;
  } catch (err) {
    // Never let a Sheets hiccup break the actual scrape job.
    logger.warn(`[sheets] Failed to append to spreadsheet ${spreadsheetId}: ${err.message}`);
    return null;
  }
}

// Colors the label row (e.g. "Export (Numbers Only): ... — timestamp")
// and the header row right under it, so every new batch of data is
// visually obvious as soon as it lands in the sheet.
async function highlightMarkerRows(spreadsheetId, tabName, labelRowNumber, headerRowNumber) {
  if (!labelRowNumber || !headerRowNumber) return;
  try {
    const sheets = getClient();
    const sheetId = await getSheetId(spreadsheetId, tabName);
    const numCols = HEADER_ROW.length;

    await sheets.spreadsheets.batchUpdate({
      spreadsheetId,
      requestBody: {
        requests: [
          {
            repeatCell: {
              range: {
                sheetId,
                startRowIndex: labelRowNumber - 1,
                endRowIndex: labelRowNumber,
                startColumnIndex: 0,
                endColumnIndex: numCols,
              },
              cell: {
                userEnteredFormat: {
                  backgroundColor: MARKER_ROW_COLOR,
                  textFormat: { bold: true, foregroundColor: MARKER_ROW_TEXT, fontSize: 11 },
                },
              },
              fields: 'userEnteredFormat(backgroundColor,textFormat)',
            },
          },
          {
            repeatCell: {
              range: {
                sheetId,
                startRowIndex: headerRowNumber - 1,
                endRowIndex: headerRowNumber,
                startColumnIndex: 0,
                endColumnIndex: numCols,
              },
              cell: {
                userEnteredFormat: {
                  backgroundColor: HEADER_ROW_COLOR,
                  textFormat: { bold: true, foregroundColor: HEADER_ROW_TEXT, fontSize: 10 },
                },
              },
              fields: 'userEnteredFormat(backgroundColor,textFormat)',
            },
          },
        ],
      },
    });
  } catch (err) {
    // Formatting is cosmetic — never let it break the actual write.
    logger.warn(`[sheets] Failed to highlight marker rows: ${err.message}`);
  }
}

// Resolves which spreadsheet a job's live rows should go to: the sheet the
// user linked for THIS job (job.sheetSpreadsheetId, e.g. pasted before
// hitting "Start Scraping"), falling back to the single .env-configured
// default sheet when no per-job sheet was linked. Returns null when neither
// is available/configured, so callers can no-op cleanly.
function resolveTargetSpreadsheetId(job, targetSpreadsheetId) {
  return targetSpreadsheetId || job?.sheetSpreadsheetId || config.googleSheetsId || null;
}

/**
 * Called once, right when a job starts scraping. Writes a blank separator
 * row, a human-readable "search query" line, and a fresh header row — so
 * every new search is visually grouped in the sheet, with the query on top
 * and that search's leads listed underneath it live, as they're found.
 *
 * Works against EITHER the default .env-configured sheet OR a sheet the
 * user linked for this specific job (job.sheetSpreadsheetId / the explicit
 * targetSpreadsheetId param) — same live-streaming behavior either way.
 */
export async function writeSearchHeader(job, targetSpreadsheetId = null) {
  const spreadsheetId = resolveTargetSpreadsheetId(job, targetSpreadsheetId);
  if (!isServiceAccountConfigured() || !spreadsheetId) return;

  const labelParts = buildSearchLabelParts(job);
  const queryLabel = labelParts.join(' / ') || 'Shopify Leads Search';
  const timestamp = new Date().toLocaleString();
  const tabName = config.googleSheetsTabName;

  const res = await appendRows(
    [
      [], // blank spacer row between searches
      [`Search: ${queryLabel} — started ${timestamp}`],
      HEADER_ROW,
    ],
    spreadsheetId,
    tabName
  );

  const startRow = parseStartRow(res?.data?.updates?.updatedRange);
  if (startRow) {
    await highlightMarkerRows(spreadsheetId, tabName, startRow + 1, startRow + 2);
  }
}

/**
 * Called once per scraped store, live, the instant it's found — same
 * moment it shows up in the website's results table. Writes to whichever
 * sheet is linked for this job (job.sheetSpreadsheetId), falling back to
 * the default .env-configured sheet when no sheet was linked for this job.
 */
export async function appendLead(job, store, targetSpreadsheetId = null) {
  const spreadsheetId = resolveTargetSpreadsheetId(job, targetSpreadsheetId);
  if (!isServiceAccountConfigured() || !spreadsheetId) return;

  const countryLabel = [job.countryName, job.countryCode].filter(Boolean).join(' ');
  const phoneNumber = store.phoneNumberIsBestGuess
    ? `${store.phoneNumber} (other country — not a confirmed ${countryLabel || 'target-country'} number)`
    : store.phoneNumber;

  await appendRows(
    [
      [
        store.storeName || '',
        store.websiteUrl || '',
        stripPlusForSheet(phoneNumber) || '',
        store.email || '',
        countryLabel || 'Not specified',
        job.zipCode || 'Not specified',
      ],
    ],
    spreadsheetId,
    config.googleSheetsTabName
  );
}

function buildDataRows(job, rows) {
  const countryLabel = [job.countryName, job.countryCode].filter(Boolean).join(' ');
  return rows.map((store) => {
    const phoneNumber = store.phoneNumberIsBestGuess
      ? `${store.phoneNumber} (other country — not a confirmed ${countryLabel || 'target-country'} number)`
      : store.phoneNumber;
    return [
      store.storeName || '',
      store.websiteUrl || '',
      stripPlusForSheet(phoneNumber) || '',
      store.email || '',
      countryLabel || 'Not specified',
      job.zipCode || 'Not specified',
    ];
  });
}

/**
 * On-demand export — called when the user clicks "Export → Google sheet"
 * on a finished (or in-progress) job. Pushes the job's results in one
 * batch, filtered by mode, with its own header block so it's clearly
 * separated from any live rows already in the sheet.
 *
 * mode: "numbers" (default) -> only rows with a found phone number
 *       "all" -> every scraped row, including "Not found" phone/email
 *
 * targetSpreadsheetId: optional. When provided (e.g. a user pasted their
 * own sheet's URL/ID in the frontend), writes there instead of the default
 * .env-configured sheet. Falls back to config.googleSheetsId when omitted,
 * so the old "single shared sheet" behavior keeps working unchanged.
 */
export async function exportJobResults(job, mode = 'numbers', targetSpreadsheetId = null) {
  const spreadsheetId = targetSpreadsheetId || config.googleSheetsId;

  if (!isServiceAccountConfigured() || !spreadsheetId) {
    return { ok: false, reason: 'not_configured' };
  }

  const rowsToExport =
    mode === 'all'
      ? job.results
      : job.results.filter((store) => store.phoneNumber && store.phoneNumber !== 'Not found');

  if (!rowsToExport.length) {
    return { ok: false, reason: 'no_rows' };
  }

  const labelParts = buildSearchLabelParts(job);
  const queryLabel = labelParts.join(' / ') || 'Shopify Leads Search';
  const timestamp = new Date().toLocaleString();
  const modeLabel = mode === 'all' ? 'All Data' : 'Numbers Only';
  const tabName = config.googleSheetsTabName;

  const dataRows = buildDataRows(job, rowsToExport);

  const res = await appendRows(
    [
      [], // blank spacer row
      [`Export (${modeLabel}): ${queryLabel} — ${timestamp}`],
      HEADER_ROW,
      ...dataRows,
    ],
    spreadsheetId,
    tabName
  );

  if (!res) {
    return { ok: false, reason: 'write_failed' };
  }

  const startRow = parseStartRow(res?.data?.updates?.updatedRange);
  if (startRow) {
    await highlightMarkerRows(spreadsheetId, tabName, startRow + 1, startRow + 2);
  }

  return { ok: true, rowCount: dataRows.length };
}

/**
 * NOTE: no longer called automatically by scrapeOrchestrator.js. Live rows
 * are now written per-store as they're scraped (see writeSearchHeader +
 * appendLead above, wired up in scrapeOrchestrator.js), so a final batch
 * dump here would just duplicate everything already in the sheet. Left in
 * place in case a "write a clean final summary block" feature is wanted
 * later — safe to call manually, just isn't wired into the job lifecycle.
 *
 * Writes the FINAL deduped + authenticity-cleaned result set as one batch.
 * Only writes to the default .env-configured sheet (isEnabled()).
 *
 * No-op if there are zero final results (nothing worth writing) or Sheets
 * isn't configured.
 */
export async function writeFinalResults(job) {
  if (!isEnabled()) return;
  if (!job.results?.length) return;

  const labelParts = buildSearchLabelParts(job);
  const queryLabel = labelParts.join(' / ') || 'Shopify Leads Search';
  const timestamp = new Date().toLocaleString();

  const dataRows = buildDataRows(job, job.results);

  const res = await appendRows(
    [
      [], // blank spacer row between searches
      [`Search: ${queryLabel} — completed ${timestamp}`],
      HEADER_ROW,
      ...dataRows,
    ],
    config.googleSheetsId,
    config.googleSheetsTabName
  );

  const startRow = parseStartRow(res?.data?.updates?.updatedRange);
  if (startRow) {
    await highlightMarkerRows(config.googleSheetsId, config.googleSheetsTabName, startRow + 1, startRow + 2);
  }
}

export default {
  writeSearchHeader,
  appendLead,
  exportJobResults,
  writeFinalResults,
  isEnabled,
  isServiceAccountConfigured,
  getServiceAccountEmail,
  extractSpreadsheetId,
  validateSheetAccess,
};