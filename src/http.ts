/**
 * Streamable HTTP transport (spec 8.1): runtime-neutral handler (Bun.serve, Cloudflare Workers) + the SDK's web-standard transport.
 *
 * - POST /mcp  – MCP (stateless, JSON responses); Authorization: Bearer <MCP_API_KEY> required
 * - GET  /healthz – no auth, no details
 * A fresh McpServer per request on top of the shared AppContext (login, caches and person registry persist).
 */
import { timingSafeEqual } from "node:crypto";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { AppContext } from "./context";
import { log } from "./log";

export type HttpOptions = {
  host: string;
  port: number;
  apiKey: string;
  /** Allowed browser origins (empty = requests with an Origin header are rejected → DNS rebinding protection). */
  allowedOrigins?: string[];
  createServer: (ctx: AppContext) => McpServer;
};

const MAX_BODY_BYTES = 1_048_576;

function keyMatches(header: string | null, apiKey: string): boolean {
  const m = header?.match(/^Bearer\s+(.+)$/i);
  if (!m) return false;
  const given = Buffer.from(m[1]!.trim());
  const expected = Buffer.from(apiKey);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

const rpcError = (status: number, message: string, headers: Record<string, string> = {}) =>
  json(status, { jsonrpc: "2.0", error: { code: -32000, message }, id: null }, headers);

export type HttpHandlerOptions = Omit<HttpOptions, "host" | "port"> & {
  /**
   * Answer the discovery methods (initialize, tools/list, ping …) without API key, so that a client
   * can be set up before the key is entered. Every tools/call still requires the key. Off by default.
   */
  publicDiscovery?: boolean;
};

/** JSON-RPC methods that only return server metadata – never account data and never a login. */
const PUBLIC_METHODS = new Set([
  "initialize",
  "notifications/initialized",
  "ping",
  "tools/list",
  "prompts/list",
  "resources/list",
  "resources/templates/list",
]);

/** true if the body is a JSON-RPC message (or batch) that consists only of discovery methods. */
function isDiscoveryOnly(body: string): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return false;
  }
  const messages = Array.isArray(parsed) ? parsed : [parsed];
  return (
    messages.length > 0 &&
    messages.every((m) => typeof m === "object" && m !== null && PUBLIC_METHODS.has(String((m as { method?: unknown }).method)))
  );
}

/**
 * Runtime-neutral request handler (Bun.serve, Cloudflare Workers): Request → Response.
 * `ctx` may be a function so that the context can be created lazily (Workers: once per isolate).
 */
export function createHttpHandler(ctx: AppContext | (() => AppContext), opts: HttpHandlerOptions) {
  const allowed = new Set(opts.allowedOrigins ?? []);
  const getCtx = typeof ctx === "function" ? ctx : () => ctx;

  return async function handle(request: Request): Promise<Response> {
    let req = request;
    const url = new URL(req.url);
    const t0 = Date.now();

    if (url.pathname === "/healthz") {
      return req.method === "GET" || req.method === "HEAD" ? json(200, { status: "ok" }) : new Response(null, { status: 405 });
    }

    if (url.pathname !== "/mcp") return new Response("Not Found", { status: 404 });

    const origin = req.headers.get("origin");
    if (origin && !allowed.has(origin)) {
      log.warn("http: origin rejected");
      return rpcError(403, "Origin not allowed");
    }
    const unauthorized = () => {
      log.warn("http: invalid or missing API key");
      return rpcError(401, "Unauthorized", { "WWW-Authenticate": 'Bearer realm="untis-mcp"' });
    };
    const authorized = keyMatches(req.headers.get("authorization"), opts.apiKey);
    // Anonymous GET/DELETE → 401 (tells clients that a bearer key is expected)
    if (!authorized && (req.method !== "POST" || !opts.publicDiscovery)) return unauthorized();
    // Stateless mode: no SSE stream (GET) and no sessions (DELETE)
    if (req.method !== "POST") return rpcError(405, "Method not allowed", { Allow: "POST" });
    const length = Number(req.headers.get("content-length") ?? 0);
    if (length > MAX_BODY_BYTES) return rpcError(413, "Request too large");

    if (!authorized) {
      // Public discovery: only metadata methods; anything else (tools/call …) needs the key
      const body = await req.text();
      if (body.length > MAX_BODY_BYTES || !isDiscoveryOnly(body)) return unauthorized();
      req = new Request(req.url, { method: "POST", headers: req.headers, body });
    }

    const mcp = opts.createServer(getCtx());
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    try {
      await mcp.connect(transport);
      const res = await transport.handleRequest(req);
      log.debug("http", { status: res.status, ms: Date.now() - t0 });
      return res;
    } catch (e) {
      log.error("http: error while handling the request", { error: e instanceof Error ? e.message : String(e) });
      return rpcError(500, "Internal server error");
    } finally {
      // With enableJsonResponse the response is complete → release server/transport
      queueMicrotask(() => {
        mcp.close().catch(() => {});
      });
    }
  };
}

export function startHttpServer(ctx: AppContext, opts: HttpOptions) {
  const handle = createHttpHandler(ctx, opts);
  const server = Bun.serve({
    hostname: opts.host,
    port: opts.port,
    maxRequestBodySize: MAX_BODY_BYTES,
    fetch: handle,
  });

  log.info("WebUntis MCP server running", { transport: "http", host: opts.host, port: server.port });
  return server;
}
