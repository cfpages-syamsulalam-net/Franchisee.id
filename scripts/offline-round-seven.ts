// @ts-nocheck -- offline test fixture, run with tsx
import {DatabaseSync} from 'node:sqlite'
import {readFile,readdir} from 'node:fs/promises'
import {runInNewContext} from 'node:vm'
import assert from 'node:assert/strict'
import {applySchema} from './db-fixtures'
const S='site_franchisee_id', db=new DatabaseSync(':memory:')
let failures=0, outbound=0
globalThis.fetch=async()=>{outbound++;throw Error('offline')}
const row=(q,...a)=>db.prepare(q).get(...a)
const run=(q,...a)=>db.prepare(q).run(...a)
const count=t=>row('SELECT count(*) n FROM '+t).n
const check=(name,ok)=>{console.log(ok?'OK':'FAIL',name);if(!ok)failures++}
let before=()=>{}, failAt=-1, steps=0
const D={
 prepare(sql){let a=[];return {
 bind(...p){a=p;return this},
 async first(){return row(sql,...a)??null},
 async all(){return {success:true,results:db.prepare(sql).all(...a)}},
 async run(){return {success:true,meta:run(sql,...a)}}}},
 async batch(items){before();db.exec('SAVEPOINT stage');try{const result=[];steps=items.length
 for(let i=0;i<steps;i++){if(i===failAt)throw Error('test rollback');result.push(await items[i].run())}
 db.exec('RELEASE stage');return result}catch(e){db.exec('ROLLBACK TO stage; RELEASE stage');throw e}}
}
const user={id:'u',primary_email:'one@example.invalid',clerk_user_id:'u1',status:'active',roles:[],
 clerk_user:{emailAddresses:[{emailAddress:'one@example.invalid',verification:{status:'verified'}}]}}
const admin={id:'v',roles:[{role:'admin',scope_type:'network',scope_id:'network'}]}
let identity=user
const id=require.resolve('../functions/_clerk-auth.js')
const real=require(id)
const fake=async()=>identity
require.cache[id].exports={...real,requireD1User:fake,requireD1UserFast:fake}
const {onRequestGet}=require('../functions/dashboard-data.js')
const {onRequestPost}=require('../functions/premium-receipt-upload.js')
const {confirmPremiumPayment}=require('../functions/_profile-premium.js')
const {deleteAccount}=require('../functions/_profile-account.js')
const {handleReviewBrandSubmission}=require('../functions/_dashboard-actions.js')
const {MutationSchema,CURRENT_ACKNOWLEDGEMENT_VERSION:ack,CURRENT_CONTRACT_VERSION:contract}=require('../functions/_profile-schemas.js')

const deleted=[],put=[]
const env={franchise_db:D,USER_BLOCK_SALT:crypto.randomUUID(),FRANCHISE_ASSETS_PUBLIC_BASE_URL:'https://static.invalid',
 FRANCHISE_ASSETS_PRIVATE:{async put(k,b){put.push(k);return {key:k,size:b.length}},async delete(k){deleted.push(k)}},FRANCHISE_ASSETS:{async put(k){put.push(k);return {key:k}},async delete(k){deleted.push(k)}}}
async function gesture(){
 const events={},el={},noop=()=>{},ctx={scale:noop,beginPath:noop,moveTo:noop,lineTo:noop,stroke:noop}
 let data
 const document={getElementById(n){return el[n]??={style:{},checked:true,value:n==='fr-delete-confirm'?'HAPUS AKUN SAYA':'Test User',
 getAttribute(k){return k.includes('phrase')?'HAPUS AKUN SAYA':k.includes('contract')?contract:ack},
 getContext:()=>ctx,getBoundingClientRect:()=>({width:300,height:100,left:0,top:0}),
 addEventListener(k,f){events[k]=f}}}}
 const window={addEventListener:noop,FranchiseAuth:{init:noop,getAuthHeaders:()=>({})},FranchiseFetch:{readJson:()=>({success:false})}}
 runInNewContext(await readFile('js/settings-delete-account.js','utf8'),{window,document,btoa,fetch:async(_,r)=>{data=JSON.parse(r.body)}})
 for(const [i,x] of [10,20,31].entries())events[i?'pointermove':'pointerdown']({clientX:x,clientY:10+i*5,preventDefault:noop})
 events.pointerup();await events.submit({preventDefault:noop});assert.equal(data.signature_point_count,3);return data
}
async function main(){
 const {drainOnce}=await import('./asset-cleanup-drain.mjs')
 const files=(await readdir('migrations')).filter(f=>/^\d{4}_.*\.sql$/.test(f)).sort()
 const clean=new DatabaseSync(':memory:')
 try{
 applySchema(db)
 for(const f of files)clean.exec(await readFile('migrations/'+f,'utf8'))
 const names=c=>c.prepare("SELECT type,name FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' AND name<>'d1_migrations' ORDER BY type,name").all()
 assert.deepEqual(names(db),names(clean));console.log('schema objects',names(db).length,'sqlite',row('select sqlite_version() v').v)
 }finally{clean.close()}
 assert.equal(row('PRAGMA foreign_keys').foreign_keys,1)
 db.exec(`
 INSERT INTO network_sites(id,domain,name,site_type) VALUES ('site_franchisee_id','home.invalid','home','franchisee'),('s','other.invalid','other','franchisor');
 INSERT INTO users(id,clerk_user_id,primary_email) VALUES ('u','u1','one@example.invalid'),('v','v1','two@example.invalid');
 INSERT INTO user_identities(id,user_id,app_key,clerk_user_id,email_at_link,link_basis,verified_email) VALUES ('l','u','other','u2','other@example.invalid','verified_email',1);
 INSERT INTO franchises(id,brand_name,slug,source_site_id,status,source_sheet,owner_user_id,raw_payload) VALUES
 ('a','Alpha','alpha','site_franchisee_id','free','FRANCHISOR','u','{}'),
 ('b','Beta','beta','site_franchisee_id','pending_review','FRANCHISOR',NULL,'{"nib_number":"private-draft"}'),
 ('c','Gamma','gamma','s','unclaimed','UNCLAIMED',NULL,NULL);
 INSERT INTO franchise_site_publications(id,franchise_id,site_id,slug,publication_status) VALUES
 ('pa','a','site_franchisee_id','alpha','published'),('pb','b','site_franchisee_id','beta','draft'),('pc','c','s','gamma','draft');
 INSERT INTO franchise_claims(id,franchise_id,claimant_user_id,status,evidence_text) VALUES ('ca','a','u','approved','proof'),('cc','c','u','pending','proof');
 INSERT INTO franchise_submission_reviews(id,franchise_id,applicant_user_id) VALUES ('rb','b','u');
 INSERT INTO franchisor_submission_attempts(id,user_id,franchise_id,kind,payload_json,fingerprint) VALUES ('ab','u','b','brand','{}',hex(zeroblob(32)));
 INSERT INTO legacy_source_rows(id,source_sheet,normalized_key,target_table,target_id,raw_payload) VALUES ('lg','FRANCHISOR','beta','franchises','b','{"old":1}');
 INSERT INTO franchise_leads(id,franchisee_user_id,message) VALUES ('lead','u','private');
 INSERT INTO franchise_contacts(id,franchise_id,contact_type,value,normalized_value) VALUES ('contact','a','email','private','private');
 INSERT INTO listing_edit_suggestions(id,franchise_id,suggested_by_user_id,field_name,suggested_value) VALUES ('suggest','a','u','json_diff','{"phone":"private-edit"}');
 INSERT INTO premium_orders(id,user_id,franchise_id,unique_code,payable_amount,expires_at) VALUES ('one','u','a',1,3000001,datetime('now','+1 day'));
 INSERT INTO franchise_assets(id,franchise_id,asset_type,r2_bucket,r2_key) VALUES ('proposal','a','proposal','other','shared'),('second','c','proposal','other','shared');
 INSERT INTO franchise_asset_knowledge(id,asset_id,franchise_id,extraction_method,source_text_r2_bucket,source_text_r2_key) VALUES ('k','proposal','a','ocr','FRANCHISE_ASSETS','text-key');
 INSERT INTO ocr_provider_configs(provider_key,display_name) VALUES ('test','test');
 INSERT INTO ocr_content_cache(content_hash,text,provider_key,text_r2_bucket,text_r2_key) VALUES ('h','','test','FRANCHISE_ASSETS','text-key');
 `)
 db.exec(`
 INSERT INTO franchises(id,brand_name,slug,source_site_id,status,source_sheet,raw_payload) VALUES ('d','Delta','delta','site_franchisee_id','pending_review','FRANCHISOR','{"old":1}');
 INSERT INTO franchise_submission_reviews(id,franchise_id,applicant_user_id) VALUES ('rd','d','u');
 UPDATE franchise_submission_reviews SET status='rejected',review_notes='review',reviewed_by_user_id='v' WHERE id='rd';
 INSERT INTO franchisee_profiles(id,user_id,name) VALUES('pf','u','Test');
 INSERT INTO legacy_source_rows(id,source_sheet,normalized_key,target_table,target_id,raw_payload) VALUES ('lg2','FRANCHISEE','one@example.invalid','franchisee_profiles','pf','{"old":2}');
 INSERT INTO franchise_assets(id,franchise_id,asset_type,r2_bucket,r2_key) VALUES ('solo','a','proposal','FRANCHISE_ASSETS','unique');
 INSERT INTO franchise_asset_knowledge(id,asset_id,franchise_id,extraction_method,source_text_r2_bucket,source_text_r2_key) VALUES ('solo-k','solo','a','ocr','FRANCHISE_ASSETS','unique-text');
 `)
 const data=await gesture()
 assert(MutationSchema.safeParse(data).success)
 const saved=globalThis.Buffer
 try{globalThis.Buffer=undefined;check('browser path without Buffer',MutationSchema.safeParse(data).success)}finally{globalThis.Buffer=saved}
 const invalid={...data,signature_format:'image/png',signature_payload:'AAAA',signature_point_count:undefined}
 check('reject unreadable raster',!MutationSchema.safeParse(invalid).success)
 check('reject stale version',!MutationSchema.safeParse({...data,contract_version:'old'}).success)
 const png=Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='),c=>c.charCodeAt(0))

 const {getEditableListings,getListingSnapshot,getEditSuggestions}=require('../functions/_dashboard-queries.js')
 const {EDITABLE_LISTING_FIELD_DEFS}=require('../functions/_shared-schemas.js')
 const {OWNER_REVIEW_REASON}=require('../functions/_profile-owner-review.js')
 const {handleReviewEditSuggestion}=require('../functions/_dashboard-actions.js')
 const snapshot=()=>JSON.stringify(db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(r=>db.prepare('SELECT * FROM "' + r.name + '"').all()))
 const v={...user,id:'v',clerk_user_id:'v1',primary_email:'two@example.invalid',clerk_user:{emailAddresses:[{emailAddress:'two@example.invalid',verification:{status:'verified'}}]}}
 const erase=(actor=user)=>deleteAccount(env,D,actor,data)
 let errors=0
 async function trial(name,fn){
   db.exec('SAVEPOINT probe');steps=0;deleted.length=put.length=0;identity=user
   try{await fn()}catch(e){console.log('CASE ERROR',name,e.name,e.message.slice(0,90));errors++}
   finally{before=()=>{};failAt=-1;db.exec('ROLLBACK TO probe; RELEASE probe')}
 }
 const resolveItems=()=>db.exec("UPDATE franchise_submission_reviews SET status='rejected',review_notes='review',reviewed_by_user_id='v' WHERE id='rb'; UPDATE franchisor_submission_attempts SET status='rejected' WHERE id='ab'; UPDATE franchise_claims SET status='cancelled' WHERE id='cc'; UPDATE listing_edit_suggestions SET status='cancelled' WHERE id='suggest'")
 const plans=new Set()
 function explain(sql,a){
   if(!/AS active_paid_count|FROM franchises WHERE id NOT IN|DELETE FROM franchise_assets|AS asset_refs|AS proof_available|INSERT INTO franchise_assets|SELECT 1 FROM listing_edit_suggestions WHERE|erasure:v1:claimed|SELECT id, r2_bucket, r2_key, status|INSERT INTO review_commit_guards|INSERT INTO premium_payment_confirmations/i.test(sql))return
   const label=sql.trim().replace(/\s+/g,' ').slice(0,32)
   const details=db.prepare('EXPLAIN QUERY PLAN '+sql).all(...a).map(r=>r.detail)
   plans.add(label+' '+details.filter(s=>s.includes('SCAN ')||s.includes('SEARCH ')).join('|'))
 }
 const prepare=D.prepare.bind(D)
 D.prepare=sql=>{const stmt=prepare(sql);const bind=stmt.bind;stmt.bind=function(...a){explain(sql,a);return bind.apply(this,a)};return stmt}

 await trial('proof retention',async()=>{
  resolveItems();db.exec("DELETE FROM user_identities WHERE id='l'")
  const upload=async()=>{const form=new FormData();form.set('order_id','one');form.set('receipt',new File([png],'file.png',{type:'image/png'}));return onRequestPost({request:new Request('https://local.invalid',{method:'POST',body:form}),env})}
  const {asset}=await (await upload()).json()
  const saved=env.FRANCHISE_ASSETS_PRIVATE.put
  env.FRANCHISE_ASSETS_PRIVATE.put=async()=>null
  try{assert.equal((await upload()).status,503)}finally{env.FRANCHISE_ASSETS_PRIVATE.put=saved}
  const pending=row("SELECT id,r2_key FROM franchise_assets WHERE status='pending_review' AND asset_type='document'")
  const confirm=await confirmPremiumPayment(D,user,{order_id:'one',submitted_amount:3000001,payer_name:'private-payer',proof_asset_id:asset.id})
  assert.equal(confirm.status,200)
  const membership=await require('../functions/_profile-premium.js').loadPremiumMembershipData(D,user.id,['a'])
  console.log('profile fields',!!membership.orders[0]?.confirmation_id,membership.orders[0]?.proof_available,!!membership.orders[0]?.proof_asset_id)
  const res=await erase()
  const proof=!!row("SELECT 1 FROM franchise_assets a JOIN premium_payment_confirmations c ON c.proof_asset_id=a.id WHERE a.id=?",asset.id)
  const reservation=!!row('SELECT 1 FROM franchise_assets WHERE id=?',pending.id)
  console.log('receipt erasure',res.status,'proof',proof,'reservation',reservation,'inlinePending',deleted.includes(pending.r2_key),'named payer',count('premium_payment_confirmations WHERE payer_name IS NOT NULL'))
  check('protected documents',proof&&reservation&&!deleted.includes(pending.r2_key))
 })
 await trial('browser',async()=>{
  identity=admin
  const res=await onRequestGet({request:new Request('https://local.invalid/dashboard-data'),env})
  assert.equal(res.status,200)
  const original=await res.json()
  const script=await readFile('js/dashboard-admin.js','utf8')
  for(const mode of ['normal','logout','reload','page']){
   let renders=0,callbacks,release
   const body=structuredClone(original)
   const noop=()=>{}, panel={createOperations:()=>({bind:noop,render:noop})}
   const sessionStorage={setItem:noop,getItem:noop,removeItem:noop}
   const timers={setTimeout,clearTimeout}
   const clerk={session:{id:'session1',status:'active'},user:{id:'v'}}
   const window={...timers,addEventListener:noop,location:{hash:'',search:''},sessionStorage,
    FranchiseAuth:{init:noop,clerk,getAuthHeaders:()=>({Authorization:'test'})},
    FranchiseDashboardAccount:{configure:noop,setSession:noop},FranchiseDashboardUtils:{},FranchiseDashboardOperations:panel,
    FranchiseDashboardOcr:panel,FranchiseDashboardReview:{createOperations(options){callbacks=options;return {bind:noop,reset:noop,renderDetail(){renders++},render(){renders++}}}},FranchiseDashboardPremium:panel,FranchiseFetch:{readJson:()=>structuredClone(body)}}
   const el={classList:{toggle:noop},setAttribute:noop},document={querySelectorAll:()=>[],querySelector:k=>['[data-dashboard-user]','[data-dashboard-status]'].includes(k)?el:null,addEventListener:noop}
   const tick=()=>new Promise(resolve=>setImmediate(resolve))
   runInNewContext(script,{window,document,sessionStorage,URLSearchParams,fetch:()=>new Promise(resolve=>{release=()=>resolve(res)})})
   await tick()
   if(mode==='logout'){clerk.user=null;clerk.session=null}
   release();await tick()
   if(mode==='page'||mode==='reload'){
    assert.equal(renders,1);release=null
    const op=mode==='page'?callbacks.loadMoreBrands('cursor'):callbacks.reloadDashboard()
    await tick();clerk.user={id:'next'};clerk.session={id:'session2',status:'active'};release();await op
   }
   console.log('vm',mode,renders)
   check(mode,renders===(mode==='logout'?0:1))
  }
 })
 await trial('date control',async()=>{
  db.exec("INSERT INTO user_membership_events(id,user_id,status,effective_at) VALUES ('e','v','free','2026-01-15 12:00:00')")
  let changed=0
  before=()=>{before=()=>{};changed=run("INSERT INTO user_membership_events(id,user_id,status,effective_at) VALUES ('e2','v','premium','2026-02-15 12:00:00')").changes}
  const res=await erase(v)
  check('external membership update preserved',changed===1&&res.status===409&&count('user_membership_events')===2&&!count('account_erasure_consents'))
 })


 const {buildErasurePlan,drainAssetCleanup}=require('../functions/_account-erasure.js')
 const resolved=()=>{resolveItems();db.exec("DELETE FROM user_identities WHERE id='l'")}
 const active=()=>row("select status from users where id='u'").status==='active'
 const events=()=>count("operation_events where event_type='account.erased'")
 await trial('initial',async()=>{const start=snapshot(),r=await erase();check('initial pending',r.status===409&&snapshot()===start&&!steps)})
 await trial('second read',async()=>{
  resolved()
  let n=0, expected=''
  const base=D.prepare
  D.prepare=sql=>{
   const stmt=base(sql)
   if(/^SELECT id, status, primary_email FROM users/.test(sql)&&++n===1){
    assert.equal(run("UPDATE listing_edit_suggestions SET status='pending' WHERE id='suggest'").changes,1)
    expected=snapshot()
   }
   return stmt
  }
  try{
   const res=await erase(), body=await res.json()
   console.log('second',n,res.status,body.error,events(),steps)
   check('R6-02',n===1&&res.status===409&&body.error==='ERASURE_DEFERRED'&&!events()&&!steps&&active()&&snapshot()===expected&&!deleted.length)
  }finally{D.prepare=base}
 })
 for(const [name,sql] of [
  ['transfer',"UPDATE franchises SET owner_user_id='v' WHERE id='a'"],
  ['proof change',"DELETE FROM franchise_claims WHERE id='ca'"],
  ['new asset',"INSERT INTO franchise_assets(id,franchise_id,asset_type,r2_bucket,r2_key) VALUES ('late','a','proposal','FRANCHISE_ASSETS','later')"],
  ['new edit',"UPDATE listing_edit_suggestions SET status='pending' WHERE id='suggest'"],
  ['sibling publication',"INSERT INTO franchise_site_publications(id,franchise_id,site_id,slug,publication_status) VALUES ('ps','a','s','alpha','published')"]
 ])await trial(name,async()=>{
  resolved()
  let expected=''
  before=()=>{before=()=>{};assert.equal(run(sql).changes,1);expected=snapshot()}
  const r=await erase()
  console.log(name,r.status,'active',active(),'late assets',count("franchise_assets where id='late'"),'sibling rebuilds',count("site_rebuild_requests where site_id='s'"))
  check(name,expected!==''&&r.status===409&&snapshot()===expected&&!deleted.length)
 })
 await trial('uncovered',async()=>{resolveItems();const s=snapshot(),r=await erase();console.log('uncovered',r.status,count('user_blocks'));check('uncovered link',r.status===409&&snapshot()===s)})
 await trial('personal copies',async()=>{
  resolved();const r=await erase(), body=await r.json()
  const left=['legacy_source_rows','franchise_contacts',"franchise_leads WHERE message='private'","listing_edit_suggestions WHERE suggested_value LIKE '%private-edit%'","franchise_claims WHERE evidence_text='proof'","franchises WHERE id='d' and raw_payload IS NOT NULL"].map(count)
  const again=await (await erase()).json()
  console.log('copies',r.status,left,'pending',body.cleanupPending,again.cleanupPending,count('asset_cleanup_outbox'))
  check('scrub',r.status===200&&left.every(n=>n===0))
  check('repeat pending',again.cleanupPending===count('asset_cleanup_outbox'))
 })
 await trial('rollback',async()=>{
  const s=snapshot()
  db.exec('SAVEPOINT reference')
  const r=await erase(v)
  const size=steps
  check('R6-01',r.status===200&&size>0&&count('account_erasure_consents')===1&&count('user_blocks')===1&&count("users where status='deleted'")===1&&count("user_status_events where status='blocked'")===1&&count("user_membership_events where reason='account_deleted'")===1)
  db.exec('ROLLBACK TO reference; RELEASE reference')
  let ok=0
  for(let i=0;i<size;i++){
   failAt=i;steps=0
   try{await erase(v)}catch(e){if(e.message==='test rollback'&&steps===size&&s===snapshot()&&!deleted.length)ok++}
  }
  console.log('rollback',ok,size);check('all rollbacks',size>0&&ok===size)
 })
 for(const mode of ['offset','undefined'])await trial(mode,async()=>{
  const base=D.prepare
  if(mode==='offset')db.exec("INSERT INTO user_membership_events(id,user_id,status,effective_at) VALUES ('t','v','free','2026-01-15T12:00:00+34:91')")
  else D.prepare=sql=>{const st=base(sql);if(sql.includes('AS active_paid_count'))st.first=async()=>({event_id:undefined,event_status:undefined,event_effective_at:undefined,active_paid_count:0});return st}
  try{const s=snapshot(),r=await erase(v);console.log(mode,r.status,count('account_erasure_consents'));check(mode,r.status===(mode==='offset'?409:503)&&s===snapshot())}finally{D.prepare=base}
 })
 const manual=()=>confirmPremiumPayment(D,user,{order_id:'one',submitted_amount:3000001,payer_name:'private-payer'})
 await trial('summaries',async()=>{
  assert.equal((await manual()).status,200)
  db.exec("INSERT INTO franchise_quality_checks(id,franchise_id,site_id,check_type,message) VALUES ('q','b','site_franchisee_id','missing_image','sample-draft-message')")
  for(const role of ['staff','admin','network']){
   identity=role==='network'?admin:{id:'v',roles:[{role,scope_type:'site',scope_id:S,site_id:S}]}
   const res=await onRequestGet({request:new Request('https://local.invalid/dashboard-data'),env})
   const body=await res.text(), marks=['sample-draft-message','private-edit','private-payer'].map(m=>body.includes(m))
   console.log(role,res.status,marks)
   check('summary '+role,res.status===200&&!marks.some(Boolean))
  }
 })
 for(const mode of ['png','jpg','upload','confirm'])await trial(mode,async()=>{
  if(['upload','confirm'].includes(mode))db.exec("CREATE TEMP TRIGGER omit BEFORE INSERT ON audit_events WHEN NEW.action='premium."+(mode==='upload'?'receipt.upload':'payment.confirm')+"' BEGIN SELECT RAISE(IGNORE); END;")
  const f=new FormData();f.set('order_id','one');f.set('receipt',new File([png],mode==='jpg'?'test.jpg':'test.png',{type:'image/png'}))
  const res=mode==='confirm'?await manual():await onRequestPost({request:new Request('https://local.invalid',{method:'POST',body:f}),env})
  const docs=count("franchise_assets where asset_type='document' and status='active'"), confirmations=count('premium_payment_confirmations'),status=row("select status from premium_orders where id='one'").status
  console.log(mode,res.status,put.length,docs,confirmations,status)
  check(mode,mode==='png'?res.status===200&&docs===1:mode==='jpg'?res.status===400&&!put.length:res.status===409&&!docs&&!confirmations&&status==='pending_payment')
 })
 await trial('aliases',async()=>{
  resolved()
  db.exec("UPDATE franchise_assets SET r2_bucket=CASE WHEN id='proposal' THEN 'FRANCHISE_ASSETS' ELSE 'franchise-assets' END WHERE r2_key='shared'")
  const plan=await buildErasurePlan(D,'u',{homeSiteId:S})
  check('shared alias excluded',!plan.cleanupJobs.some(j=>j.r2Key==='shared'))
  check('cached text excluded',!plan.cleanupJobs.some(j=>j.r2Key==='text-key'))
 })
 await trial('overflow',async()=>{
  resolved()
  db.exec("DELETE FROM franchise_assets WHERE franchise_id='a'; WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<501) INSERT INTO franchise_assets(id,franchise_id,asset_type,r2_bucket,r2_key) SELECT 'x'||i,'a','proposal','FRANCHISE_ASSETS','unique/'||i FROM n")
  let reads=0
  const plan=await buildErasurePlan({prepare(sql){if(sql.includes('FROM asset_cleanup_outbox'))reads++;return D.prepare(sql)}},'u',{homeSiteId:S})
  console.log('overflow',plan.overflow,plan.assets.length,plan.cleanupJobs.length,reads)
  check('overflow refused',plan.overflow)
 })
 for(const mode of ['ok','mixed','legacy','429','absent'])await trial(mode,async()=>{
  run("INSERT INTO asset_cleanup_outbox(id,r2_bucket,r2_key,reason) VALUES ('job','franchise-assets','unique/sample',?)",mode==='legacy'?'account_erasure':'erasure:v1:ready')
  let sends=0
  const transport=async(_,opts)=>{
   if(opts.method==='DELETE'){sends++;return Response.json({success:mode!=='429',errors:mode==='mixed'?[{code:1}]:[]},{status:mode==='429'?429:200})}
   const {sql,params}=JSON.parse(opts.body)
   explain(sql,params)
   const result=/^\s*SELECT/i.test(sql)?{results:db.prepare(sql).all(...params)}:{meta:run(sql,...params)}
   return Response.json({success:true,errors:[],result:[{success:true,...result}]})
  }
  if(mode==='absent')await drainAssetCleanup(D,null,1)
  else for(let i=0;i<2;i++)await drainOnce({account:'fake',database:'fake',limit:1},transport)
  const done=count("asset_cleanup_outbox where status='done'")
  console.log('drain',mode,sends,done)
  check('drain '+mode,mode==='ok'?sends===1&&done===1:!done&&sends===(mode==='mixed'||mode==='429'?1:0))
 })
 for(const plan of plans)if(plan.includes('SCAN '))console.log(plan.slice(0,360))

 console.log('errors',errors,'fk',count('pragma_foreign_key_check'),'outbound',outbound)
 if(errors||outbound)process.exitCode=2
}

main().catch(e=>{console.error(e.name,e.code||'',e.message.slice(0,100),e.stack.split('\n').find(x=>x.includes('review-part3')));process.exitCode=2}).finally(()=>{db.close();if(failures&&!process.exitCode)process.exitCode=1;console.log('failed',failures,'outbound',outbound)})

