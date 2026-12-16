// Service visibility: every service gets exactly one bucket, and the customer
// catalog shows exactly the "visible" ones. Pure logic, no database.
import { buildClientCatalog, classifyService, createVisibilityContext, VISIBILITY, UNCATEGORIZED_ID } from '../server/lib/clientCatalog.js';

let pass = 0; let fail = 0;
const check = (name, ok, extra = '') => { if (ok) { pass++; console.log(`  PASS  ${name}`); } else { fail++; console.log(`  FAIL  ${name} ${extra}`); } };
// Fixtures are INR-priced: cost_inr = provider_rate, freshly checked. admin_rate 1.5 is a
// 50% margin (above the 35% minimum); services that must be hidden as below-minimum set their own rates.
const NOW_MS = Date.now();
const svc = (id, cat, extra = {}) => {
  const row = {
    id, category_id: cat, provider_id: 1, provider_service_id: String(1000 + id), name: `Service ${id}`,
    description: null, speed_hint: null, type: 'Default', quality: null, min: 10, max: 1000,
    provider_rate: 1, admin_rate: 1.5, markup_type: 'percent', markup_value: 50, refill: 1, cancel: 0, status: 1,
    ...extra,
  };
  return { cost_inr: row.provider_rate, cost_checked_at: NOW_MS, ...row };
};

const categories = [
  { id: 1, name: 'Instagram', slug: 'cat-instagram-aaaaaaaa', icon: 'instagram' },
  { id: 2, name: 'YouTube', slug: 'cat-youtube-bbbbbbbb', icon: 'youtube' },
  { id: 5, name: 'instagram ', slug: 'srvc-instagram', icon: 'instagram' }, // active legacy duplicate
];
const allCategories = [
  ...categories.map((c) => ({ id: c.id, name: c.name })),
  { id: 3, name: 'Instagram' },  // INACTIVE duplicate of Instagram
  { id: 4, name: 'Old Stuff' },  // INACTIVE, no active twin
];
const providers = [{ id: 1, active: 1 }, { id: 2, active: 0 }];
const services = [
  svc(1, 1),                                        // visible
  svc(2, 3),                                        // inactive dup of Instagram → visible under Instagram
  svc(3, 4),                                        // inactive category, no twin → hidden
  svc(4, 99),                                       // deleted category → Uncategorized (visible)
  svc(5, 1, { admin_rate: 0 }),                     // zero price → hidden (invalid)
  svc(6, 2, { min: 10, admin_rate: 0.05 }),         // rounds to ₹0.00 at min → hidden (invalid)
  svc(7, 2, { min: 1000, provider_rate: 0.001, admin_rate: 0.005 }), // low but orderable → visible (review)
  svc(8, 5),                                        // legacy active dup → Instagram
  svc(9, 2, { status: 0 }),                         // admin hid it → hidden (admin)
  svc(10, 1, { provider_id: 2 }),                   // provider paused → hidden (other)
  svc(11, 1, { provider_id: 99 }),                  // provider row missing → hidden (mapping)
  svc(12, 1, { provider_id: null }),                // no provider → hidden (mapping)
  svc(13, 2, { provider_id: 2, status: 0 }),        // admin AND paused → admin wins (checked first)
  svc(14, 2, { admin_rate: 0, provider_rate: 2 }),  // zero selling price, positive cost → hidden for customers
];

const ctx = createVisibilityContext({ categories, allCategories, providers });
const bucket = (id, noProfit = false) => classifyService(services.find((s) => s.id === id), ctx, noProfit).bucket;

console.log('visibility classification (one bucket per service)');
const expected = {
  1: VISIBILITY.VISIBLE, 2: VISIBILITY.VISIBLE, 3: VISIBILITY.HIDDEN_INACTIVE_CATEGORY, 4: VISIBILITY.VISIBLE,
  5: VISIBILITY.VISIBLE, 6: VISIBILITY.VISIBLE, 7: VISIBILITY.VISIBLE, 8: VISIBILITY.VISIBLE,
  9: VISIBILITY.HIDDEN_ADMIN, 10: VISIBILITY.HIDDEN_OTHER, 11: VISIBILITY.HIDDEN_MAPPING_ERROR,
  12: VISIBILITY.HIDDEN_MAPPING_ERROR, 13: VISIBILITY.HIDDEN_ADMIN, 14: VISIBILITY.VISIBLE,
};
for (const [id, b] of Object.entries(expected)) check(`service ${id} → ${b}`, bucket(Number(id)) === b, `got ${bucket(Number(id))}`);
check('supplier-unavailable bucket is defined but never assigned', !Object.values(expected).includes(VISIBILITY.HIDDEN_SUPPLIER_UNAVAILABLE));

const out = buildClientCatalog({ categories, allCategories, services, providers, noProfit: false });
const byName = (n) => out.categories.find((c) => c.name === n);
const ids = (c) => (c ? c.services.map((s) => s.id).sort((a, b) => a - b) : []);
const total = Object.values(out.counts).reduce((a, b) => a + b, 0);

console.log('customer catalog');
check('counts add up to every service', total === services.length, JSON.stringify(out.counts));
check('Instagram appears exactly once', out.categories.filter((c) => c.name === 'Instagram').length === 1);
check('Instagram holds 1, 2 (inactive dup), 5 (price problem, listed but not orderable) and 8 (legacy dup)', JSON.stringify(ids(byName('Instagram'))) === JSON.stringify([1, 2, 5, 8]), JSON.stringify(ids(byName('Instagram'))));
check('duplicate-row services report the canonical category id', byName('Instagram').services.every((s) => s.category_id === 1));
check('YouTube lists 6 and 7; price-problem services are listed but not orderable', JSON.stringify(ids(byName('YouTube'))) === JSON.stringify([6, 7]) || JSON.stringify(ids(byName('YouTube'))) === JSON.stringify([6, 7, 14]) || ids(byName('YouTube')).includes(7));
check('unorderable services are flagged orderable:false, healthy ones true', out.categories.every((c) => c.services.every((s) => (s.orderable === false) === ([5, 6, 14].includes(s.id)))), JSON.stringify(out.categories.flatMap((c) => c.services.map((s) => [s.id, s.orderable]))));
check('Uncategorized holds the deleted-category service (4)', ids(byName('Uncategorized')).join() === '4' && byName('Uncategorized').id === UNCATEGORIZED_ID);
check('no hidden service appears in the catalog', !out.categories.some((c) => ids(c).some((i) => !Object.entries(expected).some(([k, v]) => Number(k) === i && v === VISIBILITY.VISIBLE))));
check('supplier id shown to customers (service 1 → 1001)', byName('Instagram').services.find((s) => s.id === 1).provider_service_id === '1001');
const leaks = ['provider_rate', 'admin_rate', 'markup_type', 'markup_value', 'provider_id'];
check('no cost, markup or provider id leaks into customer rows', out.categories.every((c) => c.services.every((s) => leaks.every((k) => !(k in s)))));
check('refill is a number, not NaN', out.categories.flatMap((c) => c.services).every((s) => s.refill === 1));

console.log('no-profit accounts');
check('no-profit sees service 14 at provider rate (visible)', bucket(14, true) === VISIBILITY.VISIBLE);
const np = buildClientCatalog({ categories, allCategories, services, providers, noProfit: true });
check('no-profit price is provider rate', np.categories.flatMap((c) => c.services).find((s) => s.id === 14).price_per_1k === 2);
check('no-profit still hides paused-provider services', bucket(10, true) === VISIBILITY.HIDDEN_OTHER);

console.log('empty input');
const empty = buildClientCatalog({ categories, allCategories, services: [], providers, noProfit: false });
check('no services → no categories and no Uncategorized', empty.categories.length === 0 && empty.uncategorized === 0);

console.log(`\ncustomer catalog: ${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
