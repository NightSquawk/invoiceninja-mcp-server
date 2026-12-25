import test from 'node:test';
import assert from 'node:assert/strict';
import { observeMcpRequest, rpcFields } from './observability.js';

test('only bounded self-reported MCP metadata is extracted, never arguments', () => {
 const fields = rpcFields({method:'initialize',params:{protocolVersion:'2025-11-25',clientInfo:{name:'Aperture server',version:'1.2.3',token:'SECRET_FIXTURE'}}});
 assert.deepEqual(fields,{rpc_method:'initialize',client_name:'Aperture server',client_version:'1.2.3',client_info_self_reported:true,protocol_requested:'2025-11-25'});
 for (const name of ['Bearer fixture-credential','sk-'+'x'.repeat(45),'x'.repeat(97),'invalid\nname','<script>','password:secret']) {
  assert.equal(rpcFields({method:'initialize',params:{clientInfo:{name,version:'1'}}}).client_name,undefined);
 }
 assert.deepEqual(rpcFields({method:'tools/call',params:{name:'list_endpoints',arguments:{secret:'SECRET_FIXTURE'}}}),{rpc_method:'tools/call',tool_name:'list_endpoints'});
 assert.deepEqual(rpcFields({method:'SECRET_FIXTURE',params:{}}),{rpc_method:'other'});
 assert.deepEqual(rpcFields([{method:'initialize'}]),{rpc_method:'other'});
});

test('audit protects secrets and uses request-local metadata with keyed source correlation', async () => {
 const lines: string[]=[]; const original=console.log; console.log=(line: unknown)=>{lines.push(JSON.stringify(line));};
 const secret='fixture-credential-'+'q'.repeat(48);
 const request=()=>new Request('https://worker.test/mcp?private=SECRET_FIXTURE',{method:'POST',headers:{authorization:'Bearer '+secret,'cf-connecting-ip':'192.0.2.44','user-agent':'Go-http-client/2.0','mcp-protocol-version':'2025-11-25','x-private':'SECRET_FIXTURE'},body:'SECRET_FIXTURE'});
 try {
  await Promise.all(['Aperture','Other client'].map(async name=>observeMcpRequest(request(),secret,async audit=>{audit.authenticated();audit.rpc({method:'initialize',params:{clientInfo:{name,version:'1'},private:'SECRET_FIXTURE'}});await Promise.resolve();return new Response('PRIVATE_RESULT',{status:200});})));
  await observeMcpRequest(request(),secret,async audit=>{audit.authenticated();audit.rpc({method:'tools/list'});return new Response(null,{status:200});});
  const records=lines.map(line=>JSON.parse(line));
  assert.deepEqual(records.slice(0,2).map(r=>r.client_name).sort(),['Aperture','Other client']);
  assert.equal(records[2].client_name,undefined); assert.equal(records[2].rpc_method,'tools/list');
  assert.match(records[0].source_id,/^[0-9a-f]{24}$/); assert.equal(records[0].source_id,records[2].source_id);
  assert(records.every(r=>r.status===200&&r.authenticated&&typeof r.duration_ms==='number'));
  assert(!lines.join('').includes(secret));assert(!lines.join('').includes('192.0.2.44'));assert(!lines.join('').includes('SECRET_FIXTURE'));assert(!lines.join('').includes('PRIVATE_RESULT'));
  await assert.rejects(observeMcpRequest(request(),secret,async()=>{throw Error('SECRET_FIXTURE');}));
  const failed=JSON.parse(lines.at(-1)!);assert.equal(failed.status,500);assert.equal(failed.authenticated,false);assert.equal(failed.source_id,undefined);assert(!lines.at(-1)!.includes('SECRET_FIXTURE'));
 } finally {console.log=original;}
});
