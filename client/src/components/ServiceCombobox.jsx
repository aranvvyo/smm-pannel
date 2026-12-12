import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { Icon } from '../ui.jsx';
import { fmtRatePer1k, serviceIdLabel } from '../lib/serviceFormat.js';

// One smart search box for services: type an ID or words, pick from suggestions.
// Keyboard: ↑ ↓ move, Enter picks, Esc closes. Touch: tap a row.
// The parent owns the query and the selection; this component only presents them.
// `options` is already filtered by the parent (filterServices), so ranking is unchanged.
const MAX_SHOWN = 40;
// Touch screens: never pull up the keyboard by itself. The keyboard opens only
// when the person taps the search box, and desktop focuses it when opened.
const isCoarse = () => typeof window !== 'undefined' && !!window.matchMedia?.('(pointer: coarse)').matches;

export default function ServiceCombobox({
  options, query, onQuery, selected, onSelect, onClear, emptyMessage, inputId = 'svc-search',
}) {
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const wrapRef = useRef(null);
  const inputRef = useRef(null);
  const listRef = useRef(null);
  const drag = useRef(null);          // active mouse drag on the list
  const dragMoved = useRef(false);    // a drag just ended: swallow the click
  const listId = useId();

  const shown = useMemo(() => options.slice(0, MAX_SHOWN), [options]);
  const extra = Math.max(0, options.length - shown.length);

  useEffect(() => { setActive(0); }, [query, options.length]);

  // Opening the picker on desktop puts the cursor in the search box; on touch it does not.
  useEffect(() => {
    if (open && !isCoarse()) inputRef.current?.focus();
  }, [open]);

  useEffect(() => {
    const onDown = (e) => { if (wrapRef.current && !wrapRef.current.contains(e.target)) setOpen(false); };
    document.addEventListener('pointerdown', onDown);
    return () => document.removeEventListener('pointerdown', onDown);
  }, []);

  const pick = (s) => {
    // A row click that ended a scroll-drag must not choose a service.
    if (dragMoved.current) { dragMoved.current = false; return; }
    onSelect(String(s.id));
    onQuery('');
    setOpen(false);
  };

  // Mouse only: press and drag anywhere on the list scrolls it (down or up).
  // Touch already pans natively, and the rows never select text, so a drag
  // can no longer turn into a text selection on either device.
  const onListPointerDown = (e) => {
    if (e.pointerType !== 'mouse' || e.button !== 0) return;
    const el = listRef.current;
    if (!el) return;
    drag.current = { y: e.clientY, top: el.scrollTop, id: e.pointerId };
  };
  const onListPointerMove = (e) => {
    const d = drag.current, el = listRef.current;
    if (!d || !el) return;
    const dy = e.clientY - d.y;
    if (!dragMoved.current && Math.abs(dy) > 4) {
      dragMoved.current = true;
      el.classList.add('is-dragging');
      el.setPointerCapture?.(d.id);
    }
    if (dragMoved.current) el.scrollTop = d.top - dy;
  };
  const endDrag = () => {
    drag.current = null;
    listRef.current?.classList.remove('is-dragging');
    // Let the click that follows this mouseup see the flag, then clear it.
    if (dragMoved.current) setTimeout(() => { dragMoved.current = false; }, 0);
  };

  const onKeyDown = (e) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault(); setOpen(true);
      setActive((i) => Math.min(i + 1, Math.max(shown.length - 1, 0)));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault(); setActive((i) => Math.max(i - 1, 0));
    } else if (e.key === 'Enter') {
      if (open && shown[active]) { e.preventDefault(); pick(shown[active]); }
    } else if (e.key === 'Escape') {
      setOpen(false);
    }
  };

  // A selected service is shown as a summary card; "Change" clears it and refocuses search.
  if (selected) {
    return (
      <div className="svc-selected" aria-live="polite">
        <div className="svc-selected-main">
          <span className="svc-id-badge">{serviceIdLabel(selected)}</span>
          <span className="svc-selected-name">{selected.name}</span>
        </div>
        <div className="svc-selected-meta">
          {selected.price_per_1k != null && <span>{fmtRatePer1k(selected.price_per_1k)} / 1000</span>}
          {selected.min != null && selected.max != null && <span>{Number(selected.min).toLocaleString()}–{Number(selected.max).toLocaleString()}</span>}
          <button type="button" className="svc-change" onClick={() => { onClear(); setOpen(true); }}>
            Change
          </button>
        </div>
      </div>
    );
  }

  const showList = open && (shown.length > 0 || query.trim().length > 0);
  return (
    <div className="svc-combo" ref={wrapRef}>
      {/* One toggle: tap to open the search below, tap again to close it. */}
      <button
        type="button"
        id={`${inputId}-toggle`}
        className={`svc-trigger${open ? ' is-open' : ''}`}
        aria-expanded={open}
        aria-controls={listId}
        onClick={() => setOpen((o) => !o)}
      >
        <Icon name="search" size={15} style={{ color: 'var(--faint)' }} />
        <span className="svc-trigger-text">{open ? 'Close search' : "Can't find it? Search here"}</span>
        <Icon name={open ? 'chevronUp' : 'chevronDown'} size={15} />
      </button>

      {open && (
      <div className="input-shell svc-combo-input">
        <Icon name="search" size={16} style={{ color: 'var(--faint)' }} />
        <input
          id={inputId}
          ref={inputRef}
          role="combobox"
          aria-expanded={showList}
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={showList && shown[active] ? `${listId}-${active}` : undefined}
          className="input-inner"
          value={query}
          onChange={(e) => { onQuery(e.target.value); setOpen(true); }}
          onKeyDown={onKeyDown}
          placeholder="Search ID or name, e.g. 6197"
          autoComplete="off"
          spellCheck={false}
        />
      </div>
      )}

      {showList && (
        <ul
          id={listId}
          ref={listRef}
          role="listbox"
          className="svc-list"
          aria-label="Matching services"
          onPointerDown={onListPointerDown}
          onPointerMove={onListPointerMove}
          onPointerUp={endDrag}
          onPointerCancel={endDrag}
          onPointerLeave={endDrag}
        >
          {shown.map((s, i) => (
            <li
              key={s.id}
              id={`${listId}-${i}`}
              role="option"
              aria-selected={i === active}
              className={`svc-row${i === active ? ' is-active' : ''}`}
              // Select on click, not on pointerdown: a touch that starts on a
              // row and then moves is a scroll, and the browser cancels the
              // click for it. pointerdown + preventDefault selected the row
              // (and blocked scrolling) as soon as the finger touched it.
              onClick={() => pick(s)}
              onPointerEnter={() => setActive(i)}
            >
              <span className="svc-id-badge">{serviceIdLabel(s)}</span>
              <span className="svc-row-main">
                <span className="svc-row-name">{s.name}{s.hot && <span className="hot-tag">🔥 Hot</span>}</span>
                <span className="svc-row-meta">
                  {s.category_name}{s.price_per_1k != null ? ` · ${fmtRatePer1k(s.price_per_1k)} / 1000` : ''}
                </span>
                {s.description && <span className="svc-row-desc">{s.description}</span>}
              </span>
            </li>
          ))}
          {shown.length === 0 && (
            <li className="svc-empty" role="presentation">{emptyMessage || 'No services match your search.'}</li>
          )}
          {extra > 0 && (
            <li className="svc-more" role="presentation">{extra.toLocaleString()} more — keep typing to narrow down</li>
          )}
        </ul>
      )}
    </div>
  );
}
