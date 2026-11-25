import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
const dir=mkdtempSync(join(tmpdir(),'observation-panel-'));
Object.assign(process.env,{DATABASE_URL:'',DOTENV_CONFIG_PATH:'/dev/null',NODE_ENV:'test',SMM_TEST:'1',DB_FILE:join(dir,'test.db'),ADMIN_EMAIL_1:'observation-admin@test.invalid',ADMIN_PASSWORD_1:'test-password-only',YOUPI_ADMIN_API_TOKEN:'private-test-service-token'});
const {default:express}=await import('express'),{default:cookieParser}=await import('cookie-parser');
const {getDb}=await import('../server/db.js');const {observationRouter}=await import('../server/routes/admin.observation.js');
const db=getDb(),admin=db.prepare('SELECT id FROM users WHERE email=?').get(process.env.ADMIN_EMAIL_1),client=db.prepare("SELECT id FROM users WHERE role='client' LIMIT 1").get();
for(const [token,id]of [['admin-session',admin.id],['client-session',client.id]])db.prepare('INSERT INTO sessions(token_hash,user_id,expires_at,created_at) VALUES (?,?,?,?)').run(createHash('sha256').update(token).digest('hex'),id,Date.now()+60000,Date.now());
let calls=0,audits=[];
const app=express();app.use(cookieParser());app.use(express.json());app.use('/api/admin/payment-observation',observationRouter({audit:(...x)=>audits.push(x),transport:async(url,options)=>{calls++;assert.equal(url.origin,'http://127.0.0.1:6100');assert.equal(options.headers.Authorization,'Bearer private-test-service-token');return {ok:true,json:async()=>({ok:true,config:{gmail:false}})};}}));
const server=app.listen(0,'127.0.0.1');await new Promise(r=>server.once('listening',r));const base=`http://127.0.0.1:${server.address().port}`;
async function request(method='GET',token='',body,origin){return fetch(base+'/api/admin/payment-observation'+(method==='GET'?'':'/gmail/credentials'),{method,headers:{Cookie:token?`instasmm_session=${token}`:'','Content-Type':'application/json',...(origin?{Origin:origin}:{})},body:body?JSON.stringify(body):undefined});}
try{
 assert.equal((await request()).status,401);assert.equal((await request('GET','client-session')).status,403);assert.equal(calls,0);
 const ok=await request('GET','admin-session');assert.equal(ok.status,200);assert.equal(ok.headers.get('cache-control'),'no-store');assert(!(await ok.text()).includes(process.env.YOUPI_ADMIN_API_TOKEN));
 assert.equal((await request('POST','admin-session',{clientSecret:'private-write-only-test'},'https://attacker.invalid')).status,403);
 assert.equal((await request('POST','admin-session',{clientSecret:'private-write-only-test'})).status,200);assert(!JSON.stringify(audits).includes('private-write-only-test'));
 process.env.YOUPI_OBSERVATION_API_URL='http://169.254.169.254';assert.equal((await request('GET','admin-session')).status,503);delete process.env.YOUPI_OBSERVATION_API_URL;
 delete process.env.YOUPI_ADMIN_API_TOKEN;assert.equal((await request('GET','admin-session')).status,503);
 console.log('8 panel observation checks passed: admin authorization, CSRF, private proxy, missing config, SSRF refusal and audit redaction.');
}finally{await new Promise(r=>server.close(r));db.close();rmSync(dir,{recursive:true,force:true});}
