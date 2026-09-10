import puppeteer from 'puppeteer';
import puppeteerCore from 'puppeteer-core';
import chromium from '@sparticuz/chromium';
import config from '../config.js';
import logger from '../utils/logger.js';

/**
 * Shared Puppeteer browser instance.
 *
 * On Vercel (serverless), we use puppeteer-core + @sparticuz/chromium
 * (a Chromium binary built for serverless environments).
 * On your local computer, we use the normal puppeteer package.
 */

let browserPromise = null;
let launching = false;

// --- Browser recycling ------------------------------------------------
// A long, broad job (e.g. "Furniture" across a whole country) can push
// the ONE shared browser instance through hundreds of pages back to
// back. Even though every page.close() succeeds, Chromium doesn't always
// fully release memory between pages, so RAM creeps up over the job and
// peaks right near the end — exactly when the backend needs to stay
// responsive to the frontend's progress polling. Closing and relaunching
// the browser every N pages resets that footprint periodically.
//
// `activePages` tracks how many scrapes are CURRENTLY using the browser
// (there can be several at once — see STORE_CONCURRENCY). We only ever
// recycle once that hits 0, so a recycle never closes the browser out
// from under a store that's mid-scrape.
let activePages = 0;
let pagesServedSinceLaunch = 0;

// Every open Puppeteer page (across all in-flight scrapes) is tracked here
// so a job cancellation can force them closed immediately instead of
// waiting for their in-flight page.goto()/page.content() to finish on its
// own. Closing a page while it's mid-navigation makes that pending promise
// reject right away, which the caller already catches (see storeScraper.js
// try/catch around every fetchHtmlWithPuppeteer() call).
//
// NOTE: the browser instance is shared/global (not per-job), so this closes
// EVERY currently-open page, not just the cancelled job's. In practice only
// one search job is ever active at a time (the frontend form is disabled
// while a job is running), so this is safe — but it's worth knowing if that
// ever changes.
const openPages = new Set();

async function launchBrowser() {
  logger.info('Launching shared Puppeteer browser instance...');

  const isVercel = !!process.env.VERCEL;

  const browser = isVercel
    ? await puppeteerCore.launch({
        args: chromium.args,
        executablePath: await chromium.executablePath(),
        headless: true,
      })
    : await puppeteer.launch({
        headless: config.puppeteerHeadless,
        args: [
          '--no-sandbox',
          '--disable-setuid-sandbox',
          '--disable-dev-shm-usage',
          '--disable-gpu',
          '--disable-extensions',
          '--disable-background-networking',
          '--blink-settings=imagesEnabled=false',
        ],
      });

  browser.on('disconnected', () => {
    logger.warn('Puppeteer browser disconnected. Will relaunch on next use.');
    browserPromise = null;
  });

  pagesServedSinceLaunch = 0;
  return browser;
}

export async function getBrowser() {
  if (!browserPromise) {
    launching = true;
    browserPromise = launchBrowser().finally(() => {
      launching = false;
    });
  }
  try {
    return await browserPromise;
  } catch (err) {
    browserPromise = null;
    throw err;
  }
}

// Closes the current browser (if idle) so the NEXT getBrowser() call
// launches a fresh one. Safe to call anytime — it's a no-op while pages
// are still active, or while a recycle threshold hasn't been reached yet.
async function maybeRecycleBrowser() {
  if (pagesServedSinceLaunch < config.maxPagesPerBrowser) return;
  if (activePages > 0) return; // wait for the browser to go idle first

  logger.info(
    `Recycling shared Puppeteer browser after ${pagesServedSinceLaunch} pages to keep memory from creeping up over a long job.`
  );
  await closeBrowser();
}

export async function withPage(fn) {
  const browser = await getBrowser();
  activePages += 1;
  const page = await browser.newPage();
  openPages.add(page);
  try {
    return await fn(page);
  } finally {
    openPages.delete(page);
    try {
      await withTimeout(page.close(), CLOSE_TIMEOUT_MS, 'page.close()');
    } catch (err) {
      logger.debug(`Failed to close Puppeteer page cleanly: ${err.message}`);
    }
    activePages -= 1;
    pagesServedSinceLaunch += 1;
    maybeRecycleBrowser().catch((err) => {
      logger.warn(`Failed to recycle Puppeteer browser: ${err.message}`);
    });
  }
}

// How long we'll wait for a single Puppeteer page (or the whole browser) to
// close before giving up on it. Without this, a page stuck mid-navigation
// when force-closed on cancel can hang its close() call forever — and since
// every job shares ONE browser instance/connection, that single stuck close
// can wedge the connection for every job that comes after it, not just the
// cancelled one. That's what used to make the whole app look "frozen" and
// need a hard refresh: the cancelled job's UI would unlock fine, but the
// NEXT scrape's very first Puppeteer page request would silently hang
// forever waiting on the same dead browser connection.
const CLOSE_TIMEOUT_MS = 5000;

function withTimeout(promise, ms, label) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms)),
  ]);
}

// Force-closes every currently-open page (i.e. every store scrape that's
// mid-flight through Puppeteer right now). Called on job cancellation so a
// slow page.goto()/page.content() doesn't keep the backend busy for the
// rest of that store's navigation timeout. Each page.close() here makes the
// corresponding pending promise in withPage()'s `fn` reject, and the
// `finally` above still runs normally to clean up bookkeeping.
export async function closeActivePages() {
  const pages = Array.from(openPages);
  if (pages.length === 0) return;
  logger.info(`Cancelling: force-closing ${pages.length} in-flight Puppeteer page(s).`);
  const results = await Promise.allSettled(
    pages.map((page) => withTimeout(page.close(), CLOSE_TIMEOUT_MS, 'page.close()'))
  );
  const anyStuck = results.some((r) => r.status === 'rejected');
  if (anyStuck) {
    // A page that won't close within the timeout usually means the whole
    // DevTools protocol connection to Chromium is wedged, not just that one
    // tab — recycle the entire shared browser now so the NEXT job's
    // getBrowser() launches a fresh instance instead of hanging on the same
    // dead connection.
    logger.warn('A Puppeteer page did not close in time on cancel — recycling the shared browser instance.');
    await closeBrowser();
  }
}

export async function closeBrowser() {
  if (!browserPromise) return;
  const currentBrowserPromise = browserPromise;
  // Reset immediately (before we even try to close) so that if the close
  // call below hangs, every OTHER concurrent/future getBrowser() call still
  // launches a brand-new browser right away instead of waiting on this one.
  browserPromise = null;
  activePages = 0;
  pagesServedSinceLaunch = 0;
  try {
    const browser = await currentBrowserPromise;
    await withTimeout(browser.close(), CLOSE_TIMEOUT_MS, 'browser.close()');
    logger.info('Shared Puppeteer browser closed.');
  } catch (err) {
    logger.warn(`Error closing Puppeteer browser: ${err.message}`);
  }
}

export function isLaunching() {
  return launching;
}

export default { getBrowser, withPage, closeBrowser, closeActivePages };