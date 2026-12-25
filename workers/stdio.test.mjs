import test from 'node:test';import assert from 'node:assert/strict';import http from 'node:http';import fs from 'node:fs';import path from 'node:path';import os from 'node:os';
import {Client}from'@modelcontextprotocol/sdk/client/index.js';import {StdioClientTransport}from'@modelcontextprotocol/sdk/client/stdio.js';
test('existing stdio transport retains its catalog, write guard and local backups',async()=>{
 let requests=0;const upstream=http.createServer((req,res)=>{requests++;res.setHeader('Content-Type','application/json');res.end(JSON.stringify({data:{id:'stdio-fixture'}}));});await new Promise(resolve=>upstream.listen(0,'127.0.0.1',resolve));
 const receipts=fs.mkdtempSync(path.join(os.tmpdir(),'invoice-receipts-'));
 const transport=new StdioClientTransport({command:process.execPath,args:['dist/index.js'],env:{...process.env,INVOICENINJA_RECEIPT_DIR:receipts,INVOICENINJA_BASE_URL:`http://127.0.0.1:${upstream.address().port}`,INVOICENINJA_API_TOKEN:'fixture-only'},stderr:'pipe'});const client=new Client({name:'stdio-fixture',version:'1'});let backup;
 try{await client.connect(transport);assert.equal((await client.listTools()).tools.length,3);
 const list=await client.callTool({name:'list_endpoints',arguments:{params:{}}});assert.equal(JSON.parse(list.content[0].text).totalEndpoints,379);
 const refused=await client.callTool({name:'call_endpoint',arguments:{params:{endpoint_name:'store_client',body:{name:'fixture'}}}});assert(refused.isError);assert.equal(requests,0);
 const result=await client.callTool({name:'call_endpoint',arguments:{params:{endpoint_name:'store_client',body:{name:'fixture'},authorization_confirmed:true,authorization_note:'Disposable local fixture test'}}});assert(!result.isError);assert.equal(requests,1);backup=JSON.parse(result.content[0].text).backupPath;assert(fs.existsSync(backup));assert.equal(JSON.parse(fs.readFileSync(backup,'utf8')).slug,'store_client');
 }finally{await client.close();fs.rmSync(receipts,{recursive:true,force:true});await new Promise(resolve=>upstream.close(resolve));if(backup&&path.dirname(backup).startsWith(path.join(os.tmpdir(),'invoiceninja-mcp-')))fs.rmSync(path.dirname(backup),{recursive:true,force:true});}
});
