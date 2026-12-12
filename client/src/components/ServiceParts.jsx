import { useMemo, useRef, useState } from 'react';
import { Icon } from '../ui.jsx';
import { fmtRatePer1k, serviceIdLabel } from '../lib/serviceFormat.js';
import { filterServices } from '../lib/serviceSearch.js';

// The service section is two separate boxes:
//   ServiceList   — the services in the chosen category; tap one to select it.
//   ServiceSearch — a keyword/ID search across every service; results appear below it.
// Both report the same selection, so the order form has one service at a time.

const MAX_ROWS = 60;

const rangeOf = (s) => (s.min != null && s.max != null
  ? `${Number(s.min).toLocaleString('en-IN')}–${Number(s.max).toLocaleString('en-IN')}` : '');

function ServiceRow({ s, active, onPick, showCategory, id }) {
  const meta = [
    showCategory && s.category_name,
    s.price_per_1k != null && `${fmtRatePer1k(s.price_per_1k)} / 1000`,
    rangeOf(s) && `Qty ${rangeOf(s)}`,
  ].filter(Boolean).join(' · ');
  return (
    <li id={id} role="option" aria-selected={active} className={`svc-row${active ? ' is-active' : ''}`}
      onClick={() => onPick(s)}>
      <span className="svc-id-badge">{serviceIdLabel(s)}</span>
      <span className="svc-row-main">
        <span className="svc-row-name">{s.name}{s.hot && <span className="hot-tag">🔥 Hot</span>}</span>
        {meta && <span className="svc-row-meta">{meta}</span>}
      </span>
    </li>
  );
}

// Selected service: a summary card with a Change button.
export function SelectedService({ svc, onChange }) {
  return (
    <div className="svc-selected" aria-live="polite">
      <div className="svc-selected-main">
        <span className="svc-id-badge">{serviceIdLabel(svc)}</span>
        <span className="svc-selected-name">{svc.name}{svc.hot && <span className="hot-tag">🔥 Hot</span>}</span>
      </div>
      <div className="svc-selected-meta">
        {svc.price_per_1k != null && <span>{fmtRatePer1k(svc.price_per_1k)} / 1000</span>}
        {svc.min != null && svc.max != null && <span>Qty {rangeOf(svc)}</span>}
        <button type="button" className="svc-change" onClick={onChange}>Change</button>
      </div>
    </div>
  );
}

// Box 2 — services in the selected category.
export function ServiceList({ options, selectedId, onSelect, selected, onClear, emptyMessage }) {
  if (selected) return <SelectedService svc={selected} onChange={onClear} />;
  const shown = options.slice(0, MAX_ROWS);
  const extra = Math.max(0, options.length - shown.length);
  return (
    <ul role="listbox" aria-label="Services in this category" className="svc-list svc-list-static">
      {shown.map((s) => (
        <ServiceRow key={s.id} s={s} active={String(s.id) === String(selectedId)} onPick={onSelect} id={`svc-opt-${s.id}`} />
      ))}
      {shown.length === 0 && <li className="svc-empty" role="presentation">{emptyMessage || 'No services in this category.'}</li>}
      {extra > 0 && <li className="svc-more" role="presentation">{extra.toLocaleString('en-IN')} more. Use Search to narrow down.</li>}
    </ul>
  );
}

// Box 3 — keyword and ID search across every service.
export function ServiceSearch({ allServices, onSelect, selected }) {
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const inputRef = useRef(null);
  const results = useMemo(() => (query.trim() ? filterServices(allServices, query) : []), [allServices, query]);
  const shown = results.slice(0, MAX_ROWS);
  const extra = Math.max(0, results.length - shown.length);

  const pick = (s) => {
    onSelect(s);
    setQuery('');
    setActive(0);
  };
  const onKeyDown = (e) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); setActive((i) => Math.min(i + 1, shown.length - 1)); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setActive((i) => Math.max(i - 1, 0)); }
    else if (e.key === 'Enter' && shown[active]) { e.preventDefault(); pick(shown[active]); }
    else if (e.key === 'Escape') setQuery('');
  };

  return (
    <div className="svc-search">
      <div className="input-shell svc-search-input">
        <Icon name="search" size={16} style={{ color: 'var(--faint)' }} />
        <input
          id="svc-search"
          ref={inputRef}
          type="search"
          className="input-inner"
          value={query}
          onChange={(e) => { setQuery(e.target.value); setActive(0); }}
          onKeyDown={onKeyDown}
          placeholder="Type an ID or keywords, e.g. 6197 or youtube views"
          aria-label="Search services by ID or keyword"
          autoComplete="off"
          autoCorrect="off"
          spellCheck={false}
          enterKeyHint="search"
        />
        {query && (
          <button type="button" className="svc-search-clear" aria-label="Clear search" onClick={() => { setQuery(''); inputRef.current?.focus(); }}>
            <Icon name="x" size={14} />
          </button>
        )}
      </div>

      {query.trim() && (
        <div className="svc-search-results">
          <div className="svc-search-count">
            {results.length === 0
              ? 'No match. Try fewer words, a different spelling, or the service ID.'
              : `${results.length.toLocaleString('en-IN')} result${results.length === 1 ? '' : 's'}`}
          </div>
          {shown.length > 0 && (
            <ul role="listbox" aria-label="Search results" className="svc-list svc-list-static">
              {shown.map((s, i) => (
                <ServiceRow key={s.id} s={s} showCategory active={i === active && String(s.id) !== String(selected?.id)}
                  onPick={pick} id={`svc-hit-${s.id}`} />
              ))}
              {extra > 0 && <li className="svc-more" role="presentation">{extra.toLocaleString('en-IN')} more. Keep typing to narrow down.</li>}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}

// Service details: category, the full description, and the provider's facts.
export function ServiceDetails({ svc, stats }) {
  return (
    <div className="svc-details">
      {svc.category_name && <div className="svc-details-cat">{svc.category_name}</div>}
      {svc.description && (
        <div className="svc-desc" aria-label="Service description">
          <div className="svc-desc-title">About this service</div>
          <p className="svc-desc-text">{svc.description}</p>
        </div>
      )}
      <div className="svc-detail-grid">
        {stats.map((st) => (
          <div className="svc-detail-stat" key={st.label}>
            <span className="row-label">{st.label}</span>
            <b style={st.accent ? { color: 'var(--accent-2)' } : undefined}>{st.value}</b>
          </div>
        ))}
      </div>
    </div>
  );
}
