import type { EndpointSpec } from '../catalog/endpoint-spec.js';

export function changesState(spec: EndpointSpec): boolean {
  return spec.mutating || spec.slug === 'get_webcron' || /\{action\}|\/(claim_license|webcron|remove_account|refresh_accounts)\b/.test(spec.path);
}

export const summaryNames = new Set(['get_invoices','get_expenses','show_invoice']);
const safeQuery = new Set(['page','per_page','index','number','client_id','vendor_id','status','status_id','filter','updated_at','created_at','date','date_range','is_deleted','overdue','payable','sort']);
export function interactiveRead(spec: EndpointSpec, query: Record<string,unknown>, mode?: string) {
  if (mode !== 'interactive' || spec.method !== 'GET' || changesState(spec) || !summaryNames.has(spec.slug)) return false;
  if (query.per_page !== undefined && !/^(?:[1-9]\d?|100)$/.test(String(query.per_page))) return false;
  return Object.entries(query).every(([key,value]) => safeQuery.has(key) &&
    ['string','number','boolean'].includes(typeof value) && String(value).length <= 256);
}

const actionFields = new Set(['action','send_email','send_reminder','mark_sent','mark_paid','paid','auto_bill','email_invoice','send_invoice','send_quote','_method']);
// PHP normalizes top-level field names and parses bracket notation. Reject
// malformed names, including truncated brackets, before sending anything.
function forbiddenField(value: unknown, fields: Set<string>, allowMultipartPut = false): boolean {
  if (!value || typeof value !== 'object') return false;
  return Object.entries(value).some(([key, child]) => {
    if (allowMultipartPut && key === '_method' && child === 'PUT') return false;
    if (/[\x00-\x1f\x7f]/.test(key) || !/^[^\[\]]+(?:\[[^\[\]]*\])*$/.test(key)) return true;
    const segments = key.split(/[\[\]]/).map(s => s.trimStart().replace(/[. ]/g, '_').toLowerCase());
    return segments.some(field => fields.has(field)) || forbiddenField(child, fields);
  });
}
const methodOverride = new Set(['_method']);
export function hasAction(value: unknown, reportBody?: EndpointSpec) {
  // Only the literal JSON false on a report POST can explicitly opt out of email.
  // Query parameters are strings on the wire and never receive this exception.
  if (reportBody?.method === 'POST' && reportBody.category === 'reports' &&
      reportBody.path.startsWith('/api/v1/reports/') && !changesState(reportBody) &&
      value && typeof value === 'object' && !Array.isArray(value) &&
      Object.hasOwn(value,'send_email') && (value as Record<string,unknown>).send_email === false) {
    const {send_email: _omit, ...rest} = value as Record<string,unknown>;
    return forbiddenField(rest, actionFields);
  }
  return forbiddenField(value, actionFields);
}
export const invalidOverride = (value: unknown, allowMultipartPut = false) =>
  forbiddenField(value, methodOverride, allowMultipartPut);

// Positive list of creation and attachment operations. An unclassified change
// always needs an explicit acknowledgement. Refunds and payments can affect
// other records, even when their endpoint name starts with store_.
const creates = new Set([
  'create_task_scheduler', 'store_bank_integration', 'store_bank_transaction', 'store_bank_transaction_rule',
  'store_client', 'store_client_gateway_token', 'store_company', 'store_company_gateway', 'store_credit',
  'store_design', 'store_expense', 'store_expense_category', 'store_group_setting', 'store_invoice',
  'store_location', 'store_payment_term', 'store_product', 'store_project', 'store_purchase_order',
  'store_quote', 'store_recurring_expense', 'store_recurring_invoice', 'store_recurring_quote',
  'store_subscription', 'store_tag', 'store_task', 'store_task_status', 'store_token', 'store_user',
  'store_vendor', 'store_webhook',
]);
const attachments = new Set([
  'upload_client', 'upload_companies', 'upload_credits', 'upload_expense', 'upload_group_setting',
  'upload_invoice_document', 'upload_payment', 'upload_product', 'upload_project', 'upload_purchase_order',
  'upload_quote', 'upload_recurring_expense', 'upload_recurring_invoice', 'upload_task', 'upload_vendor',
]);
export function priorPolicy(spec: EndpointSpec) {
  if (!changesState(spec)) return 'read';
  if (spec.path.endsWith('/{id}/{action}') || spec.slug === 'detach_user' ||
      (['PUT', 'PATCH', 'DELETE'].includes(spec.method) && spec.path.endsWith('/{id}'))) return 'capture';
  if (spec.method === 'POST' && ((creates.has(spec.slug) && /^\/api\/v1\/\w+$/.test(spec.path)) ||
      (attachments.has(spec.slug) && spec.requestBody?.contentType === 'multipart/form-data' &&
       spec.path.endsWith('/{id}/upload')))) return 'create';
  return 'acknowledge';
}
export function requiresPriorAcknowledgement(spec: EndpointSpec) {
  return priorPolicy(spec) === 'acknowledge' || spec.slug === 'delete_company';
}

const pdfEndpoints = new Set([
  'client_statement', 'download_credit', 'download_invoice_by_invitation', 'download_purchase_order',
  'download_quote', 'download_recurring_invoice', 'get_activity_historical_entity_pdf',
  'get_invoice_delivery_note', 'get_preview', 'get_preview_purchase_order',
]);
export function supportsPdf(spec: EndpointSpec, action: unknown) {
  return pdfEndpoints.has(spec.slug) || (spec.path.endsWith('/{id}/{action}') &&
    (action === 'download' || action === 'delivery_note')) || (spec.slug === 'bulk_invoices' &&
    (action === 'bulk_print' || action === 'download'));
}
