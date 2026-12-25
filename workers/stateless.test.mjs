import test from 'node:test';
import assert from 'node:assert/strict';
import { dirname } from 'node:path';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
const bundle=process.env.WORKER_TEST_BUNDLE;
const token='fixture-stateless-only-'+'x'.repeat(48);
test('stateless endpoint rejects SSE and SDK initialize/list works without reconnect churn',async()=>{
 const mf=new Miniflare(convertV4MiniflareOptions({modules:true,modulesRoot:dirname(bundle),scriptPath:bundle,compatibilityDate:'2026-11-11',compatibilityFlags:['nodejs_compat'],bindings:{MCP_BEARER_TOKEN:token,INVOICENINJA_BASE_URL:'https://fixture.test',INVOICENINJA_API_TOKEN:'fixture-only',INVOICENINJA_TIMEOUT_MS:'30000',STORAGE_BUCKET_NAME:'fixture-storage'},r2Buckets:['MCP_STORAGE'],outboundService:async()=>{throw Error('Protocol-only checks must not contact upstream');}}));
 const seen=[];const client=new Client({name:'stateless-fixture',version:'1'});
 try {
  for(const method of ['GET','POST','DELETE','HEAD','OPTIONS']){
   const denied=await mf.dispatchFetch('https://worker.test/mcp',{method});assert.equal(denied.status,401);await denied.body?.cancel();
   if(method!=='POST'){
    const response=await mf.dispatchFetch('https://worker.test/mcp',{method,headers:{Authorization:'Bearer '+token,Accept:'text/event-stream'}});
    assert.equal(response.status,405);assert.equal(response.headers.get('Allow'),'POST');assert(!response.headers.get('Content-Type')?.includes('event-stream'));await response.body?.cancel();
   }
  }
  const browser=await mf.dispatchFetch('https://worker.test/mcp',{headers:{Authorization:'Bearer '+token,Origin:'https://browser.test'}});assert.equal(browser.status,403);await browser.body?.cancel();
  const transport=new StreamableHTTPClientTransport(new URL('https://worker.test/mcp'),{requestInit:{headers:{Authorization:'Bearer '+token}},fetch:async(url,init)=>{seen.push(init?.method||'GET');return mf.dispatchFetch(String(url),init);}});
  await client.connect(transport);const tools=await client.listTools();assert(tools.tools.length>0);await new Promise(resolve=>setTimeout(resolve,50));
  assert(seen.filter(method=>method==='GET').length<=1,'an unsupported SSE connection must not be retried');
  assert(seen.filter(method=>method==='POST').length>=3);
 }finally{await client.close();await mf.dispose();}
});
