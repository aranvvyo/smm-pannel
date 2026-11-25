// Run only in an environment without .env files, using the companion loader.
// No network suppliers, persistent databases, migrations or application startup.
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import express from 'express';
import cookieParser from 'cookie-parser';
import { importHistoricalOrder, recoveredHistory, refillEligibility, refillRecoveredOrder } from '../server/lib/orderRecovery.js';
import { toPgSql } from '../server/lib/pgDialect.js';
if (process.env.RECOVERY_ISOLATED_TEST !== '1') throw new Error('Run with RECOVERY_ISOLATED_TEST=1 and the recovery DB loader in a secret-free isolated copy.');
process.env.ADMIN_EMAIL_1 = 'admin@recovery.invalid';
process.env.ADMIN_PASSWORD_1 = 'fixture-only-not-real';
process.env.DATABASE_URL = '';
const db = new DatabaseSync(':memory:');
globalThis.__recoveryTestDb = db;
db.exec(readFileSync(new URL('../server/schema.sql', import.meta.url), 'utf8'));
for (const [id,email,role] of [[1,'admin@recovery.invalid','admin'],[2,'user@recovery.invalid','client'],[3,'other@recovery.invalid','client'],[4,'fakeadmin@recovery.invalid','admin']]) {
 db.prepare('INSERT INTO users (id,email,password_hash,role,wallet_balance,total_spent_inr,created_at) VALUES (?,?,?,?,10000,500,1)').run(id,email,'fixture',role);
}
db.exec("INSERT INTO categories (id,name,slug) VALUES (1,'Instagram','ig'); INSERT INTO providers (id,name,adapter,active,created_at,updated_at) VALUES (1,'Fixture','fixture',1,1,1),(2,'Other','fixture',1,1,1); INSERT INTO services (id,category_id,provider_id,provider_service_id,name,provider_rate,admin_rate,refill,created_at) VALUES (1,1,1,'6197','IG Likes',1,2,1,1)");
const admin = { id:1,email:'admin@recovery.invalid',role:'admin' };
const record = { email:'USER@recovery.invalid',service_name:'Historical likes', original_order_id:'OLD-1',provider_id:1,service_id:1,provider_service_id:'6197',provider_order_id:'SUPPLIER-1',link:'https://example.invalid/post',quantity:1000,ordered_at:1700000000000,status:'COMPLETED',status_evidence:'Original supplier export shows completed; archive row 1.',payment_method:'UPI',evidence:'Old support ticket and UPI receipt, archive row 1.' };
let count=0;
function test(name, fn) { fn();count++;console.log('PASS',name); }
async function atest(name,fn) { await fn();count++;console.log('PASS',name); }
const reject=(input,pattern)=>assert.throws(()=>importHistoricalOrder(db,admin,{...record,...input}),pattern);
const balances=()=>JSON.stringify(db.prepare('SELECT id,wallet_balance,total_spent_inr FROM users ORDER BY id').all());
const before=balances();
test('non-admin cannot import',()=>assert.throws(()=>importHistoricalOrder(db,{role:'client'},record),/admin required/));
test('unknown users are not invented',()=>reject({email:'lost@recovery.invalid'},/register first/));
test('completed status requires evidence',()=>reject({status_evidence:''},/required/));
test('reject future dates, fractional quantities and mismatched supplier mapping',()=>{reject({ordered_at:Date.now()+100000},/past/);reject({quantity:1.5},/whole/);reject({provider_id:2},/exactly match/);});
let row;
test('import UPI order without contacting a supplier',()=>{row=importHistoricalOrder(db,admin,record);assert.equal(row.payment_method,'UPI');assert.equal(row.imported_by,1);assert.equal(row.provider_order_id,'SUPPLIER-1');});
test('duplicate fingerprints and original IDs are rejected',()=>{reject({},/Duplicate/);reject({quantity:2000},/Duplicate/);reject({quantity:2001,original_order_id:'old-1'},/Duplicate/);});
test('supplier identity is unique even across users',()=>reject({email:'other@recovery.invalid',original_order_id:'OTHER'},/Duplicate/));
test('unknown historical details stay null',()=>{const unknown=importHistoricalOrder(db,admin,{email:record.email,service_name:'Old service',evidence:'Historical record with missing details'});assert.equal(unknown.quantity,null);assert.equal(unknown.ordered_at,null);assert.equal(unknown.status,'UNKNOWN');assert.equal(refillEligibility(db,unknown),false);});
test('non-UPI imports and missing evidence are handled without inventing data',()=>{reject({evidence:''},/required/);reject({payment_method:'INVENTED'},/Invalid/);});
test('user history marks imports and masks supplier identifiers and evidence',()=>{const history=recoveredHistory(db,2);assert.equal(history.length,2);assert(history.every(o=>o.manually_imported));assert.equal(history[0].price_inr,null);assert(!('provider_order_id' in history[0]));assert(!('evidence' in history[0]));assert.equal(recoveredHistory(db,3).length,0);});
test('refill eligibility requires exact original mapping',()=>{assert(refillEligibility(db,row));assert.equal(refillEligibility(db,{...row,provider_order_id:null}),false);assert.equal(refillEligibility(db,{...row,provider_service_id:'wrong'}),false);});
await atest('explicit refill uses only the original supplier order ID and is not a new order',async()=>{let calls=0;const out=await refillRecoveredOrder(db,admin,row.id,()=>({refill:async(id)=>{assert.equal(id,'SUPPLIER-1');calls++;return {refill:'REFILL-42'};},placeOrder:()=>assert.fail('must not place')}));assert(out.ok);assert.equal(calls,1);assert.equal(db.prepare('SELECT status FROM recovered_orders WHERE id=?').get(row.id).status,'COMPLETED');await assert.rejects(()=>refillRecoveredOrder(db,admin,row.id,()=>assert.fail('repeat call')),/blocked/);});
await atest('uncertain refill outcomes block retries and preserve status',async()=>{const second=importHistoricalOrder(db,admin,{...record,original_order_id:'OLD-2',provider_order_id:'SUPPLIER-2',quantity:2000});await assert.rejects(()=>refillRecoveredOrder(db,admin,second.id,()=>({refill:async()=>{throw new Error('timeout');}})),/unconfirmed/);const saved=db.prepare('SELECT * FROM recovered_orders WHERE id=?').get(second.id);assert.equal(saved.refill_state,'UNKNOWN');assert.equal(saved.status,'COMPLETED');assert.equal(refillEligibility(db,saved),false);});
test('balances, total spending, transactions and normal orders stay unchanged',()=>{assert.equal(balances(),before);assert.equal(db.prepare('SELECT COUNT(*) n FROM transactions').get().n,0);assert.equal(db.prepare('SELECT COUNT(*) n FROM orders').get().n,0);assert.equal(db.prepare("SELECT COUNT(*) n FROM security_logs WHERE action='import_historical_order'").get().n,3);});
test('normal order identities cannot be reimported',()=>{
 db.prepare("INSERT INTO orders (order_ref,user_id,service_id,provider_id,provider_order_id,link,quantity,price_inr,base_cost_inr,status,created_at,updated_at) VALUES ('CURRENT-1',2,1,1,'CURRENT-SUPPLIER','old-link',100,100,50,'COMPLETED',1,1)").run();
 reject({original_order_id:'current-1',provider_order_id:'UNIQUE-9',quantity:9999},/existing order/);
 reject({original_order_id:'UNIQUE-9',provider_order_id:'CURRENT-SUPPLIER',quantity:9999},/already in current orders/);
 db.prepare("DELETE FROM orders WHERE order_ref='CURRENT-1'").run();
});
test('failed audit insertion rolls back the imported record',()=>{
 const beforeCount=db.prepare('SELECT COUNT(*) n FROM recovered_orders').get().n;
 db.exec("CREATE TRIGGER block_recovery_audit BEFORE INSERT ON security_logs BEGIN SELECT RAISE(ABORT, 'fixture audit failure'); END");
 assert.throws(()=>importHistoricalOrder(db,admin,{...record,original_order_id:'AUDIT-FAIL',provider_order_id:'AUDIT-FAIL',quantity:9999}),/audit failure/);
 db.exec('DROP TRIGGER block_recovery_audit');
 assert.equal(db.prepare('SELECT COUNT(*) n FROM recovered_orders').get().n,beforeCount);
});
test('PostgreSQL insert keeps RETURNING id and parameter conversion',()=>{const sql=toPgSql('INSERT INTO recovered_orders (user_id) VALUES (?) RETURNING id');assert.match(sql,/\$1/);assert.match(sql,/RETURNING id/);});
// HTTP tests use the REAL session/allowlist guard with only the DB injected.
const { recoveryRouter } = await import('../server/routes/admin.orderRecovery.js');
const { requireAdmin } = await import('../server/middleware/auth.js');
const { userOrders } = await import('../server/lib/orderRouter.js');
const clientOrders = (await import('../server/routes/client.orders.js')).default;
for (const [token,id] of [['admin',1],['client',2],['other',3],['fake',4]]) db.prepare('INSERT INTO sessions (token_hash,user_id,expires_at,created_at) VALUES (?,?,?,1)').run(createHash('sha256').update(token).digest('hex'),id,Date.now()+100000);
const app=express();app.use(express.json());app.use(cookieParser());app.use('/recovery',recoveryRouter({database:()=>db,authorize:requireAdmin,adapter:()=>assert.fail('HTTP must not contact supplier'),orders:userOrders}));app.use('/orders',clientOrders);
app.use((e,req,res,next)=>res.status(500).json({error:e.message}));
const server=app.listen(0,'127.0.0.1');await new Promise(r=>server.once('listening',r));
const call=async(path,token,options={})=>fetch(`http://127.0.0.1:${server.address().port}${path}`,{...options,headers:{...(token?{cookie:`instasmm_session=${token}`} : {}),'content-type':'application/json'}});
try {
 await atest('unauthenticated and clients cannot search/import/refill',async()=>{for(const token of [null,'client','fake'])for(const [path,options]of [['/recovery?email='+record.email,{}],['/recovery',{method:'POST',body:JSON.stringify(record)}],['/recovery/1/refill',{method:'POST',body:'{"confirm":true}'}]]){const r=await call(path,token,options);assert.equal(r.status,token?403:401);}});
 await atest('authorized admins search email and view current and recovered orders',async()=>{const r=await call('/recovery?email='+record.email,'admin');assert.equal(r.status,200);const d=await r.json();assert.equal(d.user.id,2);assert.equal(d.recovered.length,3);assert.equal(d.orders.length,3);});
 await atest('HTTP import validation and duplicates return safe errors',async()=>{const r=await call('/recovery','admin',{method:'POST',body:JSON.stringify(record)});assert.equal(r.status,409);});
 await atest('client history and detail show only their own imports',async()=>{const r=await call('/orders','client');assert.equal(r.status,200);assert.equal((await r.json()).orders.length,3);const own=await call(`/orders/recovered-${row.id}`,'client');assert.equal(own.status,200);const other=await call(`/orders/recovered-${row.id}`,'other');assert.equal(other.status,404);});
} finally {await new Promise(r=>server.close(r));db.close();}
console.log(`${count} recovery checks passed.`);
