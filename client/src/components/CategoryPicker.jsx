import { useEffect, useMemo, useRef, useState } from 'react';
import { Icon } from '../ui.jsx';

// Touch screens get no filter box: tapping a category must never open the keyboard.
// The list is short enough to scan; desktop keeps the filter.
const isCoarse = () => typeof window !== 'undefined' && !!window.matchMedia?.('(pointer: coarse)').matches;

// Category picker for the order form: a boxed trigger that opens a filterable
// list of category rows. Keyboard: Esc closes, Enter/Space picks a focused row.
// The parent owns the selection and supplies the icon and count text.
export default function CategoryPicker({ id = 'cat-select', items, value, onChange, totalLabel, iconFor, countFor }) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const wrapRef = useRef(null);
  const triggerRef = useRef(null);

  const current = useMemo(
    () => items.find((c) => String(c.id) === String(value)) || null,
    [items, value],
  );

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    return q ? items.filter((c) => c.name.toLowerCase().includes(q)) : items;
  }, [items, query]);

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

  const pick = (next) => {
    onChange(next);
    setOpen(false);
    setQuery('');
    triggerRef.current?.focus();
  };

  const triggerIcon = current ? iconFor(current) : 'layers';

  return (
    <div className="cat-picker" ref={wrapRef}>
      <button
        type="button"
        id={id}
        ref={triggerRef}
        className={`cat-trigger${open ? ' is-open' : ''}`}
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
      >
        <span className="cat-trigger-icon" aria-hidden="true"><Icon name={triggerIcon} size={16} /></span>
        <span className="cat-trigger-text">
          <span className="cat-trigger-name">{current ? current.name : 'All categories'}</span>
          <span className="cat-trigger-count">{current ? countFor(current) : totalLabel}</span>
        </span>
        <span className="cat-trigger-caret" aria-hidden="true"><Icon name="chevronDown" size={16} /></span>
      </button>

      {open && (
        <div className="cat-panel" role="listbox" aria-label="Categories">
          {!isCoarse() && (
            <div className="cat-search">
              <Icon name="search" size={15} style={{ color: 'var(--faint)' }} />
              <input
                type="search"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Filter categories"
                aria-label="Filter categories"
                autoComplete="off"
                spellCheck={false}
              />
            </div>
          )}
          <div className="cat-list">
            {!query.trim() && (
              <button
                type="button"
                role="option"
                aria-selected={!value}
                className={`cat-row${!value ? ' is-active' : ''}`}
                onClick={() => pick('')}
              >
                <span className="cat-row-icon" aria-hidden="true"><Icon name="layers" size={15} /></span>
                <span className="cat-row-name">All categories</span>
                <span className="cat-row-count">{totalLabel}</span>
              </button>
            )}
            {shown.map((c) => {
              const active = String(c.id) === String(value);
              return (
                <button
                  key={c.id}
                  type="button"
                  role="option"
                  aria-selected={active}
                  className={`cat-row${active ? ' is-active' : ''}`}
                  onClick={() => pick(String(c.id))}
                >
                  <span className="cat-row-icon" aria-hidden="true"><Icon name={iconFor(c)} size={15} /></span>
                  <span className="cat-row-name">{c.name}{c.hot && <span className="hot-tag">🔥 Hot</span>}</span>
                  <span className="cat-row-count">{countFor(c)}</span>
                </button>
              );
            })}
            {shown.length === 0 && <div className="cat-empty">No category matches “{query.trim()}”.</div>}
          </div>
        </div>
      )}
    </div>
  );
}
