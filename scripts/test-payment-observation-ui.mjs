// Optional browser test: OBSERVATION_PLAYWRIGHT_MODULE points at playwright's index.mjs.
// Uses only an ephemeral static server and mocked API responses; no production calls.
import assert from 'node:assert/strict';
import http from 'node:http';
import {readFileSync,existsSync,mkdirSync} from 'node:fs';
import {resolve,extname} from 'node:path';
import {fileURLToPath} from 'node:url';
// This test borrows the QR renderer from the separate YouPI project folder
// (youpi/ at the workspace root). That folder is not part of the InstaSMM
// release, so when it is missing the test reports BLOCKED instead of failing.
let pairingQrSvg;
try {
  ({pairingQrSvg}=await import('../../youpi/apps/payment-api/src/observation/qr.js'));
} catch {
  console.log('BLOCKED: the YouPI QR module (youpi/apps/payment-api) is not in this release. This UI test did not run.');
  process.exit(3);
}
const {chromium}=await import(process.env.OBSERVATION_PLAYWRIGHT_MODULE||'playwright');
const root=fileURLToPath(new URL('../client/dist/',import.meta.url));
const output=process.env.OBSERVATION_UI_OUTPUT||'/tmp/instasmm-observation-ui';mkdirSync(output,{recursive:true});
const server=http.createServer((req,res)=>{let p=resolve(root,'.'+new URL(req.url,'http://localhost').pathname);if(!p.startsWith(root)||!existsSync(p)||!extname(p))p=resolve(root,'index.html');try{res.setHeader('Content-Type',({'.html':'text/html','.js':'text/javascript','.css':'text/css','.svg':'image/svg+xml'})[extname(p)]||'application/octet-stream');res.end(readFileSync(p));}catch{res.writeHead(404);res.end();}});server.listen(0,'127.0.0.1');await new Promise(r=>server.once('listening',r));
const browser=await chromium.launch({headless:true,args:['--no-sandbox']});const errors=[];
try{
 for(const width of [1440,390]){
  const page=await browser.newPage({viewport:{width,height:900}});page.on('pageerror',e=>errors.push(e.message));
  const data={config:{gmail:false,android:false,publicUrl:'https://store.invalid',profiles:[],version:0},accounts:[{id:'receiving-fixture',name:'Fixture Bank',is_active:1,is_merchant_enabled:1,upi_id:'fixture@upi'}],devices:[],review:[],events:[],gmail:{status:'DISABLED'}};
  await page.route('**/api/**',async route=>{
   const url=new URL(route.request().url());let body={};
   if(url.pathname==='/api/auth/me')body={user:{id:1,role:'admin',email:'admin@test.invalid'}};
   else if(url.pathname.endsWith('/pairing')){const payload={type:'YOUPI_SMS_GATEWAY_PAIR',version:'v2',serverUrl:'https://store.invalid',sessionId:'fixture-session',enrollmentToken:'a'.repeat(64),expiresAt:Date.now()+300000};body={payload,qrSvg:pairingQrSvg(payload)};}
   else if(url.pathname.endsWith('/parse-test'))body={testOnly:true,creditsWallet:false,result:{ok:false,reason:'UNSUPPORTED_OR_AMBIGUOUS_SENDER'}};
   else if(url.pathname.endsWith('/config')){Object.assign(data.config,route.request().postDataJSON(),{version:1});body={config:data.config};}
   else if(url.pathname==='/api/admin/payment-observation')body=data;
   await route.fulfill({json:body});
  });
  await page.goto(`http://127.0.0.1:${server.address().port}/admin/payment-observation`);await page.getByRole('heading',{name:'Payment Observation',exact:true}).waitFor();await page.getByLabel('FamPay Gmail (temporary)',{exact:true}).check();
  await page.getByRole('button',{name:'Save sources and formats'}).click();await page.getByRole('button',{name:'Generate / refresh pairing QR'}).waitFor();
  await page.locator('section').filter({has:page.getByRole('heading',{name:'MobiKwik Merchant — Android SMS',exact:true})}).locator('select').selectOption('receiving-fixture');await page.getByRole('button',{name:'Generate / refresh pairing QR'}).click();await page.getByAltText('Scan to request Android pairing; admin approval is required').waitFor();
  if(process.env.OBSERVATION_JSQR_MODULE){
   const {default:jsQR}=await import(process.env.OBSERVATION_JSQR_MODULE);
   const pixels=await page.getByAltText('Scan to request Android pairing; admin approval is required').evaluate(async img=>{await img.decode();const canvas=document.createElement('canvas');canvas.width=900;canvas.height=900;const ctx=canvas.getContext('2d');ctx.drawImage(img,0,0,900,900);return Array.from(ctx.getImageData(0,0,900,900).data);});
   const result=jsQR(new Uint8ClampedArray(pixels),900,900);assert(result,'Pairing QR must decode');assert.equal(JSON.parse(result.data).version,'v2');console.log(`PASS ${width}px: actual pairing SVG decodes to v2 payload`);
  }
  await page.getByRole('button',{name:'Test credit SMS / email (preview only)'}).click();await page.getByText('UNSUPPORTED_OR_AMBIGUOUS_SENDER',{exact:false}).waitFor();
  const overflow=await page.evaluate(()=>document.documentElement.scrollWidth>window.innerWidth);assert.equal(overflow,false,`Unexpected horizontal overflow at ${width}px`);
  await page.screenshot({path:resolve(output,`payment-observation-${width}.png`),fullPage:true});await page.close();console.log(`PASS ${width}px: admin page, source save, QR/manual pairing, safe parse test, no horizontal overflow`);
 }
 assert.deepEqual(errors,[]);console.log('Browser checks passed with mocked API responses; no real OAuth or physical-device scan claimed.');
}finally{await browser.close();await new Promise(r=>server.close(r));}
