export interface ToolResponse<T> {
  result: T | null;
  isError: boolean;
  error: string | null;
  /** Present once a mutation backup is verified: path to the JSON backup written before the call. */
  backupPath?: string;
  receipt_id?: string;
  outcome?: 'rejected_before_dispatch' | 'confirmed' | 'failed_confirmed' | 'outcome_unknown';
  receipt_update_failed?: boolean;
  prior_state_captured?: boolean;
  attempt_dispatched?: boolean;
  receipt_status?: 'storage_unavailable' | 'unavailable' | 'not_found' | 'duplicate';
}
