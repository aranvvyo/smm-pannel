// Runtime state for the ScrapeCreators provider key.
//
// The admin panel can replace the key without a restart: the saved value lives in
// the settings table (encrypted) and this module holds the resolved copy that the
// adapters read. It has no database import, so parsing tests can load the adapter
// without opening the app database.
//
// Precedence: a key saved in the admin panel wins over SCRAPECREATORS_API_KEY.
// Nothing here ever holds or returns a value in an API response: only helpers in
// studioProviderAdmin.js build the masked status.

const state = {
  key: '',
  enabled: true,
  source: 'none', // 'admin' | 'env' | 'none'
  lastRequestAt: null,
  lastRequestCode: null,
  lastRequestStatus: null,
};

export function configureProvider(next = {}) {
  if (typeof next.key === 'string') state.key = next.key;
  if (typeof next.enabled === 'boolean') state.enabled = next.enabled;
  if (typeof next.source === 'string') state.source = next.source;
  return { ...state };
}

export function providerState() {
  return { ...state };
}

// The key the adapters should send, or '' when there is none.
export function activeKey() {
  return String(state.key || process.env.SCRAPECREATORS_API_KEY || '').trim();
}

export function providerEnabled() {
  return state.enabled !== false;
}

export function providerSource() {
  if (state.source === 'admin' && state.key) return 'admin';
  if (state.key) return state.source === 'env' ? 'env' : 'admin';
  return String(process.env.SCRAPECREATORS_API_KEY || '').trim() ? 'env' : 'none';
}

// Every provider call reports here. Codes are the ones studioHttp.js throws.
// Never records the URL, the key or the response body.
export function recordProviderRequest(code = null, status = null) {
  state.lastRequestAt = Date.now();
  state.lastRequestCode = code || null;
  state.lastRequestStatus = status;
}
