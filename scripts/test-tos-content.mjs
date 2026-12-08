// Terms of Service content: the owner's text is complete and rendered by the Terms page.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TOS_TITLE, TOS_SECTIONS } from '../client/src/content/termsOfService.js';
import { PREVIOUS_TERMS_SECTIONS } from '../client/src/content/previousTerms.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(join(ROOT, p), 'utf8');
let pass = 0; let fail = 0;
const check = (name, ok) => { if (ok) { pass++; console.log(`  PASS  ${name}`); } else { fail++; console.log(`  FAIL  ${name}`); } };

const items = TOS_SECTIONS.flatMap((s) => s.items.map((i) => i.text));
const headings = TOS_SECTIONS.map((s) => s.heading);
const terms = read('client/src/pages/client/Terms.jsx');
const layout = read('client/src/components/Layout.jsx');
const signup = read('client/src/pages/auth/Signup.jsx');
const server = read('server/index.js');

console.log('terms of service content');
check('title is the owner document title', TOS_TITLE === 'INSTASMM.STORE — TERMS & CONDITIONS');
check('13 sections in the owner document', TOS_SECTIONS.length === 13);
check('section order matches the source', JSON.stringify(headings.slice(0, 4)) === JSON.stringify(['IMPORTANT ANNOUNCEMENT', 'GENERAL RULES', 'REFILL', 'REFUND']));
check('Hindi notice section is present', headings[headings.length - 1] === 'हिंदी सूचना');
check('64 content lines kept (none dropped)', items.length === 64);
check('no empty items', items.every((t) => t.length > 0));
check('no bullet glyph left in text', items.every((t) => !/^[➠•]/.test(t)));
check('verbatim: refill identifier rule', items.includes('Refill applies to an Order ID, not a link. If the link no longer works, we cannot refill the order.'));
check('verbatim: curly-quoted formula kept', items.some((t) => t.includes('“Start Count + Order Quantity = End Count”')));
check('verbatim: 10% rule notice kept', TOS_SECTIONS[0].items.some((i) => i.text === 'As you may know, we previously followed a 10% order quantity rule. We are happy to announce that this rule no longer applies to Instagram services. Large-base profiles are accepted, and you no longer need to follow the 10% order quantity rule.'));
check('verbatim: Instagram notification warning kept', items.some((t) => t.startsWith('Do not click Instagram notifications that claim spam accounts are being removed.')));
check('verbatim: Hindi notice first line kept', items.some((t) => t.startsWith('इंस्टाग्राम पर संभावित स्पैम नोटिफिकेशन पर क्लिक न करें।')));
check('Terms page renders the owner text', terms.includes('TOS_SECTIONS') && terms.includes('TOS_TITLE'));
check('Terms page keeps the supplementary (previous) text', terms.includes('PREVIOUS_TERMS_SECTIONS') && terms.includes('<details'));
check('previously published terms kept in full (14 sections)', PREVIOUS_TERMS_SECTIONS.length === 14);
check('previous terms keep the crypto payment section', PREVIOUS_TERMS_SECTIONS.some((s) => s.title.startsWith('10. Cryptocurrency')));
check('footer links to /terms', layout.includes('to="/terms"'));
check('signup requires acceptance and links to /terms', signup.includes('<Link to="/terms">') && signup.includes('Terms & Conditions to continue'));
check('server returns the SPA for direct /terms URL (catch-all → index.html with per-route SEO tags)', /app\.get\('\*'[\s\S]{0,400}?readIndexHtml\(dist \+ '\/index\.html'\)[\s\S]{0,400}?applySeo\(html, req\.path\)/.test(server));

console.log(`\nterms of service content: ${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
