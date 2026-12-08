/**
 * Streamable HTTP transport (spec 8.1): runtime-neutral handler (Bun.serve, Cloudflare Workers) + the SDK's web-standard transport.
 *
 * - POST /mcp  – MCP (stateless, JSON responses); Authorization: Bearer <MCP_API_KEY> required
 * - POST /mcp/<MCP_API_KEY> – same, key in the path (only with allowKeyInPath, e.g. on Cloudflare Workers)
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

function keyEquals(given: string | undefined, apiKey: string): boolean {
  if (!given) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(apiKey);
  return a.length === b.length && timingSafeEqual(a, b);
}

function keyMatches(header: string | null, apiKey: string): boolean {
  return keyEquals(header?.match(/^Bearer\s+(.+)$/i)?.[1]?.trim(), apiKey);
}

function decodeSegment(s: string): string | undefined {
  try {
    return decodeURIComponent(s);
  } catch {
    return undefined;
  }
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

const rpcError = (status: number, message: string, headers: Record<string, string> = {}) =>
  json(status, { jsonrpc: "2.0", error: { code: -32000, message }, id: null }, headers);

export type HttpHandlerOptions = Omit<HttpOptions, "host" | "port"> & {
  /**
   * Also accept the key as last path segment (`/mcp/<key>`), for MCP clients that cannot send
   * an Authorization header (e.g. custom connectors in claude.ai). Off by default.
   */
  allowKeyInPath?: boolean;
};

/**
 * Runtime-neutral request handler (Bun.serve, Cloudflare Workers): Request → Response.
 * `ctx` may be a function so that the context can be created lazily (Workers: once per isolate).
 */
export function createHttpHandler(ctx: AppContext | (() => AppContext), opts: HttpHandlerOptions) {
  const allowed = new Set(opts.allowedOrigins ?? []);
  const getCtx = typeof ctx === "function" ? ctx : () => ctx;

  return async function handle(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const t0 = Date.now();

    if (url.pathname === "/healthz") {
      return req.method === "GET" || req.method === "HEAD" ? json(200, { status: "ok" }) : new Response(null, { status: 405 });
    }

    let authorized: boolean;
    if (url.pathname === "/mcp") {
      authorized = keyMatches(req.headers.get("authorization"), opts.apiKey);
    } else if (opts.allowKeyInPath && url.pathname.startsWith("/mcp/") && url.pathname.indexOf("/", 5) === -1) {
      authorized = keyEquals(decodeSegment(url.pathname.slice(5)), opts.apiKey);
    } else {
      return new Response("Not Found", { status: 404 });
    }

    const origin = req.headers.get("origin");
    if (origin && !allowed.has(origin)) {
      log.warn("http: origin rejected");
      return rpcError(403, "Origin not allowed");
    }
    if (!authorized) {
      log.warn("http: invalid or missing API key");
      return rpcError(401, "Unauthorized", { "WWW-Authenticate": 'Bearer realm="untis-mcp"' });
    }
    // Stateless mode: no SSE stream (GET) and no sessions (DELETE)
    if (req.method !== "POST") return rpcError(405, "Method not allowed", { Allow: "POST" });
    const length = Number(req.headers.get("content-length") ?? 0);
    if (length > MAX_BODY_BYTES) return rpcError(413, "Request too large");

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
