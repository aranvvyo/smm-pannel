// Application-level manual/webhook race. Only a caller-supplied disposable *_test DB.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {createHmac,randomInt} from 'node:crypto';
const url=process.env.DATABASE_URL||'';
if(process.env.PG_TEST_CONFIRM_FRESH!=='1'||!new URL(url).pathname.endsWith('_test'))throw new Error('Supply a disposable *_test database and PG_TEST_CONFIRM_FRESH=1.');
const {getDb}=await import('../server/db.js');const {verifyInrDeposit,createInrDeposit}=await import('../server/lib/inrDeposits.js');const {initializeYoupi,processYoupiWebhook}=await import('../server/lib/youpi.js');
const db=getDb();assert(db.isPg);initializeYoupi(db);
if(process.argv.includes('--child')){
 const at=process.argv.indexOf('--child'),[mode,id,adminId,reference,startAt]=process.argv.slice(at+1);
 await new Promise(r=>setTimeout(r,Math.max(0,Number(startAt)-Date.now())));
 let credited=false;
 if(mode==='manual')credited=verifyInrDeposit({adminId:Number(adminId),depositId:Number(id),paymentRef:reference,note:'isolated concurrency regression'}).ok;
 else{
  const d=db.prepare('SELECT * FROM inr_deposits WHERE id=?').get(Number(id));
  const raw=Buffer.from(JSON.stringify({event:'SUCCESS',method:'UPI',currency:'INR',orderId:d.order_id,paymentId:'fixture-'+id,utr:reference,amount:'100.00',amountPaise:10000}));
  credited=processYoupiWebhook(db,raw,'sha256='+createHmac('sha256','fixture-only-secret').update(raw).digest('hex'),{enabled:true,autoCredit:true,secret:'fixture-only-secret'}).credited===true;
 }
 console.log('RACE_RESULT '+JSON.stringify({credited}));process.exit(0);
}
const tag=Date.now(),admin=db.prepare("INSERT INTO users(email,password_hash,role,name,created_at) VALUES (?,'x','admin','Fixture admin',?) RETURNING id").get(`admin-${tag}@test.invalid`,tag),users=[],deposits=[];
for(let i=0;i<4;i++){
 const user=db.prepare("INSERT INTO users(email,password_hash,role,name,created_at) VALUES (?,'x','client','Fixture client',?) RETURNING id").get(`client-${tag}-${i}@test.invalid`,tag);users.push(user.id);
 const d=createInrDeposit({userId:user.id,rupees:100}).deposit;deposits.push(d.id);db.prepare('INSERT INTO youpi_payments(deposit_id,order_id,payment_id,checkout_url) VALUES (?,?,?,?)').run(d.id,d.order_id,'fixture-'+d.id,'https://fixture.invalid');
}
const reference='8'+String(randomInt(0,100000000000)).padStart(11,'0'),start=Date.now()+1000;
const results=await Promise.all(deposits.map((id,i)=>new Promise((resolve,reject)=>{
 const child=spawn(process.execPath,[fileURLToPath(import.meta.url),'--child',i%2?'webhook':'manual',String(id),String(admin.id),reference,String(start)],{env:process.env});let out='';child.stdout.on('data',d=>out+=d);child.stderr.on('data',()=>{});const timer=setTimeout(()=>child.kill(),15000);
 child.on('close',code=>{clearTimeout(timer);const line=out.split('\n').find(s=>s.startsWith('RACE_RESULT '));if(code||!line)reject(new Error('Isolated child failed.'));else resolve(JSON.parse(line.slice(12)));});
})));
assert.equal(results.filter(r=>r.credited).length,1);
assert.equal(users.reduce((n,id)=>n+Number(db.prepare('SELECT wallet_balance FROM users WHERE id=?').get(id).wallet_balance),0),10000);
assert.equal(Number(db.prepare('SELECT count(*) AS n FROM inr_reference_claims WHERE reference=?').get(reference).n),1);
console.log('PASS PostgreSQL: four concurrent manual/webhook processes, one reference claim, one ₹100 wallet credit.');process.exit(0);
