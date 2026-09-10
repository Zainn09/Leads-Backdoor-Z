import React from 'react';
import { motion } from 'framer-motion';
import Reveal from './Reveal.jsx';
import { useGenerateLeadsNav } from '../utils/transitionFlash.jsx';

// Step 13 — heading/paragraph in the bottom CTA get their own staggered
// entrance (independent of Reveal's whole-card animation on the banner
// itself) so the "Ready to find your next 100 Shopify leads?" copy has a
// bit of motion of its own instead of just riding in with the card.
const fadeUp = {
  hidden: { opacity: 0, y: 18 },
  show: { opacity: 1, y: 0, transition: { duration: 0.5, ease: 'easeOut' } },
};

// Step 8 — Bottom CTA gradient banner.
// Full-width rounded card in the brand gradient, placed directly above the
// footer. Reuses the existing "Generate leads" nav flow (same flash overlay
// as every other CTA on the site) instead of a plain <Link>.
export default function CtaBanner() {
  // This banner specifically promotes the Shopify Global Catalog method
  // (wider country coverage, pulled straight from Shopify's own catalog —
  // not a Google search), so it should land on the "Search by Shopify
  // Catalog" tab on /generate rather than the default "Search by Google"
  // one every other CTA on the site opens.
  const goToGenerate = useGenerateLeadsNav('shopify_catalog');

  return (
    <section id="cta" className="cta-banner-section">
      <div className="wrap">
        <Reveal as="div" className="cta-banner">
          <span className="cta-banner-shape cta-banner-shape-1" aria-hidden="true" />
          <span className="cta-banner-shape cta-banner-shape-2" aria-hidden="true" />
          <div className="cta-banner-content">
            <motion.h2
              variants={fadeUp}
              initial="hidden"
              whileInView="show"
              viewport={{ once: true, amount: 0.6 }}
            >
              Ready to find your next 100 Shopify leads?
            </motion.h2>
            <motion.p
              variants={fadeUp}
              initial="hidden"
              whileInView="show"
              viewport={{ once: true, amount: 0.6 }}
              transition={{ delay: 0.1 }}
            >
              Pick a niche and a country, we'll pull straight from Shopify's own Global Catalog
              and hand you verified store names, websites, phone numbers, and emails in minutes.
              No signup required.
            </motion.p>
            <motion.button
              type="button"
              className="btn cta-banner-btn"
              onClick={goToGenerate}
              variants={fadeUp}
              initial="hidden"
              whileInView="show"
              viewport={{ once: true, amount: 0.6 }}
              transition={{ delay: 0.2 }}
            >
              Generate leads now
            </motion.button>
          </div>
        </Reveal>
      </div>
    </section>
  );
}