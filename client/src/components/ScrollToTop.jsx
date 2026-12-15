import { useLayoutEffect } from 'react';
import { useLocation } from 'react-router-dom';

// Every page opens at its top. Runs before the browser paints, so a page reached from
// the middle of another page (Terms, Privacy, any link) never flashes at the old scroll
// position. A #hash link still jumps to its target.
if (typeof window !== 'undefined' && 'scrollRestoration' in window.history) {
  window.history.scrollRestoration = 'manual';
}

export default function ScrollToTop() {
  const { pathname, search, hash } = useLocation();
  useLayoutEffect(() => {
    if (hash) {
      const el = document.getElementById(decodeURIComponent(hash.slice(1)));
      if (el) { el.scrollIntoView(); return; }
    }
    window.scrollTo(0, 0);
    document.documentElement.scrollTop = 0;
    document.body.scrollTop = 0;
  }, [pathname, search, hash]);
  return null;
}
