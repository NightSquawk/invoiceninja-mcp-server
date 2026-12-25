# Hosted Invoice Ninja MCP

`npm ci` and `npm test` regenerate the catalog and types, check both transports,
bundle the worker locally and run isolated fixtures. `npx wrangler deploy -c
workers/wrangler.jsonc --dry-run --outdir "$PWD/dist/worker"` builds a release locally.
Keep credentials and production configuration outside the repository. Use a
separate service bearer of at least 32 characters and a private storage binding
per account. The worker expects the three secret bindings and storage listed in
`wrangler.jsonc`. Use HTTPS for the API origin. Never expose the storage service.

## Smaller reads

Example `call_endpoint` arguments for a small invoice list follow.

```json
{"params":{"endpoint_name":"get_invoices","query":{"per_page":20,"page":1},"view":"summary"}}
```

Choose `get_expenses` for expense lists or `show_invoice` with `path_params.id`
for a single invoice. `query.index` renames the response collection when supported.
Summary retains available identifiers, status, dates, monetary and currency fields.
`currency_missing_count` indicates how many rows have no direct currency context.
Never infer a currency or sum unlike currencies. Summary drops line items, notes,
files and side-loaded relationships. Use `full` for detailed or approval work.

Summary defaults to `execution: "interactive"`. Bounded, allowlisted interactive
reads use at most 20 seconds upstream. Full reads retain the configured timeout
unless selected for interactive execution. `execution: "background"` retains
the normal budget. Set `MCP_SUMMARIES` or `MCP_INTERACTIVE_READS` to `"false"`
to turn the corresponding feature off. The service does not retry requests.

## Receipts and storage

Retain a fresh lowercase UUID v4 as `request_id` before every approved hosted
mutation. Approval and a note are also required. With the same `endpoint_name`
and only `receipt_id` set to that UUID, the caller can read a receipt without a
second dispatch. The backup reference is available for an authorized lookup.
A receipt starts as `outcome_unknown`. A verified terminal result is recorded
separately. A missing or uncertain result requires independent reconciliation.
Keep both backups and receipts private and durable. After credential rotation,
prior receipts require operator reconciliation. Do not recycle request IDs.

The disk-service wrapper `disk-entry.mjs` expects the bundle as `deployed.mjs`,
a private `FILES` service, and `LOCAL_BUCKET_BINDING` set to `MCP_STORAGE`.
Use one workerd isolate per storage directory. A single-isolate reservation lock
and persistent file checks prevent concurrent replays. Use native conditional
object creation for replicated deployments. Limit staged uploads to `uploads/`.
The service writes verified backups under `mutations/` and immutable receipts
under `receipts/`. Retain the same storage across releases and rollbacks.

The stdio transport accepts a caller-supplied `request_id` for recovery and
continues to generate an ID if omitted. Set `INVOICENINJA_RECEIPT_DIR` for
private receipt storage. Backups in the desktop temporary directory are subject
to local cleanup and should be retained separately when required.

The scheduler and license-claim GETs change state. Read endpoints reject action
flags in query and body. A JSON report POST may explicitly disable sending
with a top-level `send_email: false`. Approved mutations retain documented flags.
Updates, deletes and single-record actions verify the parent record where
available. `describe_endpoint` reports `priorPolicy` for each mutation. Approved
creation and attachment routes in the reviewed allowlist have no prior record.
Other changes without full prior capture include bulk actions, refunds, payments,
merges, purges, imports, scheduler calls and passkey deletion. These require
separate approval of the missing prior state via
`acknowledge_missing_prior: true`. Company deletion requires that acknowledgement
in addition to a matching company record, as related data is outside that backup.
Review `prior_state_captured` and the backup
before any recovery. `attempt_dispatched` describes this attempt independently
of any prior receipt. If lookup returns `not_found` or `storage_unavailable`,
check the actual upstream state. Neither result proves the change was absent.

Approved requests can finish receipt recording after a connection reset.
Disconnect cancellation for reads depends on the runtime. The elapsed time
limit remains in effect. The client refuses redirects in both transports.
Completed statement and download PDFs are returned as base64 with their MIME type.
