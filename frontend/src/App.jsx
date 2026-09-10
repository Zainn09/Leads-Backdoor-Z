import React, { useEffect, useRef } from 'react';
import { Routes, Route, useLocation } from 'react-router-dom';
import { AnimatePresence, MotionConfig } from 'framer-motion';
import LandingPage from './pages/LandingPage.jsx';
import LeadsPage from './pages/LeadsPage.jsx';
import { TransitionFlashProvider } from './utils/transitionFlash.jsx';

// Home <-> Generate leads is an SPA route swap, not a real page load, so
// the browser keeps whatever scrollY the previous page was at — the new
// page then renders starting wherever that was (e.g. mid-page) instead of
// at the top. This resets the window scroll position back to 0 whenever
// the route (pathname) changes, except when the navigation carries a
// "#section" hash (Home/FAQs/Contact links), in which case LandingPage's
// own effect is responsible for smooth-scrolling to that section instead.
function ScrollToTop() {
  const location = useLocation();
  const prevPathname = useRef(location.pathname);

  useEffect(() => {
    if (location.pathname !== prevPathname.current) {
      prevPathname.current = location.pathname;
      if (!location.hash) {
        window.scrollTo(0, 0);
      }
    }
  }, [location.pathname, location.hash]);

  return null;
}

export default function App() {
  const location = useLocation();

  return (
    <MotionConfig reducedMotion="user">
      <TransitionFlashProvider>
        <ScrollToTop />
        <AnimatePresence mode="wait">
          <Routes location={location} key={location.pathname}>
            <Route path="/" element={<LandingPage />} />
            <Route path="/generate" element={<LeadsPage />} />
          </Routes>
        </AnimatePresence>
      </TransitionFlashProvider>
    </MotionConfig>
  );
}