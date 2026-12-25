import { changesState, summaryNames } from '../clients/policy.js';
import { responseKey, summarize } from './summary.js';
import { uuid } from '../clients/receipts.js';
import { z } from "zod";
import { ToolDefinition } from "@nightsquawktech/mcp-core/catalog";
import { loadEndpointSpec, loadIndex, suggestSlugs } from "../catalog/endpoint-spec.js";
import { getInvoiceNinjaClient } from "../clients/invoiceninja-client.js";

const schema = z.object({
  endpoint_name: z
    .string()
    .describe("The endpoint slug to call, e.g. 'get_invoices' or 'show_invoice'. See list_endpoints / describe_endpoint."),
  view: z.enum(['full','summary']).optional().describe('Full is the default. Summary selects IDs, status, dates, amounts and available currency for get_invoices, show_invoice or get_expenses.'),
  execution: z.enum(['interactive','background']).optional().describe('Interactive requests a short deadline for small, safe reads. Use background for long jobs.'),
  request_id: z.string().regex(uuid).optional().describe('Generate a fresh UUID v4 before a single approved mutation. A duplicate ID is refused.'),
  receipt_id: z.string().regex(uuid).optional().describe('Read a receipt using the same endpoint_name and receipt_id only. No dispatch.'),
  path_params: z
    .record(z.union([z.string(), z.number()]))
    .optional()
    .describe("Values for {placeholders} in the path, e.g. { id: 'D2J234DFA' }. Required ones must be present."),
  query: z
    .record(z.any())
    .optional()
    .describe(
      "Query-string parameters keyed by name from describe_endpoint, e.g. { include: 'client', per_page: 50, " +
        "status: 'active' }. Arrays are serialized as key[]=value."
    ),
  body: z
    .record(z.any())
    .optional()
    .describe("Request-body object for POST/PUT (keys from describe_endpoint's requestBody.fields)."),
  files: z
    .array(z.string())
    .optional()
    .describe(
      "File references to upload: local paths for stdio, staged r2://bucket/uploads/key URIs for the hosted server. For multipart endpoints (the upload_* endpoints, e.g. " +
        "upload_expense / upload_invoice_document to attach a receipt). Each is sent as documents[]."
    ),
  file_field: z
    .string()
    .optional()
    .describe("Override the multipart file field name (default 'documents[]')."),
  acknowledge_missing_prior: z.boolean().optional().describe('Explicit acknowledgement when describe_endpoint reports that prior state cannot be captured. Only after approval of this limitation.'),
  authorization_confirmed: z
    .boolean()
    .optional()
    .describe("REQUIRED true for mutating endpoints, including state-changing GETs. Confirms the user explicitly approved this change."),
  authorization_note: z
    .string()
    .optional()
    .describe("REQUIRED for mutating endpoints: a short note describing the user's explicit approval. Stored in the backup."),
});

function errorText(text: string) {
  return { content: [{ type: "text" as const, text }], isError: true };
}

/**
 * Executes one Invoice Ninja endpoint after validating against the catalog spec:
 * the endpoint must exist, required path parameters must be present, and any
 * mutating endpoint must carry authorization_confirmed=true + authorization_note
 * (a JSON backup is written before the call). Read-only GET endpoints run freely.
 */
export const callEndpointTool: ToolDefinition<typeof schema> = {
  name: "call_endpoint",
  description:
    "Call an Invoice Ninja API endpoint and return its response. Validates the endpoint name and " +
    "required path parameters against the catalog before calling. Mutating endpoints (including action and scheduler GETs) " +
    "require authorization_confirmed=true, an authorization_note and a new UUID v4 request_id when hosted. Backups precede execution. Operations without recoverable prior state may require acknowledge_missing_prior=true. See describe_endpoint. " +
    "For compact lists use params with endpoint_name get_invoices, view summary, query {per_page: 20, page: 1}. Use path_params.id for show_invoice. Use full for write decisions.",
  schema,
  handler: async ({ params }: any) => {
    const name: string = params?.endpoint_name;
    const spec = loadEndpointSpec(name);

    if (!spec) {
      const suggestions = suggestSlugs(name);
      const total = loadIndex().endpointCount;
      return errorText(
        `Unknown endpoint "${name}". ` +
          (suggestions.length ? `Did you mean: ${suggestions.join(", ")}? ` : "") +
          `Call list_endpoints to see all ${total} endpoints.`
      );
    }

    const isMutating = changesState(spec);
    const invoiceNinjaClient = getInvoiceNinjaClient();
    const reject = (error: string) => errorText(isMutating ? JSON.stringify({outcome:'rejected_before_dispatch',attempt_dispatched:false,receipt_id:params.request_id,error}) : error);
    if (params.receipt_id !== undefined) {
      if (!isMutating || Object.keys(params).length !== 2) return reject('Send only endpoint_name and receipt_id');
      try {
        const record = await invoiceNinjaClient.receipt(spec,params.receipt_id);
        if (record) return {content:[{type:'text' as const,text:JSON.stringify(record)}]};
      } catch {return errorText(JSON.stringify({outcome:'outcome_unknown',receipt_id:params.receipt_id,reason:'storage_unavailable'}));}
      return errorText(JSON.stringify({outcome:'outcome_unknown',receipt_id:params.receipt_id,reason:'not_found'}));
    }
    if (params.request_id !== undefined && !isMutating) return reject('request_id is for writes only');
    if (params.execution !== undefined && isMutating) return reject('execution is for reads only');
    const summary = params.view === 'summary';
    let key = 'data';
    if (summary) {
      if (isMutating || !summaryNames.has(spec.slug) || !invoiceNinjaClient.summariesEnabled || params.body || params.files || params.file_field)
        return reject('Summary is available for get_invoices, show_invoice and get_expenses reads only');
      try {key = responseKey(params.query?.index);} catch {return reject('Invalid summary index');}
    } else if (typeof params.query?.index === 'string' && params.query.index) key = params.query.index;

    // Required path parameters must be present.
    const pathParams: Record<string, string | number> = params?.path_params ?? {};
    const missingPath = spec.pathParameters
      .filter((p) => p.required)
      .map((p) => p.name)
      .filter((n) => {
        const v = pathParams[n];
        return v === undefined || v === null || (typeof v === "string" && v.trim() === "");
      });
    // Also catch placeholders in the path that have no provided value.
    const placeholders = [...spec.path.matchAll(/\{([^}]+)\}/g)].map((m) => m[1]);
    for (const ph of placeholders) {
      if (!(ph in pathParams) && !missingPath.includes(ph)) missingPath.push(ph);
    }
    if (missingPath.length > 0) {
      return reject(
        `Missing required path parameter(s) for "${spec.slug}": ${[...new Set(missingPath)].join(", ")}. ` +
          `Call describe_endpoint("${spec.slug}") for details.`
      );
    }

    // Enforce required query parameters (rare, but honored).
    const query: Record<string, unknown> = params?.query ?? {};
    const missingQuery = spec.queryParameters
      .filter((p) => p.required)
      .map((p) => p.name)
      .filter((n) => query[n] === undefined || query[n] === null || query[n] === "");
    if (missingQuery.length > 0) {
      return reject(
        `Missing required query parameter(s) for "${spec.slug}": ${missingQuery.join(", ")}. ` +
          `Call describe_endpoint("${spec.slug}") for details.`
      );
    }

    // Write guard for state-changing endpoints. Defense-in-depth: any {action} route
    // (email/mark_paid/archive/delete/clone/…) is treated as mutating even if the flag
    // were ever miscomputed, so destructive action GETs can never slip past unguarded.
    if (isMutating) {
      const confirmed = params?.authorization_confirmed === true;
      const note = (params?.authorization_note ?? "").toString().trim();
      if (!confirmed || !note) {
        return reject(
          `"${spec.slug}" is a ${spec.method} (mutating) endpoint and changes data. ` +
            `To proceed, re-call with authorization_confirmed=true and a non-empty authorization_note ` +
            `describing the user's explicit approval. A JSON backup is written before the call.`
        );
      }
    }

    if (isMutating && invoiceNinjaClient.requiresRequestId && !params.request_id)
      return reject('A new lowercase UUID v4 request_id is required for hosted mutations');

    // Multipart upload endpoints (upload_*) need local file(s); a JSON body never reaches them.
    const isMultipart = spec.requestBody?.contentType === "multipart/form-data";
    const files: string[] = Array.isArray(params?.files) ? params.files : [];
    if (files.length > 0 && !isMultipart) {
      return reject(
        `"${spec.slug}" does not accept file uploads (its body is ${spec.requestBody?.contentType ?? "JSON"}). ` +
          `Remove "files" or choose a multipart upload endpoint.`
      );
    }
    if (isMultipart && files.length === 0) {
      return reject(
        `"${spec.slug}" is a multipart upload endpoint — pass file path(s) via "files", ` +
          `e.g. files: ["C:/path/to/receipt.pdf"].`
      );
    }
    let readable: boolean[];
    try {readable = await Promise.all(files.map((file) => invoiceNinjaClient.fileExists(file)));}
    catch {return reject('Unable to verify staged files');}
    const missingFiles = files.filter((_file, i) => !readable[i]);
    if (missingFiles.length > 0) {
      return reject('Missing or invalid upload. Provide readable local paths for stdio or staged upload URIs for the hosted server.');
    }

    const response = await invoiceNinjaClient.call(spec, {
      pathParams,
      query,
      body: params?.body,
      files: files.length ? files : undefined,
      fileField: params?.file_field,
      authorizationNote: params?.authorization_note,
      authorizationConfirmed: params?.authorization_confirmed,
      acknowledgeMissingPrior: params.acknowledge_missing_prior,
      requestId: params.request_id,
      execution: params.execution ?? (summary ? 'interactive' : undefined),
    });

    const receipt = response.outcome ? {
      outcome:response.outcome,receipt_id:response.receipt_id,backupPath:response.backupPath,
      receipt_update_failed:response.receipt_update_failed,prior_state_captured:response.prior_state_captured,
      receipt_status:response.receipt_status,attempt_dispatched:response.attempt_dispatched,
    } : {};
    if (response.isError) {
      return errorText(response.outcome ? JSON.stringify({error:response.error,...receipt}) : `Error calling ${spec.slug}: ${response.error}`);
    }
    const data = response.result as Record<string,unknown> | null;
    const rows = data?.[key];
    const rowCount = Array.isArray(rows) ? rows.length : undefined;
    let payload;
    try { payload = summary ? summarize(name,data,key) : {response:response.result}; }
    catch { return errorText('Unable to verify summary fields. Use full view to inspect the response.'); }

    return {
      content: [
        {
          type: "text" as const,
          text: JSON.stringify({
            endpoint_name: spec.slug,
            method: spec.method,
            path: spec.path,
            ...(rowCount !== undefined ? { rowCount } : {}),
            ...receipt,
            ...payload,
          }),
        },
      ],
    };
  },
};
