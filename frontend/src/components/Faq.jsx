import React, { useState } from 'react';
import Reveal from './Reveal.jsx';
import CommentsRibbon from './CommentsRibbon.jsx';

const FAQ_ITEMS = [
  {
    q: 'What is Shopify Leads Scraper?',
    a: "A tool that finds Shopify stores by niche and country, via Google search or Shopify's own catalog, then pulls each store's name, phone number, and email into one list.",
  },
  {
    q: 'What data do I get for each lead?',
    a: 'Store name, website URL, phone number, and email address, exportable as an Excel file.',
  },
  {
    q: 'Can I search by niche?',
    a: 'Yes, pick a Shopify niche (e.g. Skincare, Furniture, Pet Supplies) for both "Search by Google" and "Search by Shopify Catalog" to narrow results down to stores in that category.',
  },
  {
    q: 'Which countries are supported?',
    a: '"Search by Google" currently covers the United States (+1), Canada (+1), and United Kingdom (+44), each with an optional town filter. "Search by Shopify Catalog" supports a much wider list of countries.',
  },
  {
    q: 'Is my search data stored anywhere?',
    a: 'Each search runs as its own job. Results are kept only long enough for you to view or export them, then cleared automatically.',
  },
  {
    q: 'What happens if Google blocks the scraper mid-run?',
    a: 'The job still completes with whatever candidate URLs were already found before the block, it fails gracefully instead of losing your progress. Slowing down the request rate or switching to "Search by Shopify Catalog" avoids this entirely.',
  },
];

function Chevron() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round">
      <path d="M6 9l6 6 6-6" />
    </svg>
  );
}

// Single-open accordion item. Height animation uses the CSS grid
// `grid-template-rows: 0fr -> 1fr` trick (see .faq-acc-answer-wrap in
// styles.css) so the answer expands/collapses smoothly without any JS
// height measuring.
function AccordionItem({ item, index, isOpen, onToggle }) {
  return (
    <div className={`faq-acc-item${isOpen ? ' is-open' : ''}`}>
      <button
        type="button"
        className="faq-acc-question"
        onClick={onToggle}
        aria-expanded={isOpen}
      >
        <span className="faq-acc-tag">Q{index + 1}</span>
        <span className="faq-acc-q-text">{item.q}</span>
        <span className="faq-acc-chevron" aria-hidden="true">
          <Chevron />
        </span>
      </button>
      <div className="faq-acc-answer-wrap">
        <div className="faq-acc-answer-inner">
          <p className="faq-acc-answer">{item.a}</p>
        </div>
      </div>
    </div>
  );
}

export default function Faq() {
  // First question open by default, same as the reference layout.
  const [openIndex, setOpenIndex] = useState(0);

  const toggle = (idx) => {
    setOpenIndex((current) => (current === idx ? -1 : idx));
  };

  return (
    <section id="faq" className="faq-section">
      <div className="faq-glow" aria-hidden="true" />
      <div className="wrap">
        <Reveal as="div" className="section-head">
          <div className="eyebrow" style={{ justifyContent: 'center' }}>questions</div>
          <h2>Frequently asked questions</h2>
          <p>Everything you need to know, question and answer together, no clicking around.</p>
        </Reveal>

        {/* Comments scroll sideways (left to right) behind the FAQ card
            (tucked underneath via negative margin + z-index, no vertical
            motion). Click a question to expand its answer; the scroll
            keeps going independent of the accordion state. */}
        <Reveal as="div" delay={0.1} duration={0.6} y={30}>
          <div className="faq-merge">
            <div className="faq-merge-left">
              <div className="faq-acc-list">
                {FAQ_ITEMS.map((item, idx) => (
                  <AccordionItem
                    key={item.q}
                    item={item}
                    index={idx}
                    isOpen={openIndex === idx}
                    onToggle={() => toggle(idx)}
                  />
                ))}
              </div>
            </div>

            <div className="faq-merge-right">
              <CommentsRibbon />
            </div>
          </div>
        </Reveal>
      </div>
    </section>
  );
}