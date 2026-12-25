import test from 'node:test';import assert from 'node:assert/strict';
import { InvoiceNinjaClient,withInvoiceNinjaClient,getInvoiceNinjaClient } from '../src/clients/invoiceninja-client.js';
import { loadEndpointSpec } from '../src/catalog/endpoint-spec.js';
import { r2BackupWriter,boundedJson } from './runtime.js';
for(const failure of ['put','head'])test(`backup ${failure} failure blocks a mutation`,async()=>{
 const original=globalThis.fetch;let calls=0;globalThis.fetch=async()=>{calls++;return Response.json({});};
 const storage={put:async()=>{if(failure==='put')throw Error('Fixture storage failure');return {etag:'one'};},head:async()=>null};
 const client=new InvoiceNinjaClient({baseUrl:'https://invoice.test',apiToken:'fixture',receipts:{find:async()=>null,save:async()=>{throw Error('unexpected storage');}},backupWriter:r2BackupWriter(storage as unknown as R2Bucket,'fixture'),fileExists:async()=>false,readUpload:async()=>{throw Error('unused');}});
 try{const r=await client.call(loadEndpointSpec('store_client')!,{body:{name:'fixture'},requestId:crypto.randomUUID(),authorizationConfirmed:true,authorizationNote:'Disposable fixture only'});assert(r.isError);assert.equal(calls,0);}finally{globalThis.fetch=original;}
});
test('request-scoped clients retain separate account credentials',async()=>{
 const original=globalThis.fetch;globalThis.fetch=async(_url,init)=>Response.json({data:{token:(init!.headers as Record<string,string>)['X-Api-Token']}});
 const make=(apiToken:string)=>new InvoiceNinjaClient({baseUrl:'https://invoice.test',apiToken,backupWriter:async()=>'',fileExists:async()=>false,readUpload:async()=>{throw Error('unused');}});
 try{
  const first=withInvoiceNinjaClient(make('fixture-one'),async()=>{await new Promise(resolve=>setTimeout(resolve,10));return getInvoiceNinjaClient().call(loadEndpointSpec('get_clients')!);});
  const second=withInvoiceNinjaClient(make('fixture-two'),()=>getInvoiceNinjaClient().call(loadEndpointSpec('get_clients')!));
  const result=await Promise.all([first,second]);assert.deepEqual(result.map(r=>(r.result as {data:{token:string}}).data.token),['fixture-one','fixture-two']);
 }finally{globalThis.fetch=original;}
});
test('oversized collections are rejected before shared schema validation',()=>{assert.throws(()=>boundedJson(JSON.stringify({files:Array(501).fill('x')})));assert.deepEqual(boundedJson('{"params":{}}'),{params:{}});});
