import { useEffect, useRef, useState } from 'react';
import { Icon } from '../ui.jsx';
import { fmtRatePer1k, serviceIdLabel } from '../lib/serviceFormat.js';

// Service dropdown for the order form. Same look and behaviour as the category
// dropdown: a boxed trigger that opens a list of service rows. There is no text
// box anywhere, so tapping it never opens the keyboard on a phone.
// Esc or a tap outside closes it; tapping a row picks it and closes the list.
// The parent owns the selection and passes the services of the chosen category.
export default function ServicePicker({ id = 'svc-select', options, selected, onSelect, emptyMessage }) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef(null);
  const triggerRef = useRef(null);

  useEffect(() => {
    if (!open) return undefined;
    const onDown = (e) => { if (wrapRef.current && !wrapRef.current.contains(e.target)) setOpen(false); };
    const onKey = (e) => { if (e.key === 'Escape') { setOpen(false); triggerRef.current?.focus(); } };
    document.addEventListener('pointerdown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const pick = (s) => {
    onSelect(String(s.id));
    setOpen(false);
    triggerRef.current?.focus();
  };

  const sub = selected
    ? [
      selected.price_per_1k != null ? `${fmtRatePer1k(selected.price_per_1k)} / 1000` : null,
      selected.min != null && selected.max != null ? `Qty ${Number(selected.min).toLocaleString()}–${Number(selected.max).toLocaleString()}` : null,
    ].filter(Boolean).join(' · ')
    : (options.length ? `${options.length.toLocaleString()} ${options.length === 1 ? 'service' : 'services'}` : '');

  return (
    <div className="cat-picker svc-picker" ref={wrapRef}>
      <button
        type="button"
        id={id}
        ref={triggerRef}
        className={`cat-trigger svc-pick-trigger${open ? ' is-open' : ''}`}
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
      >
        {selected && <span className="svc-id-badge">{serviceIdLabel(selected)}</span>}
        <span className="cat-trigger-text">
          <span className="cat-trigger-name">{selected ? selected.name : 'Select service'}</span>
          {sub && <span className="cat-trigger-count">{sub}</span>}
        </span>
        <span className="cat-trigger-caret" aria-hidden="true"><Icon name="chevronDown" size={16} /></span>
      </button>

      {open && (
        <div className="cat-panel" role="listbox" aria-label="Services">
          <div className="svc-pick-list">
            {options.map((s) => {
              const active = selected && selected.id === s.id;
              return (
                <button
                  key={s.id}
                  type="button"
                  role="option"
                  aria-selected={!!active}
                  className={`svc-pick-row${active ? ' is-active' : ''}`}
                  onClick={() => pick(s)}
                >
                  <span className="svc-id-badge">{serviceIdLabel(s)}</span>
                  <span className="svc-row-main">
                    <span className="svc-row-name">{s.name}{s.hot && <span className="hot-tag">🔥 Hot</span>}</span>
                    <span className="svc-row-meta">
                      {s.category_name}{s.price_per_1k != null ? ` · ${fmtRatePer1k(s.price_per_1k)} / 1000` : ''}
                    </span>
                    {s.description && <span className="svc-row-desc">{s.description}</span>}
                  </span>
                </button>
              );
            })}
            {options.length === 0 && <div className="cat-empty">{emptyMessage || 'No services available.'}</div>}
          </div>
        </div>
      )}
    </div>
  );
}
