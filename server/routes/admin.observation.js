import { Router } from 'express';
import { requireAdmin,logSecurity,clientIp } from '../middleware/auth.js';
import { ah } from './_helpers.js';

// No gateway credential is sent to the browser. Only this fixed set of operations is proxied.
export function observationRouter({authorize=requireAdmin,transport=fetch,audit=logSecurity}={}) {
  const r=Router();r.use(authorize);
  r.use((req,res,next)=>{res.setHeader('Cache-Control','no-store');
    if(req.method!=='GET'&&req.headers.origin){try{if(new URL(req.headers.origin).host!==req.headers.host)return res.status(403).json({error:'Cross-origin request rejected.'});}catch{return res.status(403).json({error:'Invalid origin.'});}}
    next();});
  const operation=(method,path,target)=>r[method.toLowerCase()](path,ah(async(req,res)=>{
    const key=process.env.YOUPI_ADMIN_API_TOKEN;
    if(!key)return res.status(503).json({error:'Configure the private gateway admin connection on the server.',code:'GATEWAY_NOT_CONFIGURED'});
    const base=new URL(process.env.YOUPI_OBSERVATION_API_URL||'http://127.0.0.1:6100');
    if(!['127.0.0.1','localhost','[::1]'].includes(base.hostname)||base.username||base.password||base.search||base.hash||base.pathname!=='/')return res.status(503).json({error:'Gateway admin connection must use the local payment service.'});
    let reply;
    try {
      const route=typeof target==='function'?target(req):target;
      const upstream=await transport(new URL('/api/v1/admin/observation'+route,base),{method,headers:{Authorization:`Bearer ${key}`,'Content-Type':'application/json'},body:method==='GET'?undefined:JSON.stringify(req.body||{}),redirect:'error',signal:AbortSignal.timeout(15000)});
      if(path==='/apk'&&upstream.ok){
        if(upstream.headers.get('content-type')!=='application/vnd.android.package-archive'||Number(upstream.headers.get('content-length'))>10000000)throw new Error('Invalid APK response.');
        const bytes=Buffer.from(await upstream.arrayBuffer());if(bytes.length>10000000)throw new Error('APK too large.');
        res.setHeader('Content-Type','application/vnd.android.package-archive');res.setHeader('Content-Disposition','attachment; filename="instasmm-observer-v2.apk"');return res.send(bytes);
      }
      reply=await upstream.json();
      if(!upstream.ok)return res.status(upstream.status===409?409:502).json({error:upstream.status===409?'Settings changed. Reload and try again.':'Gateway refused the operation. Check configuration and connection status.'});
    }catch{return res.status(502).json({error:'Payment observation service is unavailable.'});}
    // Target endpoints are explicitly built to return only public status, never credentials.
    if(method!=='GET')audit(req.user.id,req.user.email,'payment_observation_admin',clientIp(req),JSON.stringify({operation:path}));
    return res.json(reply);
  }));
  operation('GET','/','');operation('GET','/apk','/apk');operation('POST','/config','/config');operation('POST','/account','/account');operation('POST','/pairing','/pairing');operation('POST','/parse-test','/parse-test');
  for(const action of ['approve','revoke'])operation('POST',`/devices/:id/${action}`,req=>`/devices/${encodeURIComponent(req.params.id)}/${action}`);
  operation('POST','/review/:id/resolve',req=>`/review/${encodeURIComponent(req.params.id)}/resolve`);
  for(const action of ['credentials','connect','disconnect','poll','start','stop'])operation('POST',`/gmail/${action}`,`/gmail/${action}`);
  return r;
}
export default observationRouter();
