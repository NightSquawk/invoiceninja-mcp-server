import test from 'node:test';
import assert from 'node:assert/strict';
import { InvoiceNinjaClient, type InvoiceNinjaRuntime } from '../src/clients/invoiceninja-client.js';
import { loadEndpointSpec, loadIndex } from '../src/catalog/endpoint-spec.js';
import { type Receipt, type ReceiptStore } from '../src/clients/receipts.js';
import { changesState, interactiveRead, priorPolicy, invalidOverride } from '../src/clients/policy.js';
import { summarize, responseKey } from '../src/tools/summary.js';
const get = (name:string) => loadEndpointSpec(name)!;
const update=get('update_invoice');
const approved=()=>({authorizationConfirmed:true,authorizationNote:'Disposable fixture',requestId:crypto.randomUUID(),pathParams:{id:'fixture'},body:{notes:'replace'}});
function memory():ReceiptStore {
  const records=new Map<string,Receipt>();
  return {
    async find(id){return records.get(id)??null;},
    async save(record,phase){
      if (phase==='start' && records.has(record.receipt_id)) return false;
      records.set(record.receipt_id,structuredClone(record));return true;
    },
  };
}
function run(overrides:Partial<InvoiceNinjaRuntime>={}) {
  return new InvoiceNinjaClient({baseUrl:'https://invoice.test',apiToken:'fixture',receipts:memory(),
    backupWriter:async()=>'r2://test/mutations/fixture',fileExists:async()=>false,readUpload:async()=>{throw Error('unused');},...overrides});
}
test('safe reads require explicit mode and bounded parameters, scheduler never qualifies',()=>{
  const spec=get('get_invoices');
  assert(interactiveRead(spec,{per_page:100},'interactive'));
  for (const query of [{per_page:-1},{per_page:101},{send_email:true},{action:'archive'},{include:'first_load'},{flag:true}])
    assert(!interactiveRead(spec,query,'interactive'));
  assert(!interactiveRead(spec,{},'background'));assert(!interactiveRead(spec,{}));
  for(const name of ['get_webcron','action_invoice','store_invoice','upload_expense']){
    assert(changesState(get(name)));assert(!interactiveRead(get(name),{},'interactive'));
  }
  assert(changesState({...get('get_webcron'),mutating:false}));
});
test('strict projection rejects ambiguous rows, retains currency context and omits details',()=>{
  for(const key of ['meta','__proto__','constructor','links',{},['data']])assert.throws(()=>responseKey(key));
  for(const raw of [{data:[{}]},{data:[{id:1,amount:{}}]},{data:{id:1}},{rows:[{id:1}]}])assert.throws(()=>summarize('get_invoices',raw,'data'));
  const result=summarize('show_invoice',{data:{id:'fixture',currency:{code:'USD',notes:'private'},client:{notes:'private'}},extra:'private'},'data');
  assert.equal(result.currency_missing_count,0);assert.doesNotMatch(JSON.stringify(result),/private/);
});
test('no dispatch without approval, matching pre-state, durable backup and receipt',async t=>{
  const original=globalThis.fetch;t.after(()=>{globalThis.fetch=original;});
  for(const mode of ['approval','id','missing','mismatch','invalid','backup','receipt']){
    let writes=0,reads=0,backups=0;
    globalThis.fetch=async(_url,init)=>{
      if(init?.method!=='GET'){writes++;return Response.json({});}
      reads++;
      if(mode==='missing')return new Response('',{status:404});
      if(mode==='invalid')return new Response('not json');
      return Response.json({data:{id:mode==='mismatch'?'another':'fixture'}});
    };
    const request=approved();
    const client=run({backupWriter:async()=>{backups++;if(mode==='backup')throw Error('unavailable');return 'saved';},
      receipts:{...memory(),save:async()=>{throw Error('storage offline');}}});
    const result=await client.call(update,{...request,authorizationConfirmed:mode!=='approval',requestId:mode==='id'?undefined:request.requestId});
    assert.equal(result.outcome,'rejected_before_dispatch');assert.equal(writes,0);
    assert.equal(reads,['approval','id'].includes(mode)?0:1);assert.equal(backups,['backup','receipt'].includes(mode)?1:0);
  }
});
test('commit then disconnect, truncated responses, failure and confirmation preserve a single receipt',async t=>{
  const original=globalThis.fetch;t.after(()=>{globalThis.fetch=original;});
  for (const [mode,outcome] of [['disconnect','outcome_unknown'],['json','outcome_unknown'],['503','outcome_unknown'],['422','failed_confirmed'],['success','confirmed']]){
    const request=approved(),receipts=memory(),client=run({receipts});let count=0;
    globalThis.fetch=async(_url,init)=>{
      if(init?.method==='GET')return Response.json({data:{id:'fixture'}});
      assert.equal((await receipts.find(request.requestId))?.outcome,'outcome_unknown');
      count++;
      if(mode==='disconnect')throw Error('private response lost');
      if(mode==='json')return new Response('{');
      if(mode==='success')return Response.json({data:{id:'fixture'}});
      return new Response('private response',{status:Number(mode)});
    };
    const result=await client.call(update,request);
    assert.equal(result.outcome,outcome);assert.equal(result.receipt_id,request.requestId);
    assert.equal(result.backupPath,'r2://test/mutations/fixture');assert.doesNotMatch(JSON.stringify(result),/private response/);
    const replay=await client.call(update,request);assert(replay.isError);assert.equal(replay.outcome,outcome);assert.equal(count,1);
    const saved=await run({receipts}).receipt(update,request.requestId);assert.equal(saved?.outcome,outcome);assert.equal(saved?.backupPath,result.backupPath);
    const other=run({receipts,apiToken:'rotated'});
    await assert.rejects(other.receipt(update,request.requestId));
    const duplicate=await other.call(update,request);assert.equal(duplicate.outcome,'outcome_unknown');assert(!duplicate.backupPath);assert.equal(count,1);
  }
});
test('concurrent duplicate attempts never dispatch twice',async t=>{
  const original=globalThis.fetch;t.after(()=>{globalThis.fetch=original;});
  const request=approved(),client=run();let count=0;
  globalThis.fetch=async(_url,init)=>{if(init?.method!=='GET')count++;return Response.json({data:{id:'fixture'}});};
  const results=await Promise.all([client.call(update,request),client.call(update,request)]);
  assert.equal(count,1);assert.equal(results.filter(r=>!r.isError).length,1);
});
test('disconnect cancels reads and leaves already dispatched writes on their existing budget',async t=>{
  const original=globalThis.fetch;t.after(()=>{globalThis.fetch=original;});
  for(const write of [true,false]){
    const controller=new AbortController();const client=run({signal:controller.signal});let didAbort;
    globalThis.fetch=async(_url,init)=>{
      if(!write || init?.method!=='GET') {controller.abort();didAbort=init?.signal?.aborted;}
      return Response.json({data:{id:'fixture'}});
    };
    await client.call(write?update:get('get_invoices'),write?approved():{execution:'interactive'});assert.equal(didAbort,!write);
  }
});

test('read flags in body and query cannot trigger actions, approved writes preserve documented flags',async t=>{
  const original=globalThis.fetch;t.after(()=>{globalThis.fetch=original;});
  const requests:string[]=[];
  globalThis.fetch=async url=>{requests.push(String(url));return Response.json({data:{id:'fixture'}});};
  const client=run();
  for(const key of ['send_email','send.email','send email','send_email[]','paid','mark_paid','action','_method']){
    assert((await client.call(get('get_invoice_report'),{body:{[key]:true}})).isError);
    assert((await client.call(get('get_invoices'),{query:{[key]:true}})).isError);
  }
  assert((await client.call({...get('get_claim_license'),mutating:false},{query:{license_key:'fixture',product_id:'test'}})).isError);
  assert.equal(requests.length,0);
  assert.equal((await client.call(update,{...approved(),query:{send_email:true,paid:true}})).outcome,'confirmed');
  assert.match(requests.at(-1)!,/send_email=true&paid=true/);
  const bulk={...approved(),body:{ids:['fixture']},query:{action:'archive'}};
  assert.equal((await client.call(get('bulk_tags'),bulk)).outcome,'rejected_before_dispatch');
  const acknowledged=await client.call(get('bulk_tags'),{...bulk,acknowledgeMissingPrior:true});
  assert.equal(acknowledged.outcome,'confirmed');assert.equal(acknowledged.prior_state_captured,false);
  assert.match(requests.at(-1)!,/tags\/bulk\?action=archive/);
});
test('action captures the correct parent and PDF response bytes survive, truncated JSON stays unknown',async t=>{
  const original=globalThis.fetch;t.after(()=>{globalThis.fetch=original;});
  const pdf='%PDF-1.7\nfixture\n%%EOF\n';let prior:unknown, valid=true;
  const client=run({backupWriter:async record=>{prior=record.priorRecord;return 'saved';}});
  globalThis.fetch=async url=>{
    if (String(url).endsWith('/invoices/fixture'))return Response.json({data:{id:valid?'fixture':'other'}});
    return new Response(pdf,{headers:{'content-type':'application/pdf'}});
  };
  const download=()=>client.call(get('action_invoice'),{...approved(),pathParams:{id:'fixture',action:'download'}});
  const r=await download();assert.equal(r.outcome,'confirmed');assert.equal(r.prior_state_captured,true);
  assert.deepEqual(prior,{data:{id:'fixture'}});assert.equal(Buffer.from((r.result as {data:string}).data,'base64').toString(),pdf);
  valid=false;assert.equal((await download()).outcome,'rejected_before_dispatch');
  assert.equal((await client.call(get('client_statement'),{...approved(),acknowledgeMissingPrior:true})).outcome,'confirmed');
  for(const response of [new Response('{',{headers:{'content-type':'application/json'}}),new Response('%PDF-1.7',{headers:{'content-type':'application/pdf'}})]){
    globalThis.fetch=async()=>response;
    assert.equal((await client.call(get('client_statement'),{...approved(),acknowledgeMissingPrior:true})).outcome,'outcome_unknown');
  }
});
test('storage acknowledgement loss finishes only an owned reservation and preserves the distinction from a prior unknown attempt',async t=>{
  const original=globalThis.fetch;t.after(()=>{globalThis.fetch=original;});
  let writes=0;globalThis.fetch=async()=>{writes++;return Response.json({});};
  const store=memory(), request=approved(), spec=get('store_client');
  const client=run({receipts:{...store,save:async(record,phase)=>{const result=await store.save(record,phase);if(phase==='start')throw Error('lost');return result;}}});
  const result=await client.call(spec,request);assert.equal(result.attempt_dispatched,false);
  assert.equal(result.receipt_id,request.requestId);assert.equal(result.outcome,'rejected_before_dispatch');
  assert.equal((await client.receipt(spec,request.requestId))?.outcome,'rejected_before_dispatch');
  const offline=run({receipts:{...store,find:async()=>{throw Error('read failed');}}});
  const uncertain=await offline.call(spec,request);assert.equal(uncertain.attempt_dispatched,false);assert.equal(uncertain.outcome,'outcome_unknown');
  assert.equal(uncertain.receipt_status,'storage_unavailable');assert.equal(writes,0);
});
test('expired trace fails before interactive dispatch and leaves a background request unaffected',async t=>{
  const original=globalThis.fetch;t.after(()=>{globalThis.fetch=original;});let calls=0;
  globalThis.fetch=async()=>{calls++;return Response.json({data:[]});};
  const client=run({deadline:Date.now()-1});
  assert((await client.call(get('get_expenses'),{execution:'interactive'})).isError);assert.equal(calls,0);
  assert(!(await client.call(get('get_expenses'),{execution:'background'})).isError);assert.equal(calls,1);
});

test('every catalog route has a prior-state policy and rejects unsafe field names before dispatch',async t=>{
  const original=globalThis.fetch;t.after(()=>{globalThis.fetch=original;});let calls=0;
  globalThis.fetch=async()=>{calls++;throw Error('Unexpected dispatch');};
  const client=run(), counts={acknowledge:0,create:0,capture:0,read:0};
  for(const entry of loadIndex().endpoints){
    const spec=get(entry.slug), policy=priorPolicy(spec);counts[policy]++;
    assert.equal(policy==='read',!entry.mutating,entry.slug);
    const pathParams=Object.fromEntries(Array.from(spec.path.matchAll(/\{([^}]+)\}/g),m=>[m[1],'fixture']));
    const opts={...approved(),pathParams,acknowledgeMissingPrior:true};
    if(policy==='acknowledge'){
      const result=await client.call(spec,{...opts,acknowledgeMissingPrior:false});
      assert.equal(result.outcome,'rejected_before_dispatch',entry.slug);assert.match(result.error!,/acknowledgement/);
    }
    if(policy==='read'){
      for(const key of ['send[email','mark[paid','auto[bill','send_email[]','mark.paid','nested[send_email]','send email','send_email\0x']){
        assert((await client.call(spec,{pathParams,query:{[key]:true}})).isError);
        assert((await client.call(spec,{pathParams,body:{nested:[{[key]:true}]}})).isError);
      }
    }else{
      for(const key of ['_method','_method[0]','_method\0','.method','method['])
        assert.equal((await client.call(spec,{...opts,query:{[key]:'DELETE'}})).outcome,'rejected_before_dispatch');
    }
  }
  assert.equal(calls,0);
  assert.deepEqual(counts,{read:184,capture:73,create:46,acknowledge:76});
  for(const name of ['purge_client','merge_client','post_purge_company','post_purge_company_save_settings',
    'get_remove_account','store_refund','store_payment','self_update','post_start_migration','get_webcron','get_claim_license'])
    assert.equal(priorPolicy(get(name)),'acknowledge',name);
  assert.equal(priorPolicy({...get('store_client'),slug:'store_future'}),'acknowledge');
  assert(!invalidOverride({_method:'PUT'},true));assert(invalidOverride({_method:'DELETE'},true));
  assert(invalidOverride({nested:{_method:'PUT'}},true));assert(!invalidOverride({'field[child][]':1}));
});
test('PDF reads and bulk print preserve binary bytes and refuse partial or mislabeled files',async t=>{
  const original=globalThis.fetch;t.after(()=>{globalThis.fetch=original;});const client=run();
  const bytes=Buffer.from('%PDF-1.7\n%\xff\xf0\n%%EOF\n','latin1');
  for(const name of ['bulk_invoices','download_invoice_by_invitation','get_invoice_delivery_note','get_preview',
    'download_credit','download_quote','download_purchase_order','download_recurring_invoice','get_activity_historical_entity_pdf','get_preview_purchase_order']){
    const spec=get(name), pathParams=Object.fromEntries(Array.from(spec.path.matchAll(/\{([^}]+)\}/g),m=>[m[1],'fixture']));
    const opts=()=>spec.mutating?{...approved(),acknowledgeMissingPrior:true,body:{action:'bulk_print',ids:['fixture']}}:{pathParams};
    globalThis.fetch=async()=>new Response(bytes,{headers:{'content-type':'application/pdf; charset=binary'}});
    const r=await client.call(spec,opts());assert(!r.isError,name);
    assert.deepEqual(r.result,{content_type:'application/pdf',encoding:'base64',data:bytes.toString('base64')});
    for(const response of [new Response(bytes.subarray(0,10),{headers:{'content-type':'application/pdf'}}),
      new Response(bytes,{headers:{'content-type':'application/pdf'},status:206}),new Response(bytes)]){
      globalThis.fetch=async()=>response;
      const bad=await client.call(spec,opts());assert(bad.isError,name);if(spec.mutating)assert.equal(bad.outcome,'outcome_unknown');
    }
  }
});

test('only a literal false opts out of report email, and company deletion still verifies its partial backup',async t=>{
  const original=globalThis.fetch;t.after(()=>{globalThis.fetch=original;});
  const client=run(), calls:RequestInit[]=[];
  globalThis.fetch=async(_url,init)=>{calls.push(init!);return Response.json({data:{id:'fixture'}});};
  const report=get('get_invoice_report'), body={date_range:'all',report_keys:[],send_email:false};
  assert(!(await client.call(report,{body})).isError);assert.deepEqual(JSON.parse(String(calls[0].body)),body);
  for(const other of [{send_email:0},{send_email:'false'},{send_email:true},{'send.email':false},
    {nested:body},{...body,mark_paid:true},{...body,'send[email':true}])assert((await client.call(report,{body:other})).isError);
  assert((await client.call(report,{query:{send_email:false}})).isError);
  assert((await client.call(get('get_preview'),{body})).isError);
  const company=get('delete_company');
  assert.equal((await client.call(company,approved())).outcome,'rejected_before_dispatch');assert.equal(calls.length,1);
  const result=await client.call(company,{...approved(),acknowledgeMissingPrior:true});
  assert.equal(result.prior_state_captured,true);assert.deepEqual(calls.map(x=>x.method),['POST','GET','DELETE']);
});
