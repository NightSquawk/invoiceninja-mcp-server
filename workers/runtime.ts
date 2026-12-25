import { timingSafeEqual } from 'node:crypto';
import type { InvoiceNinjaRuntime } from '../src/clients/invoiceninja-client.js';

/** Bound collection validation before the shared Zod 3 schemas run remotely. */
export function boundedJson(text: string): unknown {
 const data: unknown = JSON.parse(text);
 const pending: Array<{ value: unknown; depth: number }> = [{ value: data, depth: 0 }];
 let nodes = 0;
 while (pending.length) {
  const { value, depth } = pending.pop()!;
  if (++nodes > 10000 || depth > 32) throw Error('Input structure limit exceeded');
  if (Array.isArray(value)) {
   if (value.length > 500) throw Error('Input collection limit exceeded');
   for (const item of value) pending.push({ value: item, depth: depth + 1 });
  } else if (value !== null && typeof value === 'object') {
   const values = Object.values(value);
   if (values.length > 1000) throw Error('Input object limit exceeded');
   for (const item of values) pending.push({ value: item, depth: depth + 1 });
  }
 }
 return data;
}

export async function limitedBody(body: ReadableStream<Uint8Array> | null, limit: number): Promise<Uint8Array> {
 if (!body) return new Uint8Array();
 const reader = body.getReader(); const chunks: Uint8Array[] = []; let size = 0;
 try { for (;;) { const { value, done } = await reader.read(); if (done) break; size += value.byteLength;
  if (size > limit) { await reader.cancel(); throw Error('Payload limit exceeded'); } chunks.push(value);
 }} finally { reader.releaseLock(); }
 const result = new Uint8Array(size); let offset = 0;
 for (const chunk of chunks) { result.set(chunk, offset); offset += chunk.byteLength; } return result;
}

export async function tokenMatches(request: Request, secret: string): Promise<boolean> {
 const actual = request.headers.get('Authorization') ?? '';
 if (!secret || secret.length < 32 || actual.length > 1024) return false;
 const encoder = new TextEncoder();
 const hashes = await Promise.all([crypto.subtle.digest('SHA-256', encoder.encode(actual)), crypto.subtle.digest('SHA-256', encoder.encode(`Bearer ${secret}`))]);
 return timingSafeEqual(new Uint8Array(hashes[0]), new Uint8Array(hashes[1]));
}

export function r2BackupWriter(bucket: R2Bucket, bucketName: string): InvoiceNinjaRuntime['backupWriter'] {
 return async record => {
  const createdAt = new Date().toISOString();
  const operation = String(record.slug ?? 'mutation').replace(/[^a-z0-9_-]/gi, '-').slice(0, 100);
  const key = `mutations/${createdAt.slice(0,10)}/${createdAt.replace(/[:.]/g, '-')}-${operation}-${crypto.randomUUID()}.json`;
  const object = await bucket.put(key, JSON.stringify({ created_at: createdAt, ...record }), { httpMetadata: { contentType: 'application/json' } });
  if (!object) throw Error('Durable mutation backup failed');
  const stored = await bucket.head(key);
  if (!stored || stored.etag !== object.etag) throw Error('Durable mutation backup verification failed');
  return `r2://${bucketName}/${key}`;
 };
}

import { receiptKey, type ReceiptStore, type Receipt } from '../src/clients/receipts.js';
export function bucketReceipts(bucket:R2Bucket,scope:string):ReceiptStore {
  return {
    async find(id) {
      for (const phase of ['finish','start'] as const) {
        const item=await bucket.get(`receipts/${receiptKey(scope,id,phase)}`);
        if (item) return JSON.parse(new TextDecoder().decode(await item.arrayBuffer())) as Receipt;
      }
      return null;
    },
    async save(record,phase) {
      const key=`receipts/${receiptKey(scope,record.receipt_id,phase)}`;
      const item=await bucket.put(key,JSON.stringify(record),{onlyIf:{etagDoesNotMatch:'*'},httpMetadata:{contentType:'application/json'}});
      if (!item) return false;
      if ((await bucket.head(key))?.etag!==item.etag) throw Error('Receipt verification failed');
      return true;
    },
  };
}
