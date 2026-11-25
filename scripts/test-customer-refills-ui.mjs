// Browser layout/actions against a mocked HTTP API. No real supplier is contacted.
import assert from 'node:assert/strict';
import http from 'node:http';
import {readFileSync,existsSync,mkdirSync} from 'node:fs';
import {resolve,extname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {chromium} from 'playwright';
const root=fileURLToPath(new URL('../client/dist/',import.meta.url));
const output=process.env.OBSERVATION_UI_OUTPUT||'/tmp/instasmm-observation-ui';mkdirSync(output,{recursive:true});
const server=http.createServer((req,res)=>{let p=resolve(root,'.'+new URL(req.url,'http://localhost').pathname);if(!p.startsWith(root)||!existsSync(p)||!extname(p))p=resolve(root,'index.html');try{res.setHeader('Content-Type',({'.html':'text/html','.js':'text/javascript','.css':'text/css'})[extname(p)]||'application/octet-stream');res.end(readFileSync(p));}catch{res.writeHead(404);res.end();}});
await new Promise(r=>server.listen(0,'127.0.0.1',r));const browser=await chromium.launch({headless:true,args:['--no-sandbox']});
try{
 for(const width of [390,1440]){
  const page=await browser.newPage({viewport:{width,height:900}}),errors=[];page.on('pageerror',e=>errors.push(e.message));let submissions=0;
  const base={service_id:1,service_name:'Fixture followers',category_name:'Instagram',quantity:100,remains:0,price_inr:200,status:'COMPLETED',created_at:Date.now()};
  const orders=[{...base,id:1,order_ref:'ELIGIBLE',refill:{supported:true,eligible:true,reason:null,history:[]}},{...base,id:2,order_ref:'UNSUPPORTED',refill:{supported:false,eligible:false,history:[]}},{...base,id:3,order_ref:'PENDING',status:'PENDING',refill:{supported:true,eligible:false,reason:'Only completed or partial orders can request refill.',history:[]}}];
  await page.route('**/api/**',async route=>{
   const path=new URL(route.request().url()).pathname;let body={};
   if(path==='/api/auth/me')body={user:{id:2,role:'client',name:'Fixture user'}};
   else if(path==='/api/orders/1/refill'){
    submissions++;orders[0].refill={supported:true,eligible:false,reason:'A refill is already requested.',history:[{id:1,status:'REQUESTED',requested_at:Date.now()}]};
    body={ok:true,status:'REQUESTED',message:'Supplier accepted your refill request. Delivery is not yet confirmed.'};
   }else if(path==='/api/orders')body={orders};
   await route.fulfill({json:body});
  });
  await page.goto(`http://127.0.0.1:${server.address().port}/orders`);
  const eligible=page.locator('tr').filter({hasText:'ELIGIBLE'}),unsupported=page.locator('tr').filter({hasText:'UNSUPPORTED'}),pending=page.locator('tr').filter({hasText:'Only completed or partial'});
  await eligible.getByRole('button',{name:'Request refill'}).waitFor();
  assert.equal(await unsupported.getByRole('button',{name:'Request refill'}).count(),0);
  assert(await pending.getByRole('button',{name:'Request refill'}).isDisabled());
  await eligible.getByRole('button',{name:'Request refill'}).click();
  await eligible.getByText('Refill history (1)',{exact:true}).waitFor();
  assert(await eligible.getByRole('button',{name:'Request refill'}).isDisabled());assert.equal(submissions,1);
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>window.innerWidth),false);
  assert.deepEqual(errors,[]);await page.screenshot({path:resolve(output,`refill-${width}.png`),fullPage:true});await page.close();
  console.log(`PASS ${width}px: eligibility, unsupported service, disabled pending, real backend action URL, request feedback/history and no overflow. Mock API only.`);
 }
}finally{await browser.close();await new Promise(r=>server.close(r));}
