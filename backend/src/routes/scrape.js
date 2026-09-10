import { Router } from 'express';
import {
  startScrape,
  getProgress,
  getResults,
  exportResults,
  exportToGoogleSheet,
  getSheetsInfo,
  validateGoogleSheet,
  cancelScrape,
  getStats,
} from '../controllers/scrapeController.js';

const router = Router();

// Start a new scrape job -> { jobId }
router.post('/start', startScrape);

// Poll live progress of a job
router.get('/progress/:jobId', getProgress);

// Get full results collected so far (or final results once completed)
router.get('/results/:jobId', getResults);

// Download results as .xlsx
router.get('/export/:jobId', exportResults);

// Push results into a Google Sheet (?mode=all|numbers, optional ?sheetUrl=
// for the user's own sheet — falls back to the default .env sheet if omitted)
router.get('/export-sheet/:jobId', exportToGoogleSheet);

// Is Google Sheets configured at all, and which email to share a sheet with
router.get('/sheets-info', getSheetsInfo);

// Validate a user-pasted Google Sheet link before running an export against it
router.post('/validate-sheet', validateGoogleSheet);

// Cancel a running job
router.post('/cancel/:jobId', cancelScrape);

// Lifetime dashboard stats — total searches / leads, by source
router.get('/stats', getStats);

export default router;