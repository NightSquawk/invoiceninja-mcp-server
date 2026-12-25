import app from './deployed.mjs';
// Single workerd isolate with a private disk service. Never expose the file binding to clients.
function objectURL(key) {
  const segments=key.split('/');
  if (!['mutations','uploads','receipts'].includes(segments[0]) || segments.some(s=>!s || s==='.' || s==='..' || /[\\\x00-\x1f]/.test(s))) throw Error('Invalid storage key');
  return new URL(segments.map(encodeURIComponent).join('/'),'http://files/');
}
async function hash(buffer) {
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',buffer)),n=>n.toString(16).padStart(2,'0')).join('');
}
// Serialize each reservation across concurrent requests in this isolate. A durable
// existence check also rejects earlier attempts after a process restart.
const reserving = new Set();
function bucket(files) {
  async function read(key) {
    const r=await files.fetch(objectURL(key));
    if (r.status===404) return null;
    if (!r.ok) throw Error('Storage read failed');
    const bytes=await r.arrayBuffer();
    return {etag:await hash(bytes),size:bytes.byteLength,arrayBuffer:async()=>bytes};
  }
  return {get:read,head:read,async put(key,text,options) {
    const exclusive=key.startsWith('receipts/');
    if (typeof text!=='string' || (exclusive ? options?.onlyIf?.etagDoesNotMatch!=='*' : !key.startsWith('mutations/'))) throw Error('Invalid backup');
    if (exclusive && reserving.has(key)) return null;
    if (exclusive) reserving.add(key);
    try {
      if (exclusive && await read(key)) return null;
      const bytes=new TextEncoder().encode(text);
      const digest=await hash(bytes);
      const r=await files.fetch(objectURL(key),{method:'PUT',body:bytes});
      if (!r.ok) throw Error('Storage write failed');
      await r.body?.cancel();
      return {etag:digest};
    } finally { if (exclusive) reserving.delete(key); }
  }};
}
export default {fetch(request,env,ctx){return app.fetch(request,{...env,[env.LOCAL_BUCKET_BINDING]:bucket(env.FILES)},ctx);}};
