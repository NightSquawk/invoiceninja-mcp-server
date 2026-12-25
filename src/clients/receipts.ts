import { createHash } from 'node:crypto';
import { mkdir, open, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export interface Receipt {
  principal?: string;
  reservation?: string;
  prior_state_captured?: boolean;
  receipt_id: string;
  endpoint_name: string;
  outcome: 'rejected_before_dispatch' | 'confirmed' | 'failed_confirmed' | 'outcome_unknown';
  backupPath: string;
  started_at: string;
  finished_at?: string;
}
export interface ReceiptStore {
  find(id: string): Promise<Receipt | null>;
  save(record: Receipt, phase:'start'|'finish'): Promise<boolean>;
}
export function receiptScope(...identifiers: string[]) {
  return createHash('sha256').update(JSON.stringify(identifiers)).digest('hex');
}
export function receiptKey(scope:string, id:string, phase:'start'|'finish') {
  if (!uuid.test(id) || !/^[0-9a-f]{64}$/.test(scope)) throw Error('Invalid receipt');
  return `${scope}-${id}.${phase}.json`;
}
export function localReceipts(scope:string): ReceiptStore {
  const dir = process.env.INVOICENINJA_RECEIPT_DIR || join(homedir(),'.local','state','invoiceninja-mcp','receipts');
  return {
    async find(id) {
      for (const phase of ['finish','start'] as const) {
        try {return JSON.parse(await readFile(join(dir,receiptKey(scope,id,phase)),'utf8')) as Receipt;}
        catch (error) {if ((error as NodeJS.ErrnoException).code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;}
      }
      return null;
    },
    async save(record,phase) {
      await mkdir(dir,{recursive:true,mode:0o700});
      const file = join(dir,receiptKey(scope,record.receipt_id,phase));
      try {
        const fd=await open(file,'wx',0o600);
        try {await fd.writeFile(JSON.stringify(record));await fd.sync();} finally {await fd.close();}
        if (process.platform !== 'win32') {
          const folder=await open(dir,'r');try {await folder.sync();} finally {await folder.close();}
        }
        return true;
      } catch(error) { if ((error as NodeJS.ErrnoException).code==='EEXIST') return false;throw error; }
    },
  };
}
