// Read-only: does not import application bootstrapping, seed or run migrations.
import {DatabaseSync} from 'node:sqlite';
const query=`SELECT COUNT(*) AS duplicate_groups FROM (SELECT UPPER(TRIM(payment_ref)) FROM inr_deposits WHERE status='verified' AND payment_ref IS NOT NULL GROUP BY UPPER(TRIM(payment_ref)) HAVING COUNT(*)>1) AS duplicates`;
let duplicates;
if(process.env.PRECHECK_DATABASE_URL){
 const {Client}=await import('pg');const c=new Client({connectionString:process.env.PRECHECK_DATABASE_URL,connectionTimeoutMillis:10000});
 await c.connect();
 try{await c.query('BEGIN READ ONLY');duplicates=Number((await c.query(query)).rows[0].duplicate_groups);await c.query('ROLLBACK');}finally{await c.end();}
}else{
 const file=process.argv[2];if(!file)throw new Error('Supply a SQLite file path or PRECHECK_DATABASE_URL. No database will be created.');
 const db=new DatabaseSync(file,{readOnly:true});
 try{duplicates=Number(db.prepare(query).get().duplicate_groups);}finally{db.close();}
}
console.log(JSON.stringify({readOnly:true,duplicateVerifiedReferenceGroups:duplicates,readyForUniqueReferenceReview:duplicates===0}));
if(duplicates)process.exitCode=2;
