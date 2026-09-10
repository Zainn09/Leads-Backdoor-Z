import axios from 'axios';

const API_URL = import.meta.env.VITE_API_URL || 'http://localhost:5000';

// Exported so socket.js can connect to the same backend origin without
// duplicating the env-var fallback logic in two places.
export const BASE_URL = API_URL;

const client = axios.create({
  baseURL: `${API_URL}/api`,
  timeout: 90000,
});

export async function startScrape({
  countryCode,
  countryName,
  zipCode,
  zipCodes,
  maxPages,
  source,
  productType,
  sheetUrl,
}) {
  const { data } = await client.post('/scrape/start', {
    countryCode,
    countryName: countryName || undefined,
    zipCode: zipCode || undefined,
    // Optional — omitted entirely (undefined) when the user never adds any
    // ZIP chips, so the backend falls back to its normal single-search
    // behavior using zipCode/town above, unchanged.
    zipCodes: zipCodes && zipCodes.length ? zipCodes : undefined,
    maxPages: maxPages || undefined,
    source: source || undefined,
    productType: productType || undefined,
    // Optional — the user's connected Google Sheet link, so the backend
    // streams every store into it live, the instant it's scraped, instead
    // of only writing on a manual "Export" click. Omitted when no sheet is
    // linked, and the backend falls back to its own default sheet (if any).
    sheetUrl: sheetUrl || undefined,
  });
  return data;
}

export async function getProgress(jobId) {
  const { data } = await client.get(`/scrape/progress/${jobId}`);
  return data;
}

export async function getResults(jobId) {
  const { data } = await client.get(`/scrape/results/${jobId}`);
  return data;
}

export async function cancelScrape(jobId) {
  const { data } = await client.post(`/scrape/cancel/${jobId}`);
  return data;
}

export async function getStats() {
  const { data } = await client.get('/scrape/stats');
  return data;
}

export function exportUrl(jobId, mode = 'numbers') {
  const cleanMode = mode === 'all' ? 'all' : 'numbers';
  return `${API_URL}/api/scrape/export/${jobId}?mode=${cleanMode}`;
}

export async function downloadExport(jobId, mode = 'numbers') {
  const res = await fetch(exportUrl(jobId, mode));

  if (!res.ok) {
    let message = `Export failed (HTTP ${res.status}).`;
    try {
      const data = await res.json();
      if (data?.error) message = data.error;
    } catch {
      // response wasn't JSON — keep the generic message above
    }
    throw new Error(message);
  }

  const blob = await res.blob();

  const disposition = res.headers.get('Content-Disposition') || '';
  const match = disposition.match(/filename="?([^"]+)"?/);
  const filename = match ? match[1] : `shopify-leads-${jobId}.xlsx`;

  const blobUrl = window.URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = blobUrl;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.URL.revokeObjectURL(blobUrl);
}

// Whether Google Sheets export is configured on the backend at all, and
// (if so) which service-account email a user needs to share THEIR OWN
// sheet with, in order to have their leads written into it.
export async function getSheetsInfo() {
  const { data } = await client.get('/scrape/sheets-info');
  return data;
}

// Checks a user-pasted Google Sheet link right after they paste it (before
// they hit Export), so the UI can show "✓ Sheet connected" or a clear
// "share it with <email> first" error immediately.
export async function validateGoogleSheet(sheetUrl) {
  const { data } = await client.post('/scrape/validate-sheet', { sheetUrl });
  return data;
}

// sheetUrl is optional — omit it to use the app's single default sheet
// (GOOGLE_SHEETS_ID in the backend .env), or pass the user's own pasted
// Google Sheet link/ID to write there instead (must be shared with the
// service account email from getSheetsInfo() first).
export async function exportToGoogleSheet(jobId, mode = 'numbers', sheetUrl = null) {
  const cleanMode = mode === 'all' ? 'all' : 'numbers';
  const params = { mode: cleanMode };
  if (sheetUrl) params.sheetUrl = sheetUrl;
  const { data } = await client.get(`/scrape/export-sheet/${jobId}`, { params });
  return data;
}

export default {
  startScrape,
  getProgress,
  getResults,
  cancelScrape,
  exportUrl,
  downloadExport,
  exportToGoogleSheet,
  getSheetsInfo,
  validateGoogleSheet,
  getStats,
  BASE_URL,
};