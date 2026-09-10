import React, { useCallback, useEffect, useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { useGenerateLeadsNav } from '../utils/transitionFlash.jsx';
import { scrollToSection } from '../utils/scrollToSection.js';

export default function Header() {
  const [menuOpen, setMenuOpen] = useState(false);
  const goToGenerate = useGenerateLeadsNav();
  const location = useLocation();
  const navigate = useNavigate();

  useEffect(() => {
    const handleResize = () => {
      if (window.innerWidth > 920) setMenuOpen(false);
    };
    window.addEventListener('resize', handleResize);
    return () => window.removeEventListener('resize', handleResize);
  }, []);

  const closeMenu = () => setMenuOpen(false);

  // Step 2 — Home / FAQs / Contact all point at a section id on
  // LandingPage. If we're already on "/", just smooth-scroll there
  // directly. If we're on any other route (currently only "/generate"),
  // navigate to "/#<id>" first — LandingPage's own mount effect (see
  // pages/LandingPage.jsx) picks up the hash once the page has actually
  // mounted and scrolls then.
  const handleSectionNav = useCallback(
    (id) => (e) => {
      e.preventDefault();
      closeMenu();
      if (location.pathname === '/') {
        scrollToSection(id);
      } else {
        navigate(`/#${id}`);
      }
    },
    [location.pathname, navigate]
  );

   return (
    <header className="site-header">
      <nav className="nav">
        <a href="/#top" className="logo" onClick={handleSectionNav('top')}>
          <svg className="logo-mark" viewBox="0 0 32 32" fill="none">
            <path d="M16 2L29 24H3L16 2Z" fill="url(#g1)" />
            <path d="M16 12L23 24H9L16 12Z" fill="#081326" fillOpacity="0.35" />
            <defs>
              <linearGradient id="g1" x1="3" y1="24" x2="29" y2="2">
                <stop stopColor="#17B890" />
                <stop offset="1" stopColor="#3E7CFF" />
              </linearGradient>
            </defs>
          </svg>
          Shopify Leads Scraper
        </a>

        <ul className="navlinks">
          <li><a href="/#top" onClick={handleSectionNav('top')}>Home</a></li>
          <li><Link to="/generate">Generate leads</Link></li>
          <li><a href="/#faq" onClick={handleSectionNav('faq')}>FAQs</a></li>
          <li><a href="/#contact" onClick={handleSectionNav('contact')}>Contact</a></li>
        </ul>

        <button
          type="button"
          className="btn btn-primary btn-nav nav-cta-desktop"
          onClick={goToGenerate}
        >
          Generate leads
        </button>

        <button
          type="button"
          className={`nav-toggle${menuOpen ? ' is-open' : ''}`}
          aria-label={menuOpen ? 'Close menu' : 'Open menu'}
          aria-expanded={menuOpen}
          onClick={() => setMenuOpen((open) => !open)}
        >
          <span />
          <span />
          <span />
        </button>
      </nav>

      <div className={`nav-mobile${menuOpen ? ' is-open' : ''}`}>
        <ul className="nav-mobile-links">
          <li><a href="/#top" onClick={handleSectionNav('top')}>Home</a></li>
          <li><Link to="/generate" onClick={closeMenu}>Generate leads</Link></li>
          <li><a href="/#faq" onClick={handleSectionNav('faq')}>FAQs</a></li>
          <li><a href="/#contact" onClick={handleSectionNav('contact')}>Contact</a></li>
        </ul>
        <button
          type="button"
          className="btn btn-primary btn-nav"
          onClick={() => {
            closeMenu();
            goToGenerate();
          }}
        >
          Generate leads
        </button>
      </div>
    </header>
  );
}