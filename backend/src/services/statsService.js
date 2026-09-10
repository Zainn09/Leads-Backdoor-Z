import fs from 'fs';
import path from 'path';
import os from 'os';
import { fileURLToPath } from 'url';
import logger from '../utils/logger.js';

/**
 * Lifetime dashboard counters (total searches run, total leads found —
 * split by source: Google search vs Shopify Global Catalog).
 *
 * This is deliberately a SEPARATE file from jobManager.js's per-job
 * data/jobs/*.json — those are deleted after JOB_TTL_MS (1 hour, see
 * jobManager.js) so they can't be summed up for a running dashboard total.
 * stats.json is never cleaned up, so the Hero dashboard numbers keep
 * growing across jobs (and survive a backend restart).
 */
// BUG FIX: this used to be path.join(process.cwd(), 'data'), which depends
// on the folder the backend process happens to be launched FROM. That's
// why the Hero dashboard could sit stuck at 0 even while jobs were clearly
// running and finding leads: recordSearchStarted()/recordLeadFound() were
// writing stats.json into whatever "data" folder matched THAT run's cwd,
// which may not be the same "data" folder the /api/scrape/stats endpoint
// later reads from if the process was ever started a different way (a
// different terminal tab, an IDE run/debug config, `npm run dev` from the
// repo root instead of backend/, etc). Anchoring to this file's own
// location (via import.meta.url) makes it always resolve to backend/data,
// regardless of the launching cwd — matching jobManager.js's fix.
const __dirname = path.dirname(fileURLToPath(import.meta.url)); // backend/src/services
const DATA_DIR = process.env.VERCEL
  ? path.join(os.tmpdir(), 'shopify-leads-jobs')
  : path.join(__dirname, '..', '..', 'data'); // -> backend/data

const STATS_PATH = path.join(DATA_DIR, 'stats.json');

const DEFAULT_STATS = {
  totalSearches: 0,
  googleSearches: 0,
  catalogSearches: 0,
  totalLeads: 0,
  googleLeads: 0,
  catalogLeads: 0,
};

try {
  fs.mkdirSync(DATA_DIR, { recursive: true });
} catch (err) {
  logger.warn(`Could not create stats directory (${DATA_DIR}): ${err.message}`);
}

function readStats() {
  try {
    const raw = fs.readFileSync(STATS_PATH, 'utf-8');
    return { ...DEFAULT_STATS, ...JSON.parse(raw) };
  } catch {
    return { ...DEFAULT_STATS };
  }
}

function writeStats(stats) {
  try {
    fs.writeFileSync(STATS_PATH, JSON.stringify(stats));
  } catch (err) {
    logger.warn(`Failed to persist stats: ${err.message}`);
  }
}

// All read-modify-write calls below go through this single promise chain,
// one at a time, in the order they were called — even though the fs calls
// themselves are synchronous (so within ONE process there's no real race),
// this protects us the moment any of this becomes async (e.g. swapping the
// file for a database/Redis later) or the process is ever clustered.
// Cheap insurance, no behaviour change today.
let writeQueue = Promise.resolve();

function mutateStats(mutator) {
  // BUG FIX: previously nothing ever attached a .catch() to this chain. If
  // any single mutation ever threw, the whole chain would stay permanently
  // rejected and every future recordSearchStarted()/recordLeadFound() call
  // chained after it would silently no-op forever (the dashboard would
  // freeze at whatever number it was on, e.g. stuck at 0). Recovering the
  // chain on error means one bad write can't permanently kill live updates.
  writeQueue = writeQueue
    .catch(() => {})
    .then(() => {
      const stats = readStats();
      mutator(stats);
      writeStats(stats);
      return stats;
    });
  return writeQueue;
}

export function recordSearchStarted(source) {
  return mutateStats((stats) => {
    stats.totalSearches += 1;
    if (source === 'shopify_catalog') stats.catalogSearches += 1;
    else stats.googleSearches += 1;
  });
}

export function recordLeadFound(source) {
  return mutateStats((stats) => {
    stats.totalLeads += 1;
    if (source === 'shopify_catalog') stats.catalogLeads += 1;
    else stats.googleLeads += 1;
  });
}

// Corrects the lifetime counters after the fact — used once a job finishes
// and duplicate stores get removed (dedupeStores in scrapeOrchestrator.js).
// Every store that was scraped calls recordLeadFound() live, as soon as
// it's found, so the dashboard updates in real time WHILE a search is
// running. But some of those raw hits turn out to be duplicates of a store
// already found (same domain reached via two different search results) and
// get dropped from the final results. Without this call the lifetime
// "Leads found" counter would drift upward over time and stop matching the
// number of rows actually visible in the results table / exported file.
// `delta` is negative to remove leads, e.g. adjustLeads('google', -3).
export function adjustLeads(source, delta) {
  if (!delta) return writeQueue; // nothing to reconcile
  return mutateStats((stats) => {
    stats.totalLeads = Math.max(0, stats.totalLeads + delta);
    if (source === 'shopify_catalog') {
      stats.catalogLeads = Math.max(0, stats.catalogLeads + delta);
    } else {
      stats.googleLeads = Math.max(0, stats.googleLeads + delta);
    }
  });
}

export function getStats() {
  return readStats();
}

export default { recordSearchStarted, recordLeadFound, adjustLeads, getStats };