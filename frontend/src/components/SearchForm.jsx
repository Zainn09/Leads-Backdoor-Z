import React, { useEffect, useState } from 'react';
import CountrySelect from './CountrySelect.jsx';
import TownSelect from './TownSelect.jsx';
import NicheSelect from './NicheSelect.jsx';
import { SHOPIFY_NICHES, SHOPIFY_NICHE_CATEGORIES } from '../data/shopifyNiches.js';
// Separate, much larger country list used ONLY when source === 'shopify_catalog'.
// "Search by Google" keeps using CountrySelect's default (data/countries.js).
import { CATALOG_COUNTRIES } from '../data/catalogCountries.js';
import { getSheetsInfo, validateGoogleSheet } from '../api';
import { saveLinkedSheet, getLinkedSheet, clearLinkedSheet } from '../utils/jobStorage';

// Value used for the "no niche" choice in the dropdown. Kept as a plain
// string (not '') so it still displays as a normal-looking selected option
// in NicheSelect's trigger button; it's converted to an empty productType
// right before the request is sent (see effectiveNiche below).
const NICHE_NONE = 'None';

// Same category list NicheSelect normally receives, with a standalone
// "None" choice pinned above every other group so it's always visible at
// the top of the panel (and matches when the user searches "none").
const NICHE_CATEGORIES_WITH_NONE = [
  { category: 'General', items: [NICHE_NONE] },
  ...SHOPIFY_NICHE_CATEGORIES,
];

export default function SearchForm({ onSubmit, disabled, initialSource }) {
  // Defaults to "google" like before, unless the page told us to open on
  // "shopify_catalog" instead (e.g. arrived via the bottom CTA banner).
  const [source, setSource] = useState(initialSource === 'shopify_catalog' ? 'shopify_catalog' : 'google');

  // --- Country/Town fields, shared by both sources. ---
  const [countryCode, setCountryCode] = useState('+1');
  const [countryName, setCountryName] = useState('United States');
  const [town, setTown] = useState('');

  // --- Optional ZIP-code batch (up to 10). Purely additive: leave this
  // empty and the search runs exactly like before, using Town above. Add
  // ZIP codes and the backend runs a separate search per ZIP instead. ---
  const MAX_ZIP_CODES = 10;
  const [zipCodes, setZipCodes] = useState([]);
  const [zipInput, setZipInput] = useState('');
  const [zipError, setZipError] = useState('');

  const addZipCode = () => {
    const value = zipInput.trim();
    if (!value) return;
    if (zipCodes.some((z) => z.toLowerCase() === value.toLowerCase())) {
      setZipError('That ZIP code is already added.');
      return;
    }
    if (zipCodes.length >= MAX_ZIP_CODES) {
      setZipError(`You can add up to ${MAX_ZIP_CODES} ZIP codes.`);
      return;
    }
    setZipCodes((prev) => [...prev, value]);
    setZipInput('');
    setZipError('');
  };

  const removeZipCode = (value) => {
    setZipCodes((prev) => prev.filter((z) => z !== value));
    setZipError('');
  };

  const handleZipKeyDown = (e) => {
    if (e.key === 'Enter' || e.key === ',') {
      e.preventDefault();
      addZipCode();
    }
  };

  // --- Niche field, shared by both sources (sent to the backend as
  // `productType` either way — Google folds it into the search query,
  // Shopify Catalog uses it as the catalog product-type query). ---
  const [niche, setNiche] = useState(SHOPIFY_NICHES[0]);

  // Actual value sent to the backend / used in previews: "None" means no
  // niche filter at all, so it collapses to ''. Shopify Catalog search
  // still needs a real niche (the backend uses it as the catalog's
  // product-type query), so "None" only works for Google search.
  const effectiveNiche = niche === NICHE_NONE ? '' : niche;

  // --- "Bring your own Google Sheet, linked live" ---
  // Connect it here (before starting a search) rather than only at export
  // time, so every store gets written into it the instant it's scraped —
  // same moment it shows up in the results table below — not just when the
  // user later clicks Export. Once connected, the link is remembered
  // (localStorage) so it stays "already linked" for future searches too.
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
      .catch(() => setSheetsEnabled(false));
  }, []);

  // Restore a previously-connected sheet on load and silently re-validate
  // it, so a returning user sees "✓ Connected" again without re-pasting the
  // link every time — this is the "already linked" sheet the user asked for.
  useEffect(() => {
    const saved = getLinkedSheet();
    if (!saved) return;
    setSheetUrlInput(saved);
    setSheetStatus('checking');
    validateGoogleSheet(saved)
      .then((result) => {
        setSheetStatus('connected');
        setConnectedSheetUrl(saved);
        setSheetStatusMsg(`✓ Connected: ${result.title}`);
      })
      .catch((err) => {
        setSheetStatus('error');
        setConnectedSheetUrl('');
        setSheetStatusMsg(err?.response?.data?.error || err.message || 'Could not reconnect to that sheet.');
      });
  }, []);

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
      saveLinkedSheet(url);
    } catch (err) {
      setSheetStatus('error');
      setConnectedSheetUrl('');
      setSheetStatusMsg(err?.response?.data?.error || err.message || 'Could not connect to that sheet.');
    }
  };

  const handleSheetUrlChange = (e) => {
    setSheetUrlInput(e.target.value);
    if (sheetStatus !== 'idle') {
      setSheetStatus('idle');
      setSheetStatusMsg('');
      setConnectedSheetUrl('');
    }
  };

  const handleDisconnectSheet = () => {
    setSheetUrlInput('');
    setSheetStatus('idle');
    setSheetStatusMsg('');
    setConnectedSheetUrl('');
    clearLinkedSheet();
  };

  const handleSubmit = (e) => {
    e.preventDefault();

    if (!countryCode.trim()) return;
    // Shopify Catalog search requires a real niche; Google search is fine
    // with none (it just drops that part of the search query).
    if (source === 'shopify_catalog' && !effectiveNiche) return;

    // Only send a sheetUrl once it's actually been validated/connected —
    // an unvalidated pasted-but-not-connected link never silently gets used.
    const sheetUrl = sheetStatus === 'connected' ? connectedSheetUrl : null;

    if (source === 'shopify_catalog') {
      onSubmit({
        source: 'shopify_catalog',
        productType: effectiveNiche,
        countryCode: countryCode.trim(),
        countryName: countryName.trim(),
        zipCode: town.trim(),
        zipCodes,
        sheetUrl,
      });
      return;
    }

    // Google source — now also scoped by niche, same as Shopify Catalog.
    onSubmit({
      source: 'google',
      productType: effectiveNiche,
      countryCode: countryCode.trim(),
      countryName: countryName.trim(),
      zipCode: town.trim(),
      zipCodes,
      sheetUrl,
    });
  };

  const googlePreviewParts = [
    countryName.trim() && `"${countryName.trim()}"`,
    '"powered by shopify"',
    effectiveNiche.trim() && `"${effectiveNiche.trim()}"`,
    zipCodes.length > 0 ? `"<ZIP>" × ${zipCodes.length}` : town.trim() && `"${town.trim()}"`,
  ].filter(Boolean);

  const catalogScopeParts = [
    countryName.trim() || 'any country',
    zipCodes.length > 0 ? `— ${zipCodes.length} ZIP codes (batch)` : town.trim() && `— ${town.trim()}`,
  ].filter(Boolean);

  const submitDisabled =
    disabled || !countryCode.trim() || (source === 'shopify_catalog' && !effectiveNiche);

  return (
    <form className="search-form" onSubmit={handleSubmit}>
      <div className="source-toggle" role="tablist" aria-label="Search via">
        <button
          type="button"
          className={`source-toggle-btn${source === 'google' ? ' active' : ''}`}
          onClick={() => setSource('google')}
          disabled={disabled}
        >
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
            <circle cx="11" cy="11" r="7" />
            <path d="M21 21l-4.3-4.3" />
          </svg>
          Search by Google
        </button>
        <button
          type="button"
          className={`source-toggle-btn${source === 'shopify_catalog' ? ' active' : ''}`}
          onClick={() => setSource('shopify_catalog')}
          disabled={disabled}
        >
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
            <path d="M6 2l1.5 4h9L18 2" />
            <path d="M3.5 8h17l-1.6 12a2 2 0 01-2 1.8H7.1a2 2 0 01-2-1.8L3.5 8z" />
            <path d="M9 12a3 3 0 006 0" />
          </svg>
          Search by Shopify Catalog
        </button>
      </div>

      <div className="search-form-fields">
        <div className="field">
          <label htmlFor="niche">Shopify Niche</label>
          <NicheSelect
            categories={NICHE_CATEGORIES_WITH_NONE}
            value={niche}
            onChange={setNiche}
            disabled={disabled}
          />
          {source === 'shopify_catalog' && niche === NICHE_NONE && (
            <p className="field-hint field-hint-warn">
              Shopify Catalog search needs a niche — pick one above, or switch to "Search by Google" to search with no niche filter.
            </p>
          )}
        </div>
      </div>

      <div className="search-form-fields">
        <div className="field">
          <label htmlFor="countryCode">Country</label>
          <CountrySelect
            id="countryCode"
            value={{ countryCode, countryName }}
            onChange={({ countryCode: code, countryName: name }) => {
              setCountryCode(code);
              setCountryName(name);
              setTown(''); // town list depends on country, so clear any stale value
              setZipCodes([]);
              setZipInput('');
              setZipError('');
            }}
            disabled={disabled}
            countries={source === 'shopify_catalog' ? CATALOG_COUNTRIES : undefined}
          />
        </div>

        <div className="field">
          <label htmlFor="town">Town</label>
          <TownSelect
            id="town"
            countryName={countryName}
            value={town}
            onChange={setTown}
            disabled={disabled}
          />
        </div>
      </div>

      <div className="search-form-fields">
        <div className="field">
          <label htmlFor="zipCodes">ZIP Codes (optional up to {MAX_ZIP_CODES}, for a batch search)</label>
          <div className="zip-chip-input">
            <input
              id="zipCodes"
              type="text"
              value={zipInput}
              onChange={(e) => setZipInput(e.target.value)}
              onKeyDown={handleZipKeyDown}
              placeholder="Enter ZIP code…"
              disabled={disabled || zipCodes.length >= MAX_ZIP_CODES}
            />
            <button
              type="button"
              className="btn btn-primary btn-compact"
              onClick={addZipCode}
              disabled={disabled || !zipInput.trim() || zipCodes.length >= MAX_ZIP_CODES}
            >
              Add
            </button>
          </div>
          {zipCodes.length > 0 && (
            <div className="zip-chip-list">
              {zipCodes.map((zip) => (
                <span key={zip} className="zip-chip">
                  {zip}
                  <button
                    type="button"
                    className="zip-chip-remove"
                    onClick={() => removeZipCode(zip)}
                    disabled={disabled}
                    aria-label={`Remove ${zip}`}
                  >
                    ×
                  </button>
                </span>
              ))}
            </div>
          )}
          {zipError && <p className="field-hint field-hint-warn">{zipError}</p>}
          <p className="field-hint">
            {zipCodes.length > 0
              ? `Batch mode: a separate search will run for each of these ${zipCodes.length} ZIP code${zipCodes.length > 1 ? 's' : ''}, results combined and de-duplicated.`
              : 'Leave empty to search once using the Town field above (or no location filter at all).'}
          </p>
        </div>
      </div>

      {source === 'google' ? (
        googlePreviewParts.length > 0 && (
          <div className="query-preview">
            <span className="query-preview-label">Search query:</span>
            <span className="query-preview-value">{googlePreviewParts.join(' ')}</span>
          </div>
        )
      ) : (
        effectiveNiche && (
          <div className="query-preview">
            <span className="query-preview-label">Search scope:</span>
            <span className="query-preview-value">
              "{effectiveNiche}" — Shopify Global Catalog, {catalogScopeParts.join(' ')}
            </span>
          </div>
        )
      )}

      {sheetsEnabled && (
        <div className="field search-form-sheet-connect">
          <label htmlFor="sheetUrl">Live Google Sheet (optional)</label>
          <div className="zip-chip-input">
            <input
              id="sheetUrl"
              type="text"
              placeholder="Paste your Google Sheet link"
              value={sheetUrlInput}
              onChange={handleSheetUrlChange}
              disabled={disabled}
            />
            {sheetStatus === 'connected' ? (
              <button
                type="button"
                className="btn btn-secondary btn-compact"
                onClick={handleDisconnectSheet}
                disabled={disabled}
              >
                Disconnect
              </button>
            ) : (
              <button
                type="button"
                className="btn btn-primary btn-compact"
                onClick={handleConnectSheet}
                disabled={disabled || !sheetUrlInput.trim() || sheetStatus === 'checking'}
              >
                {sheetStatus === 'checking' ? 'Checking…' : 'Connect'}
              </button>
            )}
          </div>
          <p className="field-hint">
            Share the sheet with <strong>{serviceAccountEmail}</strong> (Editor access), paste its link here, then
            hit Connect. Once connected, every store gets written into it live as it's scraped — same as the results
            below — and it stays linked for future searches too. Leave blank to skip.
          </p>
          {sheetStatus === 'connected' && <div className="success-banner">{sheetStatusMsg}</div>}
          {sheetStatus === 'error' && <div className="error-banner">{sheetStatusMsg}</div>}
        </div>
      )}

      <button type="submit" className="btn btn-primary btn-block btn-compact" disabled={submitDisabled}>
        {disabled ? 'Scraping…' : 'Start Scraping (All Pages)'}
      </button>
    </form>
  );
}