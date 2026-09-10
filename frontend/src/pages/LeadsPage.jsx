import React, { useEffect, useRef, useState } from 'react';
import { motion } from 'framer-motion';
import { useLocation } from 'react-router-dom';
import Header from '../components/Header.jsx';
import Footer from '../components/Footer.jsx';
import SearchForm from '../components/SearchForm.jsx';
import ProgressBar from '../components/ProgressBar.jsx';
import ResultsTable from '../components/ResultsTable.jsx';
import LeadsModal from '../components/LeadsModal.jsx';
import ConfirmModal from '../components/ConfirmModal.jsx';
import ExportButton from '../components/ExportButton.jsx';
import Reveal from '../components/Reveal.jsx';
import { startScrape, getProgress, getResults, cancelScrape } from '../api';
import { getSocket, joinJobRoom, leaveJobRoom, disconnectSocket } from '../socket';
import { saveActiveJob, getActiveJob, clearActiveJob } from '../utils/jobStorage';
import { pageMotionProps } from '../utils/pageTransition.js';

const ACTIVE_STATUSES = ['pending', 'searching', 'scraping'];
const MAX_CONSECUTIVE_POLL_FAILURES = 4;

// How many rows show inline on the generator card before the user has to
// open the "all leads" view. Keeps the card compact instead of the page
// growing forever as results stream in.
const PREVIEW_ROWS = 10;

function describeError(err) {
  if (err?.response?.data?.error) {
    return err.response.data.error;
  }
  if (err?.code === 'ERR_NETWORK' || err?.message === 'Network Error') {
    return `Cannot reach the backend at ${import.meta.env.VITE_API_URL || 'http://localhost:5000'}. Is the backend running? Check for CORS_ORIGIN mismatch or a crashed server.`;
  }
  if (err?.code === 'ECONNABORTED') {
    return 'Request timed out while contacting the backend.';
  }
  return err?.message || 'Failed to start scraping job.';
}

// This is the exact scrape flow that used to live inline in App.jsx —
// moved here unchanged (jobId/polling/socket/results state and effects are
// identical) so the /generate route now owns it instead of the root route.
export default function LeadsPage() {
  // If we got here via a CTA that requested a specific tab (e.g. the bottom
  // banner linking straight to "Search by Shopify Catalog"), it's passed as
  // router state — see useGenerateLeadsNav(source) in transitionFlash.jsx.
  const location = useLocation();
  const initialSource = location.state?.source;

  const [jobId, setJobId] = useState(null);
  const [status, setStatus] = useState('idle');
  const [progress, setProgress] = useState({});
  const [results, setResults] = useState([]);
  const [errorMsg, setErrorMsg] = useState(null);
  const [showAllLeads, setShowAllLeads] = useState(false);
  const [showCancelConfirm, setShowCancelConfirm] = useState(false);
  const pollRef = useRef(null);
  const pollFailuresRef = useRef(0);
  const jobIdRef = useRef(null);
  // Guards against overlapping /progress requests: without this, if the
  // backend is slow to respond (e.g. busy scraping), the 2-second interval
  // keeps firing new requests on top of the one still pending, which piles
  // more load onto an already-slow backend and makes the UI look frozen
  // for much longer than necessary.
  const pollInFlightRef = useRef(false);

  const isActive = ACTIVE_STATUSES.includes(status);
  // Keeps the live status inside setTimeout callbacks below correct even
  // though those callbacks are scheduled with a delay (state captured in a
  // closure at schedule-time would otherwise go stale by the time the
  // timeout fires).
  const statusRef = useRef(status);
  useEffect(() => {
    statusRef.current = status;
  }, [status]);

  const cleanupSocket = () => {
    if (jobIdRef.current) leaveJobRoom(jobIdRef.current);
  };

  // Runs once. Wires up live socket listeners for whatever job is being
  // watched (jobIdRef.current) — this stays valid across a resumed job
  // too, since it always reads the ref rather than a jobId captured at
  // mount time.
  useEffect(() => {
    const socket = getSocket();

    const onProgress = (payload) => {
      if (payload.jobId !== jobIdRef.current) return;
      setStatus(payload.status);
      setProgress(payload.progress);
    };

    const onResult = (payload) => {
      if (payload.jobId !== jobIdRef.current) return;
      setResults((prev) => [...prev, payload.store]);
    };

    const onStatus = (payload) => {
      if (payload.jobId !== jobIdRef.current) return;
      setStatus(payload.status);
      if (payload.status === 'failed' && payload.error) {
        setErrorMsg(payload.error);
      }
      if (!ACTIVE_STATUSES.includes(payload.status)) {
        clearInterval(pollRef.current);
        cleanupSocket();
        // Job reached a final state (completed/failed/cancelled) — nothing
        // left to resume next time the page opens.
        clearActiveJob();
      }
    };

    socket.on('job:progress', onProgress);
    socket.on('job:result', onResult);
    socket.on('job:status', onStatus);

    return () => {
      socket.off('job:progress', onProgress);
      socket.off('job:result', onResult);
      socket.off('job:status', onStatus);
      clearInterval(pollRef.current);
      cleanupSocket();
      disconnectSocket();
    };
  }, []);

  // Runs once, after the socket listeners above are already attached.
  // If a job was left running (user went to the home page/FAQ, refreshed,
  // or closed and reopened the tab/browser), pick it back up: fetch its
  // current progress + results right away, then keep watching it exactly
  // like a freshly-started job (live socket updates + polling fallback)
  // until it finishes or the user cancels it.
  useEffect(() => {
    const savedJobId = getActiveJob();
    if (!savedJobId) return;

    let stale = false;

    (async () => {
      try {
        const progressData = await getProgress(savedJobId);
        if (stale) return;

        jobIdRef.current = savedJobId;
        setJobId(savedJobId);
        setStatus(progressData.status);
        setProgress(progressData.progress);

        const resultsData = await getResults(savedJobId);
        if (stale) return;
        setResults(resultsData.results || []);

        if (ACTIVE_STATUSES.includes(progressData.status)) {
          joinJobRoom(savedJobId);
          beginPolling(savedJobId);
        } else {
          // It finished while nobody was watching — show the final
          // results but there's nothing left to resume.
          clearActiveJob();
        }
      } catch {
        // Job no longer exists on the backend (e.g. it finished and its
        // 1-hour TTL passed, or the server was restarted with no
        // persisted file left) — just drop the stale reference silently.
        clearActiveJob();
      }
    })();

    return () => {
      stale = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleStart = async (formValues) => {
    setErrorMsg(null);
    setResults([]);
    setProgress({});
    setShowAllLeads(false);
    try {
      const { jobId: newJobId, status: newStatus } = await startScrape(formValues);
      jobIdRef.current = newJobId;
      setJobId(newJobId);
      setStatus(newStatus);
      saveActiveJob(newJobId);
      joinJobRoom(newJobId);
      beginPolling(newJobId);
    } catch (err) {
      setErrorMsg(describeError(err));
    }
  };

  const beginPolling = (id) => {
    clearInterval(pollRef.current);
    pollFailuresRef.current = 0;
    pollInFlightRef.current = false;
    pollRef.current = setInterval(async () => {
      if (pollInFlightRef.current) return; // previous /progress call hasn't returned yet — skip this tick
      pollInFlightRef.current = true;
      try {
        const progressData = await getProgress(id);
        pollFailuresRef.current = 0;
        setStatus(progressData.status);
        setProgress(progressData.progress);

        // Only fetch the full results array once, right when the job
        // settles (completed/failed/cancelled). While the job is still
        // active, results already arrive incrementally via the
        // `job:result` socket event (see onResult above) — re-fetching the
        // whole (growing) results array here too, every 2 seconds, on top
        // of a Puppeteer job that's already using real CPU/RAM, used to
        // pile up right when the array was largest (i.e. near the end of a
        // big search) and could stall the backend long enough to trip the
        // frontend's request-timeout fallback below.
        if (!ACTIVE_STATUSES.includes(progressData.status)) {
          clearInterval(pollRef.current);
          cleanupSocket();
          clearActiveJob();
          const resultsData = await getResults(id);
          setResults(resultsData.results);
          if (progressData.status === 'failed') {
            setErrorMsg(progressData.error || 'Scraping failed.');
          }
        }
      } catch (err) {
        pollFailuresRef.current += 1;
        if (pollFailuresRef.current < MAX_CONSECUTIVE_POLL_FAILURES) {
          return;
        }
        clearInterval(pollRef.current);
        setStatus('unknown');
        setErrorMsg(
          `${describeError(err)} The job may still be running on the backend — check back or start a new search.`
        );
      } finally {
        pollInFlightRef.current = false;
      }
    }, 2000);
  };

  // Fired by ExportButton once a Save All Data / Save Numbers Only export
  // (Excel or Google Sheet) actually succeeds. Per the requested behaviour,
  // the page must NEVER auto-refresh on its own — not when the job
  // completes, and not after an export. The user stays on the finished
  // results and refreshes manually whenever they want a clean page.
  const handleExported = () => {
    // Intentionally a no-op for auto-refresh purposes. Left in place (and
    // still wired up from ExportButton) in case future UI feedback for a
    // successful export needs a hook here — it just no longer reloads.
  };

  // Cancel button no longer cancels directly — it just opens the confirm
  // popup. The job keeps running untouched unless the user explicitly
  // confirms "Yes".
  const handleCancelClick = () => {
    if (!jobId) return;
    setShowCancelConfirm(true);
  };

  const handleConfirmCancel = async () => {
    setShowCancelConfirm(false);
    if (!jobId) return;
    try {
      const { status: cancelledStatus } = await cancelScrape(jobId);
      // Apply the cancellation locally the moment the backend confirms it,
      // instead of waiting on the live socket event / next poll tick to
      // unlock the form. Previously this function did nothing with the
      // response and just trusted a later 'job:status' push (or the 2s
      // poll) to flip `status` away from an active value — if that single
      // message was ever missed (a dropped/late socket event, a
      // backgrounded tab pausing timers, a reconnect happening at the
      // wrong moment, etc.) the page was stuck showing "scraping" forever,
      // the whole form stayed disabled, and nothing short of a hard
      // refresh would recover it. The backend's cancel endpoint already
      // returns the confirmed status synchronously (see
      // scrapeController.cancelScrape), so there's no reason to wait for
      // anything else.
      setStatus(cancelledStatus || 'cancelled');
      clearInterval(pollRef.current);
      cleanupSocket();
      clearActiveJob();
      // Job is confirmed stopped on the backend. Per the requested
      // behaviour, the page must NOT auto-refresh here — the "Cancelled"
      // state just stays on screen (status/isActive above already flips
      // the form back to enabled and hides the Cancel button) and the user
      // refreshes manually if/when they want to.
    } catch (err) {
      // The cancel request itself failed (network/server error) — the job
      // is genuinely still running on the backend, so leave the UI as-is
      // and let the user see why instead of silently doing nothing; they
      // can hit Cancel again.
      setErrorMsg(describeError(err));
    }
  };

  return (
    <motion.div className="page" {...pageMotionProps}>
      <Header />

      <section id="generate" className="generator generator-page">
        {/* Purely decorative floating glow orbs — see .generator-page-glow
            in styles.css. Sits behind everything (z-index: 0) and never
            intercepts clicks. */}
        <div className="generator-page-glow" aria-hidden="true">
          <span />
          <span />
          <span />
        </div>

        <div className="wrap">
          <Reveal className="section-head" duration={0.6}>
            <div className="eyebrow" style={{ justifyContent: 'center' }}>the tool</div>
            <h2>Generate your leads</h2>
            <p>
              Enter a country code, then get a page of matching Shopify store leads.
            </p>
          </Reveal>

          <Reveal delay={0.12} duration={0.6} y={36}>
            <div className="gen-card">
              <div className="gen-card-inner">
                <SearchForm onSubmit={handleStart} disabled={isActive} initialSource={initialSource} />

                {errorMsg && <div className="error-banner">{errorMsg}</div>}

                {jobId && (
                  <>
                    <ProgressBar status={status} progress={progress} resultsCount={results.length} />

                    <div className="actions-row">
                      {isActive && (
                        <button className="btn btn-secondary" onClick={handleCancelClick}>
                          Cancel job
                        </button>
                      )}
                      <ExportButton jobId={jobId} disabled={results.length === 0} onExported={handleExported} />
                    </div>

                    <ResultsTable results={results} limit={PREVIEW_ROWS} />

                    {results.length > PREVIEW_ROWS && (
                      <div className="show-more-row">
                        <button
                          type="button"
                          className="btn-show-more"
                          onClick={() => setShowAllLeads(true)}
                        >
                          Show more leads
                          <span className="btn-show-more-count">+{results.length - PREVIEW_ROWS}</span>
                        </button>
                      </div>
                    )}
                  </>
                )}
              </div>
            </div>
          </Reveal>
        </div>
      </section>

      <LeadsModal
        open={showAllLeads}
        onClose={() => setShowAllLeads(false)}
        results={results}
        status={jobId ? status : null}
        progress={progress}
      />

      <ConfirmModal
        open={showCancelConfirm}
        title="Cancel this job?"
        message="Are you sure you want to cancel? Leads already found will stay available, but scraping will stop for good — this can't be undone."
        confirmLabel="Yes, cancel it"
        cancelLabel="No, keep running"
        onConfirm={handleConfirmCancel}
        onCancel={() => setShowCancelConfirm(false)}
      />

      <Footer />
    </motion.div>
  );
}