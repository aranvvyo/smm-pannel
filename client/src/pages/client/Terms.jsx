import { TOS_TITLE, TOS_SECTIONS } from '../../content/termsOfService.js';
import { PREVIOUS_TERMS_SECTIONS } from '../../content/previousTerms.js';
import { ADDITIONAL_TERMS } from '../../content/additionalTerms.js';

// The Terms page renders two texts from content modules:
//   1. The owner's Terms & Conditions (content/termsOfService.js, generated
//      verbatim from the supplied document — do not hand-edit the wording).
//   2. The previously published terms (content/previousTerms.js), kept so no
//      existing term is removed. Shown collapsed under a supplementary heading.

const headingId = (text) => 'tos-' + String(text).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

// Group consecutive bullet items into one <ul>; sub-items (a), b), c)) are
// rendered as indented paragraphs that follow their parent.
function ItemList({ items }) {
  const out = [];
  let bucket = null;
  items.forEach((item, i) => {
    if (item.marker === 'bullet') {
      if (!bucket) { bucket = []; out.push({ type: 'ul', key: `ul${i}`, items: bucket }); }
      bucket.push(item.text);
    } else {
      bucket = null;
      out.push({ type: item.marker === 'sub' ? 'sub' : 'p', key: `p${i}`, text: item.text });
    }
  });
  return out.map((block) => {
    if (block.type === 'ul') {
      return (
        <ul key={block.key} className="tos-list">
          {block.items.map((t, j) => <li key={j}>{t}</li>)}
        </ul>
      );
    }
    return <p key={block.key} className={block.type === 'sub' ? 'tos-sub' : undefined}>{block.text}</p>;
  });
}

function TosSection({ section }) {
  const isNotice = section.heading === 'IMPORTANT ANNOUNCEMENT';
  const isHindi = section.heading === 'हिंदी सूचना';
  const body = <ItemList items={section.items} />;
  return (
    <section
      className={isNotice ? 'tos-notice' : 'tos-section'}
      aria-labelledby={section.heading ? headingId(section.heading) : undefined}
      lang={isHindi ? 'hi' : undefined}
    >
      {section.heading && <h2 id={headingId(section.heading)} className="tos-heading">{section.heading}</h2>}
      {body}
    </section>
  );
}

function PreviousSection({ section }) {
  return (
    <div className="tos-section" style={{ overflowWrap: 'anywhere' }}>
      <h3 className="tos-subheading">{section.title}</h3>
      {section.paras.map((t, i) => <p key={i}>{t}</p>)}
      {section.list && (
        <ul className="tos-list">
          {section.list.map((item) => <li key={item}>{item}</li>)}
        </ul>
      )}
      {section.after && section.after.map((t, i) => <p key={`a${i}`}>{t}</p>)}
    </div>
  );
}

export default function TermsPage() {
  return (
    <div className="card tos-page" style={{ maxWidth: 760, margin: '0 auto' }}>
      <h1 className="page-title">Terms of Service</h1>
      <p className="tos-doc-title">{TOS_TITLE}</p>

      <p className="tos-intro">
        These Terms govern your use of InstaSMM (instasmm.store). Please also read our{' '}
        <a href="/refund-policy">Refund, Deposit &amp; Payment Policy</a> and our{' '}
        <a href="/privacy">Privacy Policy</a>.
      </p>

      {TOS_SECTIONS.map((section, i) => (
        <TosSection key={section.heading || `intro-${i}`} section={section} />
      ))}

      <section className="tos-section" aria-labelledby="tos-amounts">
        <h2 id="tos-amounts" className="tos-heading">{ADDITIONAL_TERMS.heading}</h2>
        <ul className="tos-list">
          {ADDITIONAL_TERMS.items.map((t) => <li key={t}>{t}</li>)}
        </ul>
      </section>

      <details className="tos-supplementary">
        <summary>Supplementary terms (previously published)</summary>
        <p className="tos-intro">
          The terms below were published on this site before the Terms &amp; Conditions above.
        </p>
        {PREVIOUS_TERMS_SECTIONS.map((s) => <PreviousSection key={s.title} section={s} />)}
      </details>
    </div>
  );
}
