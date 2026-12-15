import assert from 'node:assert/strict';
import { classifySector, compareSectors } from '../server/lib/sectorCompare.js';
let p=0,f=0; const t=(n,fn)=>{try{fn();p++;console.log('PASS  '+n)}catch(e){f++;console.log('FAIL  '+n+'\n  '+e.message.split('\n')[0])}};
t('classifies sectors', () => {
  assert.equal(classifySector('Real Followers [Refill]','Instagram Followers').key,'Instagram Followers');
  assert.equal(classifySector('Story Views','Instagram Story').key,'Instagram Story Views');
  assert.equal(classifySector('Story Likes','Instagram').key,'Instagram Story Likes');
  assert.equal(classifySector('Reel Views','Instagram Views').key,'Instagram Views');
  assert.equal(classifySector('Custom Comments','Instagram Comments').key,'Instagram Comments');
  assert.equal(classifySector('Something','Random'),null);
});
t('picks cheapest per sector and provider', () => {
  const rows=[
    {id:1,name:'Followers A',category:'Instagram Followers',provider_id:1,provider_name:'P1',cost_inr:100,admin_rate:150,min:10,max:1000,refill:0},
    {id:2,name:'Followers B',category:'Instagram Followers',provider_id:2,provider_name:'P2',cost_inr:60,admin_rate:150,min:10,max:1000,refill:0},
    {id:3,name:'Followers R',category:'Instagram Followers',provider_id:2,provider_name:'P2',cost_inr:90,admin_rate:150,min:10,max:1000,refill:1},
    {id:4,name:'Likes',category:'Instagram Likes',provider_id:1,provider_name:'P1',cost_inr:null,admin_rate:10,min:1,max:2,refill:0},
  ];
  const r=compareSectors(rows);
  assert.equal(r.sectors.length,1);
  const s=r.sectors[0];
  assert.equal(s.cheapest.service_id,2); assert.equal(s.providers,2); assert.equal(s.per_provider.length,2);
  assert.equal(s.cheapest_refill.service_id,3); assert.equal(r.skipped.no_cost,1); assert.equal(s.spread_pct,40);
});
console.log(`${p} passed, ${f} failed`); process.exit(f?1:0);
