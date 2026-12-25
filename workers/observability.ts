// Request-local diagnostic metadata only. clientInfo is self-reported, not identity.
type Fields = Record<string, string | number | boolean | undefined>;
const METHODS = new Set(['initialize', 'notifications/initialized', 'notifications/cancelled', 'ping', 'tools/list', 'tools/call', 'resources/list', 'resources/read', 'resources/templates/list', 'prompts/list', 'prompts/get', 'logging/setLevel']);
function label(value: unknown, limit: number): string | undefined {
 if (typeof value !== 'string' || value.length > limit || !/^[a-zA-Z0-9][a-zA-Z0-9 ._/@+():;-]*$/.test(value)) return undefined;
 // Drop common credentials and high-entropy strings rather than copying them to logs.
 if (/bearer|password|secret|api[_-]?key|access[_-]?token|(?:^|[ .])(?:sk|ksc|ghp|github_pat|eyJ)[_-]?|[a-zA-Z0-9_-]{40}/i.test(value)) return undefined;
 return value;
}
function object(value: unknown): Record<string, unknown> | undefined {
 return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}
export function rpcFields(body: unknown): Fields {
 const rpc = object(body); const method = rpc?.method;
 const fields: Fields = { rpc_method: typeof method === 'string' && METHODS.has(method) ? method : 'other' };
 const params = object(rpc?.params);
 if (method === 'initialize') {
  const client = object(params?.clientInfo);
  fields.client_name = label(client?.name, 96);
  fields.client_version = label(client?.version, 32);
  fields.client_info_self_reported = true;
  fields.protocol_requested = typeof params?.protocolVersion === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(params.protocolVersion) ? params.protocolVersion : undefined;
 }
 if (method === 'tools/call') fields.tool_name = label(params?.name, 96);
 return fields;
}
async function sourceId(request: Request, secret: string): Promise<string | undefined> {
 const source = request.headers.get('cf-connecting-ip');
 if (!source || source.length > 64 || !secret) return undefined;
 const enc = new TextEncoder();
 const key = await crypto.subtle.importKey('raw', enc.encode(secret), {name:'HMAC', hash:'SHA-256'}, false, ['sign']);
 const digest = await crypto.subtle.sign('HMAC', key, enc.encode('nst-mcp-source-v1:' + source));
 return Array.from(new Uint8Array(digest).slice(0, 12), byte => byte.toString(16).padStart(2, '0')).join('');
}
export async function observeMcpRequest(request: Request, secret: string, handle: (audit: { correlate(id:string):void; authenticated(): void; rpc(body: unknown): void }) => Promise<Response>): Promise<Response> {
 if (new URL(request.url).pathname !== '/mcp') return handle({correlate() {},authenticated() {}, rpc() {}});
 const started = performance.now(); let status = 500; let authenticated = false; let fields: Fields = {};
 const audit = { correlate(id:string){if(authenticated)fields.call_id=id;}, authenticated() { authenticated = true; }, rpc(body: unknown) { if (authenticated) fields = rpcFields(body); } };
 try {
  const response = await handle(audit); status = response.status; return response;
 } finally {
  // Logging cannot replace the response or expose an exception or raw request.
  try {
   const protocol = request.headers.get('mcp-protocol-version');
   console.log({event:'mcp_request',schema_version:1,transport:'stateless-json',http_method:request.method,status,duration_ms:Math.round((performance.now()-started)*100)/100,authenticated,
    user_agent:label(request.headers.get('user-agent'),160),protocol_header:protocol && /^\d{4}-\d{2}-\d{2}$/.test(protocol) ? protocol : undefined,
    source_id:authenticated ? await sourceId(request,secret) : undefined,...fields});
  } catch { /* Do not log diagnostic failures or affect the MCP result. */ }
 }
}
