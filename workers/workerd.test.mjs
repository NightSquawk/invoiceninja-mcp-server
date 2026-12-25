import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdtemp, copyFile, readFile, writeFile, rm, mkdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createServer, request} from 'node:http';
import {setTimeout as delay} from 'node:timers/promises';
import {createRequire} from 'node:module';

// Exercise the real isolate and disk service. All network traffic terminates on loopback.
test('workerd retains the write and its disk receipt through a TCP reset', {timeout:20000},async t=>{
  const dir=await mkdtemp(join(tmpdir(),'invoice-loopback-'));
  t.after(()=>rm(dir,{force:true,recursive:true}));
  const token=crypto.randomUUID(), id=crypto.randomUUID();
  let received, finish, calls=0;
  const sent=new Promise(resolve=>{received=resolve;});
  const ready=new Promise(resolve=>{finish=resolve;});
  const origin=createServer(async(req,res)=>{
    assert.equal(req.method,'POST');assert.equal(req.url,'/api/v1/clients');
    for await(const _ of req) { /* drain */ }
    calls++;received();await ready;
    res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({data:{id:'mock'}}));
  });
  origin.listen(0,'127.0.0.1');await once(origin,'listening');
  t.after(()=>{finish();origin.closeAllConnections();origin.close();});
  const socket=createServer();socket.listen(0,'127.0.0.1');await once(socket,'listening');
  const port=socket.address().port;await new Promise(resolve=>socket.close(resolve));
  await mkdir(join(dir,'storage'));
  await copyFile(process.env.WORKER_TEST_BUNDLE,join(dir,'deployed.mjs'));
  await copyFile(new URL('./disk-entry.mjs',import.meta.url),join(dir,'entry.mjs'));
  await writeFile(join(dir,'config.capnp'),`using Workerd = import "/workerd/workerd.capnp";
  const config :Workerd.Config = (services = [
    (name="mcp",worker=(modules=[(name="entry.mjs",esModule=embed "entry.mjs"),(name="deployed.mjs",esModule=embed "deployed.mjs")],
      compatibilityDate="2026-11-11",globalOutbound="mock",bindings=[
        (name="INVOICENINJA_BASE_URL",text="https://invoice.test"),(name="INVOICENINJA_API_TOKEN",text="synthetic"),
        (name="INVOICENINJA_TIMEOUT_MS",text="5000"),(name="MCP_BEARER_TOKEN",text="${token}"),
        (name="FILES",service="files"),(name="LOCAL_BUCKET_BINDING",text="MCP_STORAGE"),(name="STORAGE_BUCKET_NAME",text="test-storage")])),
    (name="files",disk=(path="storage",writable=true)),
    (name="mock",external=(address="127.0.0.1:${origin.address().port}",http=()))],
    sockets=[(name="http",address="127.0.0.1:${port}",http=(),service="mcp")]);`);
  const workerd=createRequire(import.meta.url)('workerd').default;
  const processHandle=spawn(workerd,['serve','config.capnp'],{cwd:dir,stdio:['ignore','pipe','pipe']});
  let log='';processHandle.stderr.on('data',chunk=>{log+=chunk;});processHandle.stdout.resume();
  t.after(async()=>{if(processHandle.exitCode===null){processHandle.kill();await once(processHandle,'exit');}});
  const base=`http://127.0.0.1:${port}`;
  async function until(fn) {
    const start=Date.now();
    while (Date.now()-start<5000) {
      if (processHandle.exitCode!==null) throw Error('workerd startup failed '+log.replaceAll(token,'[fixture]').slice(0,400));
      if(await fn())return;
      await delay(30);
    }
    throw Error('workerd fixture deadline '+log.replaceAll(token,'[fixture]').slice(-420));
  }
  await until(()=>fetch(base+'/health').then(r=>r.ok,()=>false));
  const headers={'content-type':'application/json',accept:'application/json, text/event-stream',authorization:`Bearer ${token}`};
  const body=params=>JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'call_endpoint',arguments:{params}}});
  const args={endpoint_name:'store_client',request_id:id,body:{name:'fixture'},authorization_note:'Local disposable fixture',authorization_confirmed:true};
  const req=request(base+'/mcp',{method:'POST',headers});req.on('error',()=>{});req.end(body(args));
  let watchdog;
  try {await Promise.race([sent,new Promise((_,reject)=>{watchdog=setTimeout(()=>reject(Error('Mutation never reached fixture '+log.replaceAll(token,'[fixture]').slice(-500))),4000);})]);}
  finally {clearTimeout(watchdog);}
  req.socket.resetAndDestroy();await delay(100);finish();
  const call=async params=>{
    const r=await fetch(base+'/mcp',{method:'POST',headers,body:body(params)});assert.equal(r.status,200);return (await r.json()).result;
  };
  await until(async()=>{
    const result=await call({endpoint_name:args.endpoint_name,receipt_id:id});
    return JSON.parse(result.content[0].text).outcome==='confirmed';
  });
  const duplicate=await call(args);assert(duplicate.isError);assert.equal(calls,1);
  const saved=JSON.parse(duplicate.content[0].text);
  assert.equal(saved.outcome,'confirmed');assert.equal(saved.attempt_dispatched,false);
  const backup=JSON.parse(await readFile(join(dir,'storage',new URL(saved.backupPath).pathname),'utf8'));
  assert.equal(backup.slug,'store_client');assert(!log.includes('Local disposable fixture'));
});
