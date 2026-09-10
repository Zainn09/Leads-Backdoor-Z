import { v4 as uuidv4 } from 'uuid';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { fileURLToPath } from 'url';
import logger from '../utils/logger.js';
import statsService from '../services/statsService.js';
import { buildSearchLabelParts } from '../utils/labelBuilder.js';
import { broadcastProgress, broadcastResult, broadcastStatus } from '../services/socketService.js';
import { closeActivePages } from '../services/browserPool.js';

/**
 * Job store. Jobs live in process memory (fast, no DB needed) but every
 * result is ALSO appended to disk as soon as it's found. This is the fix
 * for: if the backend process crashes/restarts mid-scrape (e.g. an
 * unhandled error, or Puppeteer/Chromium dying), the in-memory Map is wiped
 * and everything scraped so far used to be lost forever — export would then
 * fail with "job not found" (or the whole server would be unreachable).
 * Now, whatever was already scraped survives the crash and can still be
 * exported once the server is back up, via loadPersistedJob().
 *
 * On Vercel (serverless, read-only filesystem except /tmp, and each
 * invocation may be a fresh instance anyway) we use the OS tmp dir instead
 * of a project folder. Persistence there is best-effort within a single
 * warm instance, not a guarantee across invocations — serverless functions
 * aren't a great fit for long unlimited-page scrapes regardless.
 */
const jobs = new Map();
// Was 1 hour — far shorter than real scrape jobs (9-10 hours), so the
// cleanup timer below was deleting jobs (from memory AND disk) while they
// were still actively running, causing "Job not found" on any long job.
// Raised well above the longest realistic job, and the timer is now a
// SLIDING window (reset on every update/result, see scheduleCleanup below)
// instead of a fixed one-shot from job creation — so an active job never
// expires mid-run; only a job that's been genuinely idle/finished for this
// long gets cleaned up.
const JOB_TTL_MS = 1000 * 60 * 60 * 24; // 24 hours of inactivity
const cleanupTimers = new Map();

const __dirname = path.dirname(fileURLToPath(import.meta.url)); // backend/src/jobs
const DATA_DIR = process.env.VERCEL
  ? path.join(os.tmpdir(), 'shopify-leads-jobs')
  : path.join(__dirname, '..', '..', 'data', 'jobs'); // -> backend/data/jobs

try {
  fs.mkdirSync(DATA_DIR, { recursive: true });
} catch (err) {
  logger.warn(`Could not create job persistence directory (${DATA_DIR}): ${err.message}`);
}

function labelSlugFor(job) {
  const parts = buildSearchLabelParts(job);
  const slug = parts.join('-');
  return (slug || 'search').slice(0, 80);
}

function fileNameFor(job, ext) {
  return `${labelSlugFor(job)}--${job.id}.${ext}`;
}

function findFileById(id, ext) {
  try {
    const match = fs
      .readdirSync(DATA_DIR)
      .find((f) => f.endsWith(`--${id}.${ext}`) || f === `${id}.${ext}`);
    return match ? path.join(DATA_DIR, match) : null;
  } catch {
    return null;
  }
}

function metaPathForJob(job) {
  return path.join(DATA_DIR, fileNameFor(job, 'meta.json'));
}

function resultsPathForJob(job) {
  return path.join(DATA_DIR, fileNameFor(job, 'ndjson'));
}

function persistMeta(job) {
  try {
    const { results, ...meta } = job;
    fs.writeFileSync(metaPathForJob(job), JSON.stringify(meta));
  } catch (err) {
    logger.warn(`Failed to persist job meta for ${job.id}: ${err.message}`);
  }
}

function persistResult(job, store) {
  try {
    fs.appendFileSync(resultsPathForJob(job), JSON.stringify(store) + '\n');
  } catch (err) {
    logger.warn(`Failed to persist result for job ${job.id}: ${err.message}`);
  }
}

function cleanupPersisted(id) {
  for (const ext of ['meta.json', 'ndjson']) {
    const p = findFileById(id, ext);
    if (!p) continue;
    try {
      fs.unlinkSync(p);
    } catch {
      // fine if it never existed
    }
  }
}

export function loadPersistedJob(id) {
  try {
    const metaFile = findFileById(id, 'meta.json');
    if (!metaFile) return null;
    const meta = JSON.parse(fs.readFileSync(metaFile, 'utf-8'));
    let results = [];
    const resultsFile = findFileById(id, 'ndjson');
    if (resultsFile && fs.existsSync(resultsFile)) {
      results = fs
        .readFileSync(resultsFile, 'utf-8')
        .split('\n')
        .filter(Boolean)
        .map((line) => {
          try {
            return JSON.parse(line);
          } catch {
            return null;
          }
        })
        .filter(Boolean);
    }
    return { ...meta, results, recoveredFromDisk: true };
  } catch (err) {
    logger.warn(`Failed to load persisted job ${id}: ${err.message}`);
    return null;
  }
}

export function createJob({
  countryCode,
  countryName,
  zipCode,
  zipCodes,
  maxPages,
  source,
  productType,
  countryIso2,
  sheetSpreadsheetId,
}) {
  const id = uuidv4();
  // zipCodes[] is OPTIONAL and additive: an empty/absent array means "no
  // batch" and every existing single-search code path runs exactly as
  // before, using zipCode (the original Town/ZIP field) alone.
  const cleanZipCodes = Array.isArray(zipCodes) ? zipCodes : [];
  const job = {
    id,
    countryCode,
    countryName: countryName || '',
    zipCode: zipCode || '',
    zipCodes: cleanZipCodes,
    maxPages,
    source: source === 'shopify_catalog' ? 'shopify_catalog' : 'google',
    productType: productType || '',
    countryIso2: countryIso2 || '',
    // Google Sheet the user linked BEFORE starting this search (pasted +
    // validated link in the form) — null means "no sheet linked for this
    // job", in which case sheetsService falls back to the single
    // .env-configured default sheet (if any) for live streaming.
    sheetSpreadsheetId: sheetSpreadsheetId || null,
    status: 'pending', // pending | searching | scraping | completed | failed | cancelled
    createdAt: Date.now(),
    updatedAt: Date.now(),
    error: null,
    progress: {
      searchPagesScraped: 0,
      totalSearchPages: maxPages,
      totalUrlsFound: 0,
      storesProcessed: 0,
      totalToProcess: 0,
      currentStoreUrl: null,
      duplicatesRemoved: 0,
      searchProviderFailed: false,
      // --- ZIP batch progress (only populated when zipCodes.length > 0) ---
      totalZipCodes: cleanZipCodes.length,
      completedZipCodes: 0,
      activeZipCodes: [],
      zipProgress: {},
    },
    results: [],
    cancelled: false,
  };
  jobs.set(id, job);
  persistMeta(job);
  scheduleCleanup(id);
  statsService.recordSearchStarted(job.source);
  return job;
}

export function getJob(id) {
  return jobs.get(id) || null;
}

export function updateJob(id, patch) {
  const job = jobs.get(id);
  if (!job) return null;
  Object.assign(job, patch, { updatedAt: Date.now() });
  persistMeta(job);
  scheduleCleanup(id); // push back the sliding TTL — job is still active
  // Live push (no-op if socket.io isn't running, e.g. on Vercel) — the
  // 2-second polling in the frontend keeps working regardless either way.
  broadcastStatus(id, job);
  return job;
}

export function updateProgress(id, progressPatch) {
  const job = jobs.get(id);
  if (!job) return null;
  Object.assign(job.progress, progressPatch);
  job.updatedAt = Date.now();
  scheduleCleanup(id); // push back the sliding TTL — job is still active
  // Was missing before: only updateJob() (status changes) persisted meta to
  // disk, so a crash/restart mid-scrape recovered the job (via
  // loadPersistedJob) with its progress numbers frozen at whatever they were
  // the last time status changed — not the actual up-to-date counts. Every
  // scraped result was still safe either way (addResult() below always
  // writes it to the .ndjson file immediately), but the recovered progress
  // bar itself could look stale. Persisting here too keeps both in sync.
  persistMeta(job);
  broadcastProgress(id, job);
  return job;
}

export function addResult(id, store) {
  const job = jobs.get(id);
  if (!job) return null;
  job.results.push(store);
  job.updatedAt = Date.now();
  scheduleCleanup(id); // push back the sliding TTL — job is still active
  persistResult(job, store);
  statsService.recordLeadFound(job.source);
  broadcastResult(id, job, store);
  return job;
}

export function cancelJob(id) {
  const job = jobs.get(id);
  if (!job) return null;
  job.cancelled = true;
  job.status = 'cancelled';
  persistMeta(job);
  broadcastStatus(id, job);
  // Force-close any Puppeteer pages that are mid-navigation right now,
  // instead of letting each one run out its own navigation timeout. This
  // is what actually frees up the backend quickly after Cancel — the
  // `cancelled` flag alone only stops NEW stores from starting; it doesn't
  // touch stores already in flight.
  closeActivePages().catch((err) => {
    logger.warn(`Failed to force-close active Puppeteer pages on cancel for job ${id}: ${err.message}`);
  });
  return job;
}

function scheduleCleanup(id) {
  // Sliding TTL: cancel any previous timer for this job and start a fresh
  // one. Called on creation AND on every updateJob/updateProgress/addResult
  // (see below), so as long as a job keeps producing activity, its cleanup
  // keeps getting pushed back and it never expires mid-scrape. Only a job
  // that's gone quiet (finished, crashed with no recovery, or abandoned)
  // for a full JOB_TTL_MS actually gets purged.
  const existing = cleanupTimers.get(id);
  if (existing) clearTimeout(existing);
  const timer = setTimeout(() => {
    jobs.delete(id);
    cleanupTimers.delete(id);
    cleanupPersisted(id);
  }, JOB_TTL_MS);
  timer.unref();
  cleanupTimers.set(id, timer);
}

export default {
  createJob,
  getJob,
  updateJob,
  updateProgress,
  addResult,
  cancelJob,
  loadPersistedJob,
};