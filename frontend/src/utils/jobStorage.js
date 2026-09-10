// Persists the currently-running job's id in localStorage (not
// sessionStorage) so it survives:
//   - navigating to the home page / FAQ and coming back to /generate
//   - a full page refresh
//   - closing the tab/browser (or the laptop/phone being shut) and
//     reopening it later, on the SAME device/browser
//
// The scrape itself always keeps running on the backend regardless of the
// frontend (see backend/src/jobs/jobManager.js + scrapeOrchestrator.js) —
// this file only makes sure the UI can find its way back to watching that
// same job instead of losing track of it.

const STORAGE_KEY = 'shopify_leads_active_job_id';

// Persists the user's "bring your own Google Sheet" link across searches
// and page reloads (same device/browser), so once they've connected a
// sheet it stays linked for every future search instead of asking again —
// this is the "already linked sheet" the search form auto-reconnects to on
// load.
const SHEET_STORAGE_KEY = 'shopify_leads_linked_sheet_url';

export function saveLinkedSheet(sheetUrl) {
  try {
    if (sheetUrl) {
      localStorage.setItem(SHEET_STORAGE_KEY, sheetUrl);
    }
  } catch {
    // Not being able to remember the linked sheet is a nice-to-have loss,
    // never worth crashing the app over.
  }
}

export function getLinkedSheet() {
  try {
    return localStorage.getItem(SHEET_STORAGE_KEY);
  } catch {
    return null;
  }
}

export function clearLinkedSheet() {
  try {
    localStorage.removeItem(SHEET_STORAGE_KEY);
  } catch {
    // fine if it was never set
  }
}

export function saveActiveJob(jobId) {
  try {
    if (jobId) {
      localStorage.setItem(STORAGE_KEY, jobId);
    }
  } catch {
    // localStorage can throw in private-browsing/storage-disabled contexts
    // — resuming a job on reopen is a nice-to-have, never worth crashing
    // the app over.
  }
}

export function getActiveJob() {
  try {
    return localStorage.getItem(STORAGE_KEY);
  } catch {
    return null;
  }
}

export function clearActiveJob() {
  try {
    localStorage.removeItem(STORAGE_KEY);
  } catch {
    // fine if it was never set
  }
}

export default {
  saveActiveJob,
  getActiveJob,
  clearActiveJob,
  saveLinkedSheet,
  getLinkedSheet,
  clearLinkedSheet,
};