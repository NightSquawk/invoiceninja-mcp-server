const common = ['id','number','status_id','date','currency_id','currency_code','currency',
  'updated_at','is_deleted','archived_at','amount','balance','paid_to_date','total_taxes','foreign_amount','exchange_rate'];
const invoice = [...common,'client_id','due_date'];
const expense = [...common,'vendor_id','invoice_id','payment_date','expense_currency_id','invoice_currency_id'];
const record = (v: unknown): v is Record<string,unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const scalar = (v: unknown) => v === null || ['string','number','boolean'].includes(typeof v);
export function responseKey(index: unknown): string {
  if (index === undefined || index === '') return 'data';
  if (typeof index !== 'string' || !/^[A-Za-z_][A-Za-z0-9_-]{0,99}$/.test(index) ||
    ['meta','links','pagination','total','count','__proto__','prototype','constructor'].includes(index)) throw Error('Invalid summary index');
  return index;
}

/** Build a fresh envelope so unrequested side-loaded relationships never leak into summary output. */
export function summarize(name: string, raw: unknown, key: string) {
  if (!record(raw) || !Object.hasOwn(raw,key)) throw Error('Missing summary data');
  const original = raw[key];
  if (name === 'show_invoice' ? !record(original) : !Array.isArray(original)) throw Error('Unexpected response shape');
  const fields = name === 'get_expenses' ? expense : invoice;
  let missing = 0;
  function project(row: unknown) {
    if (!record(row) || !['string','number'].includes(typeof row.id) || row.id === '') throw Error('Missing record ID');
    const selected: Record<string,unknown> = {};
    for (const field of fields) {
      if (!Object.hasOwn(row,field)) continue;
      if (scalar(row[field])) selected[field] = row[field];
      else if (field === 'currency' && record(row.currency)) {
        const currency = Object.fromEntries(Object.entries(row.currency).filter(([k,v]) => ['id','code','precision'].includes(k) && scalar(v)));
        if (currency.id || currency.code) selected.currency = currency;
      } else throw Error('Unexpected summary field');
    }
    if (!(selected.currency_id || selected.currency_code || selected.currency || selected.expense_currency_id)) missing++;
    return selected;
  }
  const response:Record<string,unknown> = {[key]:Array.isArray(original) ? original.map(project) : project(original)};
  if (record(raw.meta)) {
    // Invoice Ninja pagination may include nested cursor links.
    response.meta = Object.fromEntries(Object.entries(raw.meta).filter(([k,v]) => k === 'pagination' || k === 'links' || scalar(v)));
  }
  for (const field of ['links','pagination','total','count']) if (Object.hasOwn(raw,field)) response[field] = raw[field];
  return {view:'summary', currency_missing_count:missing, response};
}
