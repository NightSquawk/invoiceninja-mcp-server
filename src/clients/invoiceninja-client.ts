import { Buffer } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import { changesState, interactiveRead, hasAction, invalidOverride, priorPolicy, requiresPriorAcknowledgement, supportsPdf } from './policy.js';
import { localReceipts, receiptScope, uuid, type Receipt, type ReceiptStore } from './receipts.js';
import { mkdtempSync, writeFileSync, existsSync } from "node:fs";
import { AsyncLocalStorage } from "node:async_hooks";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { formatError } from "@nightsquawktech/mcp-core/catalog";
import { ToolResponse } from "../types/tool-response.js";
import type { EndpointSpec } from "../catalog/endpoint-spec.js";

const DEFAULT_TIMEOUT_MS = 30_000;

export interface InvoiceNinjaRuntime {
  baseUrl: string;
  apiToken: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  receipts?: ReceiptStore;
  principal?: string;
  keepAlive?: (task:Promise<unknown>) => void;
  deadline?: number;
  trace?: (fields:Record<string,number|string|boolean|undefined>) => void;
  summariesEnabled?: boolean;
  interactiveEnabled?: boolean;
  backupWriter: (record: Record<string, unknown>) => Promise<string>;
  fileExists: (reference: string) => Promise<boolean>;
  readUpload: (reference: string) => Promise<{ data: Uint8Array<ArrayBuffer>; name: string }>;
}
const requestClients = new AsyncLocalStorage<InvoiceNinjaClient>();
export function withInvoiceNinjaClient<T>(client: InvoiceNinjaClient, action: () => T): T { return requestClients.run(client, action); }
export function getInvoiceNinjaClient(): InvoiceNinjaClient { return requestClients.getStore() ?? invoiceNinjaClient; }

export interface CallOptions {
  pathParams?: Record<string, string | number>;
  query?: Record<string, unknown>;
  body?: Record<string, unknown>;
  /** Set for mutating calls — a JSON backup is written before execution. */
  authorizationNote?: string;
  authorizationConfirmed?: boolean;
  acknowledgeMissingPrior?: boolean;
  requestId?: string;
  execution?: 'interactive' | 'background';
  /** Local file paths to upload for multipart endpoints (sent under `fileField`). */
  files?: string[];
  /** Multipart form field name for uploaded files (default "documents[]"). */
  fileField?: string;
}

/**
 * Thin Invoice Ninja v5 REST client. One generic `call()` drives every endpoint
 * in the catalog (the catalog spec supplies method + path + which params exist),
 * so the MCP layer never hard-codes routes.
 *
 * v5 specifics vs. the AppFolio client this is modeled on:
 *   - Auth is the `X-Api-Token` header, not HTTP Basic.
 *   - Full CRUD (GET/POST/PUT/DELETE), not just report POSTs.
 *   - Record IDs are hashed strings; list pagination lives in `meta.pagination`.
 */
export class InvoiceNinjaClient {
  constructor(private readonly runtime?: InvoiceNinjaRuntime) {}
  get requiresRequestId() {return Boolean(this.runtime);}
  get summariesEnabled() { return this.runtime?.summariesEnabled !== false; }
  private store(): ReceiptStore {
    if (this.runtime && !this.runtime.receipts) throw Error('Receipt storage unavailable');
    return this.runtime?.receipts ?? localReceipts(receiptScope(this.baseUrl!));
  }
  async receipt(spec: EndpointSpec, id: string): Promise<Receipt | null> {
    this.ensureInitialized();
    if (!uuid.test(id) || !changesState(spec)) return null;
    const found = await this.store().find(id);
    if (!found) return null;
    if (found.endpoint_name !== spec.slug || found.receipt_id !== id || found.principal !== this.principal()) throw Error('Receipt unavailable');
    const {principal:_, reservation:__, ...receipt}=found;
    return receipt;
  }
  private principal() {
    return this.runtime?.principal ?? receiptScope(this.apiToken!);
  }
  async fileExists(reference: string): Promise<boolean> {
    return this.runtime ? this.runtime.fileExists(reference) : existsSync(reference);
  }
  private baseUrl: string | null = null;
  private apiToken: string | null = null;
  private timeoutMs = DEFAULT_TIMEOUT_MS;
  private initialized = false;

  /** Lazily read env on first call so import-time issues don't crash startup. */
  private ensureInitialized(): void {
    if (this.initialized) return;
    const baseUrl = this.runtime?.baseUrl ?? process.env.INVOICENINJA_BASE_URL;
    const apiToken = this.runtime?.apiToken ?? process.env.INVOICENINJA_API_TOKEN;
    const timeoutRaw = this.runtime?.timeoutMs?.toString() ?? process.env.INVOICENINJA_TIMEOUT_MS;

    const missing: string[] = [];
    if (!baseUrl) missing.push("INVOICENINJA_BASE_URL");
    if (!apiToken) missing.push("INVOICENINJA_API_TOKEN");
    if (missing.length > 0) {
      throw new Error(`Missing required environment variables: ${missing.join(", ")}`);
    }

    this.baseUrl = baseUrl!.replace(/\/+$/, "");
    if (this.runtime) {
      const url = new URL(this.baseUrl);
      if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) throw new Error("Invalid upstream URL");
    }
    this.apiToken = apiToken!;
    if (timeoutRaw) {
      const t = Number.parseInt(timeoutRaw, 10);
      if (Number.isFinite(t) && t >= 1_000) this.timeoutMs = t;
    }
    this.initialized = true;
  }

  /** Substitute {placeholders} in the path template from pathParams. */
  private buildPath(spec: EndpointSpec, pathParams: Record<string, string | number>): string {
    return spec.path.replace(/\{([^}]+)\}/g, (_m, key) => {
      const v = pathParams[key];
      if (v === undefined || v === null || v === "") {
        throw new Error(`Missing path parameter "${key}" for ${spec.slug}`);
      }
      if (['.', '..'].includes(String(v)) || /[\\/\x00-\x1f]/.test(String(v))) throw Error('Invalid path parameter');
      return encodeURIComponent(String(v));
    });
  }

  private buildQuery(query: Record<string, unknown>): string {
    const usp = new URLSearchParams();
    for (const [k, v] of Object.entries(query)) {
      if (v === undefined || v === null || v === "") continue;
      if (Array.isArray(v)) {
        for (const item of v) usp.append(`${k}[]`, String(item));
      } else {
        usp.append(k, String(v));
      }
    }
    const s = usp.toString();
    return s ? `?${s}` : "";
  }

  /** Write a pre-mutation backup of the request (+ optional prior record). */
  private async writeBackup(spec: EndpointSpec, opts: CallOptions, prior: unknown): Promise<string> {
    if (this.runtime) return this.runtime.backupWriter({ slug: spec.slug, method: spec.method, path: spec.path, pathParams: opts.pathParams ?? {}, query: opts.query ?? {}, body: opts.body ?? {}, authorizationNote: opts.authorizationNote ?? null, acknowledgedMissingPrior: opts.acknowledgeMissingPrior===true, priorRecord: prior ?? null, files: opts.files ?? [] });
    const dir = mkdtempSync(join(tmpdir(), "invoiceninja-mcp-"));
    const file = join(dir, `${spec.slug}.json`);
    writeFileSync(
      file,
      JSON.stringify(
        {
          slug: spec.slug,
          method: spec.method,
          path: spec.path,
          pathParams: opts.pathParams ?? {},
          query: opts.query ?? {},
          body: opts.body ?? {},
          authorizationNote: opts.authorizationNote ?? null,
          acknowledgedMissingPrior: opts.acknowledgeMissingPrior===true,
          priorRecord: prior ?? null,
        },
        null,
        2
      )
    );
    return file;
  }

  private async fetchJson(
    url: string,
    init: RequestInit,
    interactive = false,
    mutation = false,
    expectPdf = false
  ): Promise<{ ok: boolean; status: number; data: unknown; text: string; retryAfter?: string }> {
    const controller = new AbortController();
    const source = mutation ? undefined : this.runtime?.signal;
    const remaining=interactive && this.runtime?.deadline ? this.runtime.deadline-Date.now()-1000 : Infinity;
    if (remaining <= 0) throw new DOMException('Read deadline expired','AbortError');
    const cancel = () => controller.abort();
    if (source?.aborted) cancel();
    source?.addEventListener('abort',cancel,{once:true});
    let timedOut=false;
    const timer = setTimeout(()=>{timedOut=true;cancel();}, interactive ? Math.min(this.timeoutMs,20_000,remaining) : this.timeoutMs);
    const start = performance.now();
    let status:number|undefined, headersMs:number|undefined, bytes=0;
    const trace=this.runtime?.trace;
    trace?.({phase:'upstream_start',interactive,mutation});
    try {
      const res = await fetch(url, { ...init, redirect: 'manual', signal: controller.signal });
      status=res.status; headersMs=Math.round(performance.now()-start);
      let text: string;
      const pdf = expectPdf && res.ok && /^application\/pdf(?:;|$)/i.test(res.headers.get('content-type') ?? '');
      let file: Uint8Array | undefined;
      if (this.runtime) {
        const reader = res.body?.getReader(); const chunks: Uint8Array[] = []; let size = 0;
        if (reader) try { for (;;) { const { value, done } = await reader.read(); if (done) break; size += value.byteLength; if (size > 20 * 1024 * 1024) { await reader.cancel(); throw new Error("Response exceeds hosted MCP limit"); } chunks.push(value); } } finally { reader.releaseLock(); }
        file = new Uint8Array(size); let offset = 0; for (const chunk of chunks) { file.set(chunk, offset); offset += chunk.byteLength; }
        text = pdf ? '' : new TextDecoder().decode(file);
      } else if (pdf) {file=new Uint8Array(await res.arrayBuffer());text='';}
      else text = await res.text();
      bytes = file?.byteLength ?? new TextEncoder().encode(text).byteLength;
      if (pdf && res.status !== 200) throw Error('Incomplete PDF');
      if (pdf && file) {
        const buffer=Buffer.from(file);
        if (!buffer.subarray(0,5).equals(Buffer.from('%PDF-')) || !/%%EOF\s*$/.test(buffer.subarray(-1024).toString('latin1'))) throw Error('Incomplete PDF');
        return {ok:true,status:res.status,data:{content_type:'application/pdf',encoding:'base64',data:buffer.toString('base64')},text:''};
      }
      if (expectPdf && res.ok && text.startsWith('%PDF-')) throw Error('Unexpected PDF content type');
      if (mutation && res.ok && ((!text && ![204,205].includes(res.status)) || res.status===202)) throw Error('Unconfirmed write');
      let data: unknown = null;
      if (text) {
        try {
          data = JSON.parse(text);
        } catch {
          if (mutation && res.ok) throw Error('Invalid mutation response');
          data = text;
        }
      }
      if (this.runtime && !res.ok) {
        const after = res.headers.get('retry-after');
        return {ok:false,status:res.status,data:{error:'Upstream request refused'},text:'',
          ...(res.status===429 && after && /^\d{1,6}$/.test(after) ? {retryAfter:after} : {})};
      }
      return { ok: res.ok, status: res.status, data, text };
    } finally {
      clearTimeout(timer);
      source?.removeEventListener('abort',cancel);
      trace?.({phase:'upstream_finish',status,bytes,headers_ms:headersMs,elapsed_ms:Math.round(performance.now()-start),aborted:controller.signal.aborted,timed_out:timedOut});
    }
  }

  /**
   * Standard headers. For multipart uploads, omit Content-Type so fetch sets the
   * multipart/form-data boundary (with its random delimiter) itself.
   */
  private headers(multipart = false): Record<string, string> {
    const h: Record<string, string> = {
      "X-Api-Token": this.apiToken!,
      "X-Requested-With": "XMLHttpRequest",
      Accept: "application/json",
    };
    if (!multipart) h["Content-Type"] = "application/json";
    return h;
  }

  /**
   * Execute one catalog endpoint. The caller has already validated params against
   * the spec; this performs path substitution, the HTTP call, and (for mutating
   * endpoints) a pre-call backup.
   */
  async call(spec: EndpointSpec, opts: CallOptions = {}): Promise<ToolResponse<unknown>> {
    const task = this.perform(spec,opts);
    if (changesState(spec) && opts.authorizationConfirmed === true && opts.authorizationNote?.trim()) this.runtime?.keepAlive?.(task);
    return task;
  }

  private async perform(spec: EndpointSpec, opts: CallOptions): Promise<ToolResponse<unknown>> {
    const mutation = changesState(spec);
    let backupPath: string | undefined, record: Receipt | undefined, dispatched = false;
    const finish = async (outcome: Receipt['outcome']) => {
      if (!record) return {};
      record = {...record,outcome,finished_at:new Date().toISOString()};
      let saved = false;
      try {saved = await this.store().save(record,'finish');} catch { /* Retain the durable unknown record. */ }
      return {receipt_id:record.receipt_id,outcome,prior_state_captured:record.prior_state_captured,attempt_dispatched:dispatched,...(!saved ? {receipt_update_failed:true} : {})};
    };
    try {
      this.ensureInitialized();
      if (mutation && (opts.authorizationConfirmed !== true || !opts.authorizationNote?.trim())) throw Error('Explicit authorization required');
      if (mutation && this.requiresRequestId && !opts.requestId) throw Error('Missing request ID');
      if (opts.requestId !== undefined && (!mutation || !uuid.test(opts.requestId))) throw Error('Invalid request ID');
      if (!mutation && (hasAction(opts.query) || hasAction(opts.body, spec)))
        return {result:null,isError:true,error:'Action parameters are not allowed on read endpoints'};
      if (mutation && requiresPriorAcknowledgement(spec) && opts.acknowledgeMissingPrior !== true)
        return {result:null,isError:true,error:'Complete prior state cannot be captured. Explicit acknowledgement is required.',outcome:'rejected_before_dispatch',attempt_dispatched:false,receipt_id:opts.requestId};
      const path = this.buildPath(spec, opts.pathParams ?? {});
      const query = this.buildQuery(opts.query ?? {});
      const url = `${this.baseUrl}${path}${query}`;
      const interactive = this.runtime?.interactiveEnabled !== false && !opts.files && !opts.body && interactiveRead(spec,opts.query??{},opts.execution);
      if (mutation && opts.requestId) {
        let previous;
        try {previous=await this.receipt(spec,opts.requestId);} catch {
          return {result:null,isError:true,error:'This attempt did not dispatch. Reconciliation unavailable. Check the original record.',
            outcome:'outcome_unknown',attempt_dispatched:false,receipt_status:'storage_unavailable',receipt_id:opts.requestId};
        }
        if (previous) return {result:null,isError:true,error:'Duplicate request refused. Reconcile the existing receipt.',
          outcome:previous.outcome,attempt_dispatched:false,receipt_status:'duplicate',backupPath:previous.backupPath,receipt_id:previous.receipt_id};
      }
      const isMultipart = spec.requestBody?.contentType === "multipart/form-data";
      if (invalidOverride(opts.query) || invalidOverride(opts.body, isMultipart)) throw Error('Invalid parameter name or method override');
      const init: RequestInit = { method: spec.method, headers: this.headers(isMultipart) };
      if (isMultipart) {
        // Invoice Ninja registers the upload routes as PUT but expects clients to POST with a
        // `_method=PUT` form field (Laravel method spoofing) — a JSON body 404s with
        // "Method not supported for this route". Build multipart/form-data instead.
        const form = new FormData();
        const body = (opts.body ?? {}) as Record<string, unknown>;
        const wantsSpoof = (spec.requestBody?.fields ?? []).some((f) => f.name === "_method");
        if (body._method !== undefined && (!wantsSpoof || body._method !== 'PUT')) throw Error('Invalid method override');
        if (body._method !== undefined && body._method !== null) {
          form.append("_method", String(body._method));
        } else if (wantsSpoof) {
          form.append("_method", "PUT");
        }
        // Pass through any extra scalar body fields (e.g. an import's `import_type`).
        for (const [k, v] of Object.entries(body)) {
          if (k === "_method" || v === undefined || v === null || typeof v === "object") continue;
          form.append(k, String(v));
        }
        const fileField = opts.fileField ?? "documents[]";
        if (!/^[a-zA-Z][a-zA-Z0-9_]{0,80}(?:\[\])?$/.test(fileField)) throw Error('Invalid upload field');
        for (const p of opts.files ?? []) {
          const upload = this.runtime ? await this.runtime.readUpload(p) : { data: await readFile(p), name: basename(p) };
          // The filename (3rd arg) is mandatory — without it the part has no filename and
          // Laravel won't register it as an uploaded file even though routing succeeds.
          form.append(fileField, new Blob([upload.data]), upload.name);
        }
        init.body = form as unknown as BodyInit;
      } else if (spec.method !== "GET" && spec.method !== "DELETE" && opts.body) {
        init.body = JSON.stringify(opts.body);
      }

      if (mutation) {
        let prior: unknown = null;
        const action = spec.path.endsWith('/{id}/{action}');
        const detach = spec.slug === 'detach_user';
        if (priorPolicy(spec) === 'capture') {
          const id = detach ? opts.pathParams?.user : opts.pathParams?.id;
          if ((!action && !detach && !spec.path.endsWith('/{id}')) || id == null) throw Error('No safe prior-record route');
          const priorPath=action || detach ? path.slice(0,path.lastIndexOf('/')) : path;
          const before = await this.fetchJson(`${this.baseUrl}${priorPath}`, {method:'GET',headers:this.headers()});
          const entity = (before.data as {data?:{id?:unknown}} | null)?.data;
          if (!before.ok || !entity || Array.isArray(entity) || !['string','number'].includes(typeof entity.id) || String(entity.id)!==String(id))
            throw Error('Could not verify the current record');
          prior = before.data;
        }
        backupPath = await this.writeBackup(spec, opts, prior);
        if (!backupPath || this.runtime?.signal?.aborted) throw Error('Pre-dispatch check failed');
        record = {principal:this.principal(),reservation:randomUUID(),prior_state_captured:prior!==null,receipt_id:opts.requestId ?? randomUUID(),endpoint_name:spec.slug,backupPath,
          started_at:new Date().toISOString(),outcome:'outcome_unknown'};
        try {
          if (!await this.store().save(record,'start')) return {result:null,isError:true,error:'Duplicate request. Reconcile before resubmitting.',
            attempt_dispatched:false,receipt_status:'duplicate',outcome:'outcome_unknown',receipt_id:record.receipt_id};
        } catch {
          // Verify ownership before completing a reservation whose acknowledgement was lost.
          let own=false;
          try {own=(await this.store().find(record.receipt_id))?.reservation===record.reservation;} catch { /* Preserve uncertainty. */ }
          const state=own ? await finish('rejected_before_dispatch') : {outcome:'rejected_before_dispatch' as const,receipt_id:record.receipt_id};
          return {result:null,isError:true,error:'Receipt storage failure. This attempt did not dispatch.',backupPath,
            attempt_dispatched:false,receipt_status:'storage_unavailable',...state};
        }
      }
      dispatched = true;
      const res = await this.fetchJson(url, init, interactive, mutation, supportsPdf(spec, opts.pathParams?.action ?? opts.body?.action ?? opts.query?.action));
      if (!res.ok) {
        const known = [400,401,403,404,405,413,415,422].includes(res.status);
        const error = `HTTP ${res.status}: ${typeof res.data === 'string' ? res.data : JSON.stringify(res.data)}` +
          (res.retryAfter ? `. Retry after ${res.retryAfter} seconds` : '');
        return {result:null,isError:true,error,backupPath,...await finish(known?'failed_confirmed':'outcome_unknown')};
      }
      return {result:res.data,isError:false,error:null,backupPath,...await finish('confirmed')};
    } catch (error) {
      if (mutation && dispatched) return {result:null,isError:true,backupPath,
        error:'Write outcome unknown. Reconcile before any resubmission.',...await finish('outcome_unknown')};
      const reason = (error as Error).name === 'AbortError' ? 'Request cancelled or timed out' :
        !this.runtime ? formatError(error) : mutation ? 'Approval, prior record, backup or receipt verification failed. Nothing sent.' : 'Upstream read failed';
      return {result:null,isError:true,error:reason,backupPath,...(mutation ? {outcome:'rejected_before_dispatch' as const,receipt_id:opts.requestId,attempt_dispatched:false} : {})};
    }
  }
}

export const invoiceNinjaClient = new InvoiceNinjaClient();
