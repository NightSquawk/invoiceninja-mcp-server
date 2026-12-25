import test from 'node:test';import assert from 'node:assert/strict';import { dirname } from 'node:path';
import { Miniflare,convertV4MiniflareOptions } from 'miniflare';
const bundle=process.env.WORKER_TEST_BUNDLE||'/tmp/invoiceninja-build/index.js';
let upstreamCalls=0;const token='fixture-only-bearer-credential-'.repeat(3);let bucket;const mutations=[];
const mf=new Miniflare(convertV4MiniflareOptions({modules:true,modulesRoot:dirname(bundle),scriptPath:bundle,compatibilityDate:'2026-11-11',compatibilityFlags:['nodejs_compat'],r2Buckets:['MCP_STORAGE'],bindings:{MCP_BEARER_TOKEN:token,INVOICENINJA_BASE_URL:'https://invoice.test',INVOICENINJA_API_TOKEN:'fixture-only',INVOICENINJA_TIMEOUT_MS:'30000',STORAGE_BUCKET_NAME:'test-storage'},outboundService:async request=>{
 upstreamCalls++;const u=new URL(request.url);assert.equal(u.origin,'https://invoice.test');assert.equal(request.headers.get('X-Api-Token'),'fixture-only');
 if(request.method!=='GET'){
  const saved=await bucket.list({prefix:'mutations/'});assert(saved.objects.length>mutations.length,'Durable backup must precede the API mutation');
  const records=await Promise.all(saved.objects.map(async o=>JSON.parse(await(await bucket.get(o.key)).text())));
  assert(records.some(r=>r.method===request.method&&u.pathname.startsWith(r.path.split('{')[0])));
  mutations.push({method:request.method,path:u.pathname});
  if(u.pathname.endsWith('/upload')){const form=await request.formData();const file=form.get('documents[]');assert.equal(file.name,'receipt.txt');assert.equal(await file.text(),'fixture receipt');return Response.json({data:{id:'doc-fixture'}});}
  return Response.json({data:{id:'new-fixture',...(await request.json())}});
 }
 if(u.pathname==='/api/v1/invoices/fixture')return Response.json({data:{id:'fixture',status_id:1,notes:'before'}});
 if(u.pathname==='/api/v1/invoices'||u.pathname==='/api/v1/expenses')return Response.json({[u.searchParams.get('index')||'data']:[{id:'two',notes:'private',currency_id:'usd',amount:19,status_id:2,balance:10,expense_currency_id:'usd'},{id:'one',notes:'private',amount:3,documents:[{}]}],meta:{pagination:{total:5,current_page:2}},side_loaded:[{notes:'private'}]});
 if(u.pathname==='/api/v1/clients')return Response.json({data:[{id:'fixture'}],meta:{pagination:{total:1,current_page:1}}});
 return Response.json({error:'fixture missing'},{status:404});
}}));let id=0;
async function rpc(method,params){const r=await mf.dispatchFetch('https://worker.test/mcp',{method:'POST',headers:{Authorization:`Bearer ${token}`,'Content-Type':'application/json',Accept:'application/json, text/event-stream'},body:JSON.stringify({jsonrpc:'2.0',id:++id,method,params})});assert.equal(r.status,200);return r.json();}
async function call(name,params={}){const r=await rpc('tools/call',{name,arguments:{params}});assert(!r.error,JSON.stringify(r.error));return r.result;}
const data=r=>JSON.parse(r.content[0].text);const approval={get request_id(){return crypto.randomUUID();},authorization_confirmed:true,authorization_note:'Authorized disposable fixture test only'};

test('full Invoice Ninja Worker',async t=>{try{
 bucket=await mf.getR2Bucket('MCP_STORAGE');
 await t.test('authentication required',async()=>{const r=await mf.dispatchFetch('https://worker.test/mcp');assert.equal(r.status,401);});
 await t.test('MCP initializes and exposes three tools',async()=>{const init=await rpc('initialize',{protocolVersion:'2025-06-18',capabilities:{},clientInfo:{name:'fixture',version:'1'}});assert(!init.error);const r=await rpc('tools/list',{});assert.deepEqual(r.result.tools.map(t=>t.name).sort(),['call_endpoint','describe_endpoint','list_endpoints']);});
 await t.test('all 379 endpoint specifications load',async()=>{const list=data(await call('list_endpoints'));assert.equal(list.totalEndpoints,379);for(const e of list.endpoints)assert.equal(data(await call('describe_endpoint',{endpoint_name:e.endpoint_name})).endpoint_name,e.endpoint_name);});
 await t.test('collection read and pagination are preserved',async()=>{const r=await call('call_endpoint',{endpoint_name:'get_clients',query:{per_page:1}});assert(!r.isError);assert.equal(data(r).response.meta.pagination.total,1);});
 await t.test('ordinary writes and GET action routes require approval',async()=>{const count=mutations.length;assert((await call('call_endpoint',{endpoint_name:'store_invoice',body:{client_id:'fixture'}})).isError);assert((await call('call_endpoint',{endpoint_name:'action_invoice',path_params:{id:'fixture',action:'email'}})).isError);assert.equal(mutations.length,count);});
 await t.test('scheduler, actions, missing request IDs and invalid summary requests do not dispatch',async()=>{
  const n=upstreamCalls;
  assert.equal(data(await call('describe_endpoint',{endpoint_name:'get_webcron'})).mutating,true);
  for(const params of [{endpoint_name:'get_webcron'},{...approval,endpoint_name:'get_webcron',view:'summary'},{endpoint_name:'get_clients',view:'summary'},{endpoint_name:'get_invoices',view:'summary',query:{index:'meta'}},{endpoint_name:'store_invoice',...approval,request_id:undefined},{endpoint_name:'get_invoices',query:{send_email:true}}]) assert((await call('call_endpoint',params)).isError);
  assert.equal(upstreamCalls,n);
 });
 await t.test('summary projects only requested fields and preserves renamed data, order, currency and pagination',async()=>{
  for(const endpoint_name of ['get_invoices','get_expenses']) {
   const params={endpoint_name,query:{index:'rows',page:2,per_page:2}};
   const full=data(await call('call_endpoint',params)), compact=data(await call('call_endpoint',{...params,view:'summary'}));
   assert.equal(full.response.rows[0].notes,'private');assert.equal(full.rowCount,2);
   assert.equal(compact.rowCount,2);assert.equal(compact.currency_missing_count,1);
   assert.deepEqual(compact.response.rows.map(r=>r.id),['two','one']);assert.deepEqual(compact.response.meta,full.response.meta);
   assert.equal(compact.response.rows[0].currency_id,'usd');assert.equal(compact.response.rows[0].amount,19);
   assert.equal(compact.response.rows[0].expense_currency_id,endpoint_name==='get_expenses'?'usd':undefined);
   assert.doesNotMatch(JSON.stringify(compact),/private|notes|documents|side_loaded/);
  }
  const one=data(await call('call_endpoint',{endpoint_name:'show_invoice',path_params:{id:'fixture'},view:'summary'}));
  assert.deepEqual(one.response.data,{id:'fixture',status_id:1});assert.equal(one.currency_missing_count,1);
 });
 await t.test('a hosted mutation has one durable receipt and cannot be submitted twice',async()=>{
  const params={...approval,endpoint_name:'store_client',body:{name:'fixture'}};
  const before=mutations.length;const first=data(await call('call_endpoint',params));
  assert.equal(first.outcome,'confirmed');assert.equal(first.receipt_id,params.request_id);
  const repeat=await call('call_endpoint',params);assert(repeat.isError);assert.equal(data(repeat).outcome,'confirmed');
  const check=data(await call('call_endpoint',{endpoint_name:params.endpoint_name,receipt_id:params.request_id}));
  assert.equal(check.outcome,'confirmed');assert.equal(check.backupPath,first.backupPath);assert(!check.principal);
  assert.equal(mutations.length,before+1);
 });
 await t.test('authorized creates have durable request backups',async()=>{const r=await call('call_endpoint',{...approval,endpoint_name:'store_client',body:{name:'fixture'}});assert(!r.isError);assert(data(r).backupPath.startsWith('r2://test-storage/'));});
 await t.test('updates back up the prior invoice',async()=>{const r=await call('call_endpoint',{...approval,endpoint_name:'update_invoice',path_params:{id:'fixture'},body:{notes:'after'}});assert(!r.isError);const objects=await bucket.list({prefix:'mutations/'});const records=await Promise.all(objects.objects.map(async o=>JSON.parse(await(await bucket.get(o.key)).text())));assert(records.some(r=>r.slug==='update_invoice'&&r.priorRecord.data.notes==='before'));});
 await t.test('staged R2 receipt uploads work',async()=>{await bucket.put('uploads/receipt.txt','fixture receipt');const r=await call('call_endpoint',{...approval,endpoint_name:'upload_expense',path_params:{id:'fixture'},files:['r2://test-storage/uploads/receipt.txt']});assert(!r.isError);});
 await t.test('remote server refuses desktop files and backup objects as uploads',async()=>{for(const ref of ['C:/private/file.pdf','r2://test-storage/mutations/private.json','r2://other/uploads/receipt.txt'])assert((await call('call_endpoint',{...approval,endpoint_name:'upload_expense',path_params:{id:'fixture'},files:[ref]})).isError);});
 await t.test('unknown operations and missing IDs are refused',async()=>{assert((await call('call_endpoint',{endpoint_name:'missing'})).isError);assert((await call('call_endpoint',{endpoint_name:'show_invoice'})).isError);});
}finally{await mf.dispose();}});
