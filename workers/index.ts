import { receiptScope, uuid } from '../src/clients/receipts.js';
import { observeMcpRequest } from './observability.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { registerAllEndpointTools } from '../src/helpers/register-endpoint-tools.js';
import { setCatalogStore, type EndpointIndex } from '../src/catalog/endpoint-spec.js';
import { InvoiceNinjaClient, withInvoiceNinjaClient } from '../src/clients/invoiceninja-client.js';
import catalog from './catalog.generated.json';
import { limitedBody, boundedJson, tokenMatches, r2BackupWriter, bucketReceipts } from './runtime.js';

setCatalogStore({
 index:()=>catalog.index as EndpointIndex,
 entry<E>(id:string,subdir='endpoints'):E|null { if(subdir!=='endpoints'||!/^[a-zA-Z0-9_-]+$/.test(id))return null; const entries:Record<string,unknown>=catalog.endpoints;return Object.hasOwn(entries,id)?structuredClone(entries[id]) as E:null; },
 has(id:string,subdir='endpoints'){return this.entry(id,subdir)!==null;},
});

export default {
 async fetch(request,env,ctx){
  return observeMcpRequest(request, env.MCP_BEARER_TOKEN, async audit => {
  const path=new URL(request.url).pathname;
  if(path==='/health'&&request.method==='GET')return Response.json({service:'invoiceninja-mcp',version:'0.1.0-workers.2',endpoints:catalog.index.endpointCount});
  if(path!=='/mcp')return new Response('Not found',{status:404});
  if(!await tokenMatches(request,env.MCP_BEARER_TOKEN))return new Response('Unauthorized',{status:401,headers:{'WWW-Authenticate':'Bearer'}});
  if(request.headers.has('Origin'))return new Response('Browser origin not allowed',{status:403});
  audit.authenticated();
  // Stateless JSON responses do not offer an SSE subscription or session deletion.
  if (request.method !== 'POST') return new Response('Method not allowed', {status:405,headers:{Allow:'POST'}});
  if(!env.INVOICENINJA_BASE_URL||!env.INVOICENINJA_API_TOKEN||!env.MCP_STORAGE)return new Response('Service not configured',{status:503});
  let mcpRequest:Request=request;let parsedBody:unknown;
  if(request.method==='POST'){
   let text:string;try{text=new TextDecoder().decode(await limitedBody(request.body,1024*1024));}catch{return new Response('Request too large',{status:413});}
   try{parsedBody=boundedJson(text);}catch{return new Response('Invalid or excessive request structure',{status:400});}
   audit.rpc(parsedBody);
   mcpRequest=new Request(request.url,{method:'POST',headers:request.headers,body:text});
  }
  const uploadKey=(reference:string):string|null=>{
   try{const u=new URL(reference);const key=decodeURIComponent(u.pathname.slice(1));if(u.protocol!=='r2:'||u.hostname!==env.STORAGE_BUCKET_NAME||u.search||u.hash||!key.startsWith('uploads/')||key.split('/').some(x=>x==='..'||x==='.')||key.endsWith('/'))return null;return key;}catch{return null;}
  };
  let uploadBytes=0;
  const meta=(parsedBody as {params?:{_meta?:Record<string,unknown>}} | null)?.params?._meta?.['mcp-read/trace'] as {id?:unknown;until?:number} | undefined;
  const valid=typeof meta?.id==='string' && uuid.test(meta.id) && Number.isSafeInteger(meta.until);
  const callId=valid ? meta!.id as string : crypto.randomUUID();
  audit.correlate(callId);
  const trace=(fields:Record<string,unknown>)=>{try {console.info(JSON.stringify({call_id:callId,...fields}));} catch {}};
  const start=performance.now();
  const client=new InvoiceNinjaClient({
   signal:request.signal,trace,deadline:valid?meta?.until:undefined,keepAlive:task=>ctx.waitUntil(task),
   summariesEnabled:env.MCP_SUMMARIES!=='false',interactiveEnabled:env.MCP_INTERACTIVE_READS!=='false',
   receipts:bucketReceipts(env.MCP_STORAGE,receiptScope(env.STORAGE_BUCKET_NAME,env.INVOICENINJA_BASE_URL)),
   principal:receiptScope(env.MCP_BEARER_TOKEN,env.INVOICENINJA_API_TOKEN),
   baseUrl:env.INVOICENINJA_BASE_URL,apiToken:env.INVOICENINJA_API_TOKEN,timeoutMs:Number(env.INVOICENINJA_TIMEOUT_MS),
   backupWriter:r2BackupWriter(env.MCP_STORAGE,env.STORAGE_BUCKET_NAME),
   fileExists:async reference=>{const key=uploadKey(reference);return key!==null&&Boolean(await env.MCP_STORAGE.head(key));},
   readUpload:async reference=>{const key=uploadKey(reference);if(!key)throw Error('Hosted uploads require a staged R2 upload URI');const object=await env.MCP_STORAGE.get(key);if(!object)throw Error('Staged upload not found');uploadBytes+=object.size;if(uploadBytes>20*1024*1024)throw Error('Hosted upload total exceeds 20 MiB');return {data:new Uint8Array(await object.arrayBuffer()),name:object.customMetadata?.filename||key.split('/').at(-1)!};},
  });
  const server=new McpServer({name:'Invoice Ninja MCP Server',version:'0.1.0-workers.2'});registerAllEndpointTools(server);
  const transport=new WebStandardStreamableHTTPServerTransport({sessionIdGenerator:undefined,enableJsonResponse:true});
  trace({phase:'service_start'});
  return withInvoiceNinjaClient(client,async()=>{
    try {await server.connect(transport);return await transport.handleRequest(mcpRequest,{parsedBody});}
    finally {trace({phase:'service_finish',elapsed_ms:Math.round(performance.now()-start)});ctx.waitUntil(server.close());}
  });
  });
 },
} satisfies ExportedHandler<Env>;
