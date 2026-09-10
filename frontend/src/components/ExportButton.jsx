import React, { useState, useRef, useEffect } from 'react';
import { downloadExport, exportToGoogleSheet, getSheetsInfo, validateGoogleSheet } from '../api';

// onExported: optional callback fired once a Save All Data / Save Numbers
// Only export (Excel or Google Sheet, doesn't matter which) actually
// succeeds. LeadsPage uses this to know the user has "saved" their leads —
// see the auto-refresh-after-save-or-cancel feature there.
export default function ExportButton({ jobId, disabled, onExported }) {
  const [isExporting, setIsExporting] = useState(false);
  const [errorMsg, setErrorMsg] = useState(null);
  const [successMsg, setSuccessMsg] = useState(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const wrapRef = useRef(null);

  // --- "Bring your own Google Sheet" state ---
  // sheetsEnabled: is Google Sheets configured on the backend at all
  // serviceAccountEmail: what the user needs to share THEIR sheet with
  const [sheetsEnabled, setSheetsEnabled] = useState(false);
  const [serviceAccountEmail, setServiceAccountEmail] = useState('');
  const [sheetUrlInput, setSheetUrlInput] = useState('');
  // 'idle' | 'checking' | 'connected' | 'error'
  const [sheetStatus, setSheetStatus] = useState('idle');
  const [sheetStatusMsg, setSheetStatusMsg] = useState('');
  const [connectedSheetUrl, setConnectedSheetUrl] = useState('');

  useEffect(() => {
    getSheetsInfo()
      .then((info) => {
        setSheetsEnabled(!!info.enabled);
        setServiceAccountEmail(info.serviceAccountEmail || '');
      })
      .catch(() => {
        // If this call fails, just hide the "bring your own sheet" input —
        // the Google-sheet export buttons still work off the server's
        // default sheet (or will show a clear error if that isn't set up).
        setSheetsEnabled(false);
      });
  }, []);

  useEffect(() => {
    if (!menuOpen) return;
    const handleClickOutside = (e) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target)) {
        setMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, [menuOpen]);

  const handleConnectSheet = async () => {
    const url = sheetUrlInput.trim();
    if (!url) return;
    setSheetStatus('checking');
    setSheetStatusMsg('');
    try {
      const result = await validateGoogleSheet(url);
      setSheetStatus('connected');
      setConnectedSheetUrl(url);
      setSheetStatusMsg(`✓ Connected: ${result.title}`);
    } catch (err) {
      setSheetStatus('error');
      setConnectedSheetUrl('');
      setSheetStatusMsg(err?.response?.data?.error || err.message || 'Could not connect to that sheet.');
    }
  };

  const handleSheetUrlChange = (e) => {
    setSheetUrlInput(e.target.value);
    // Any edit invalidates a previous "connected" check — re-validate on
    // next "Connect" click rather than silently exporting to a stale sheet.
    if (sheetStatus !== 'idle') {
      setSheetStatus('idle');
      setSheetStatusMsg('');
      setConnectedSheetUrl('');
    }
  };

  // destination: "excel" -> downloads a .xlsx file
  //              "sheet" -> pushes the rows into a Google Sheet
  // mode: "all" -> every store found, including rows with no phone/email
  //       "numbers" -> only stores where a phone number was found
  const runExport = async (destination, mode) => {
    if (!jobId || isExporting) return;

    // If the user typed a sheet link but never clicked "Connect" (or edited
    // it after connecting), validate it now rather than exporting to the
    // wrong place or failing with a confusing server error.
    if (destination === 'sheet' && sheetUrlInput.trim() && sheetStatus !== 'connected') {
      await handleConnectSheet();
      if (sheetStatus === 'error') return;
    }

    setMenuOpen(false);
    setErrorMsg(null);
    setSuccessMsg(null);
    setIsExporting(true);
    try {
      if (destination === 'sheet') {
        const targetSheetUrl = sheetUrlInput.trim() ? connectedSheetUrl || sheetUrlInput.trim() : null;
        const result = await exportToGoogleSheet(jobId, mode, targetSheetUrl);
        setSuccessMsg(`Exported ${result.rowCount} row${result.rowCount === 1 ? '' : 's'} to your Google sheet.`);
      } else {
        await downloadExport(jobId, mode);
      }
      // Export genuinely succeeded (no throw above) — let the parent know
      // the user has "saved" this job's leads.
      onExported?.();
    } catch (err) {
      const serverMsg = err?.response?.data?.error;
      setErrorMsg(serverMsg || err.message || 'Failed to export. Please try again.');
    } finally {
      setIsExporting(false);
    }
  };

  return (
    <div className="export-button-wrap" ref={wrapRef}>
      <button
        className="btn btn-export"
        onClick={() => setMenuOpen((open) => !open)}
        disabled={disabled || isExporting}
      >
        {isExporting ? 'Exporting…' : '⬇ Export'}
      </button>

      {menuOpen && (
        <div className="export-menu">
          <div className="export-menu-section-label">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
              <rect x="3" y="3" width="18" height="18" rx="2" />
              <path d="M3 9h18M9 21V9" />
            </svg>
            Excel sheet
          </div>
          <button type="button" className="export-menu-option" onClick={() => runExport('excel', 'all')}>
            <span className="export-menu-option-icon">
              <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4" />
                <path d="M7 10l5 5 5-5" />
                <path d="M12 15V3" />
              </svg>
            </span>
            <span className="export-menu-option-text">
              <span className="export-menu-option-title">Save All Data</span>
              <span className="export-menu-option-sub">Every store found, including rows with no phone/email</span>
            </span>
          </button>
          <button type="button" className="export-menu-option" onClick={() => runExport('excel', 'numbers')}>
            <span className="export-menu-option-icon">
              <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M22 16.92v3a2 2 0 01-2.18 2 19.79 19.79 0 01-8.63-3.07 19.5 19.5 0 01-6-6 19.79 19.79 0 01-3.07-8.67A2 2 0 014.11 2h3a2 2 0 012 1.72c.127.96.362 1.903.7 2.81a2 2 0 01-.45 2.11L8.09 9.91a16 16 0 006 6l1.27-1.27a2 2 0 012.11-.45c.907.338 1.85.573 2.81.7A2 2 0 0122 16.92z" />
              </svg>
            </span>
            <span className="export-menu-option-text">
              <span className="export-menu-option-title">Save Data with Numbers Only</span>
              <span className="export-menu-option-sub">Only stores where a phone number was found</span>
            </span>
          </button>

          <div className="export-menu-divider" />

          <div className="export-menu-section-label export-menu-section-label-sheet">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8z" />
              <path d="M14 2v6h6" />
              <path d="M8 13h8M8 17h8M8 9h1" />
            </svg>
            Google sheet
          </div>

          {sheetsEnabled && (
            <div className="export-menu-sheet-connect">
              <input
                type="text"
                className="export-menu-sheet-input"
                placeholder="Paste your Google Sheet link"
                value={sheetUrlInput}
                onChange={handleSheetUrlChange}
                onClick={(e) => e.stopPropagation()}
              />
              <button
                type="button"
                className="export-menu-sheet-connect-btn"
                onClick={(e) => {
                  e.stopPropagation();
                  handleConnectSheet();
                }}
                disabled={!sheetUrlInput.trim() || sheetStatus === 'checking'}
              >
                {sheetStatus === 'checking' ? 'Checking…' : 'Connect'}
              </button>
              <div className="export-menu-sheet-hint">
                Share the sheet with <strong>{serviceAccountEmail}</strong> (Editor access) first, then paste its
                link here. Leave this blank to use the app's default sheet instead.
              </div>
              {sheetStatus === 'connected' && <div className="success-banner">{sheetStatusMsg}</div>}
              {sheetStatus === 'error' && <div className="error-banner">{sheetStatusMsg}</div>}
            </div>
          )}

          <button type="button" className="export-menu-option export-menu-option-sheet" onClick={() => runExport('sheet', 'all')}>
            <span className="export-menu-option-icon">
              <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4" />
                <path d="M7 10l5 5 5-5" />
                <path d="M12 15V3" />
              </svg>
            </span>
            <span className="export-menu-option-text">
              <span className="export-menu-option-title">Save All Data</span>
              <span className="export-menu-option-sub">Every store found, including rows with no phone/email</span>
            </span>
          </button>
          <button type="button" className="export-menu-option export-menu-option-sheet" onClick={() => runExport('sheet', 'numbers')}>
            <span className="export-menu-option-icon">
              <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M22 16.92v3a2 2 0 01-2.18 2 19.79 19.79 0 01-8.63-3.07 19.5 19.5 0 01-6-6 19.79 19.79 0 01-3.07-8.67A2 2 0 014.11 2h3a2 2 0 012 1.72c.127.96.362 1.903.7 2.81a2 2 0 01-.45 2.11L8.09 9.91a16 16 0 006 6l1.27-1.27a2 2 0 012.11-.45c.907.338 1.85.573 2.81.7A2 2 0 0122 16.92z" />
              </svg>
            </span>
            <span className="export-menu-option-text">
              <span className="export-menu-option-title">Save Data with Numbers Only</span>
              <span className="export-menu-option-sub">Only stores where a phone number was found</span>
            </span>
          </button>
        </div>
      )}

      {errorMsg && <div className="error-banner">{errorMsg}</div>}
      {successMsg && <div className="success-banner">{successMsg}</div>}
    </div>
  );
}