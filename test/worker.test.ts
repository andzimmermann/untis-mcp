import { afterEach, describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createServer } from "../src/app";
import { createHttpHandler } from "../src/http";
import worker, { resetWorkerState } from "../src/worker";
import { readyContext } from "./fixtures";

const KEY = "k".repeat(40);
const BASE = "https://worker.example";

/** Fictional configuration – never contacts a real instance (no tool is called). */
const ENV = {
  UNTIS_BASE_URL: "https://example.invalid",
  UNTIS_SCHOOL: "x",
  UNTIS_USERNAME: "x",
  UNTIS_PASSWORD: "dummy-password",
  MCP_API_KEY: KEY,
  REDACTION_SECRET: "r".repeat(32),
  LOG_LEVEL: "error",
};

const rpc = (method: string, params: unknown = {}, id = 1) => ({ jsonrpc: "2.0", id, method, params });
const INIT = rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } });

const post = (path: string, headers: Record<string, string> = {}, body: unknown = rpc("tools/list")) =>
  new Request(`${BASE}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });

afterEach(() => resetWorkerState());

describe("Cloudflare Worker entry", () => {
  test("missing configuration → 503 without details", async () => {
    const res = await worker.fetch(post("/mcp", { Authorization: `Bearer ${KEY}` }), { MCP_API_KEY: KEY });
    expect(res.status).toBe(503);
    expect(JSON.stringify(await res.json())).not.toContain("UNTIS");
  });

  test("REDACTION_SECRET is required (nothing persisted)", async () => {
    const { REDACTION_SECRET: _, ...env } = ENV;
    expect((await worker.fetch(post("/mcp", { Authorization: `Bearer ${KEY}` }), env)).status).toBe(503);
  });

  test("/healthz names the variables to check, never their values", async () => {
    const res = await worker.fetch(new Request(`${BASE}/healthz`), { ...ENV, MCP_API_KEY: "short-secret-value" });
    expect(res.status).toBe(503);
    const body = await res.json();
    expect(body).toEqual({ status: "misconfigured", check: ["MCP_API_KEY"] });
    expect(JSON.stringify(body)).not.toContain("short-secret-value");
  });

  test("/healthz without auth", async () => {
    const res = await worker.fetch(new Request(`${BASE}/healthz`), ENV);
    expect(res.status).toBe(200);
  });

  test("public discovery: initialize and tools/list without key, no WebUntis request", async () => {
    const realFetch = globalThis.fetch;
    let upstream = 0;
    globalThis.fetch = (async () => {
      upstream++;
      return new Response("", { status: 500 });
    }) as unknown as typeof fetch;
    try {
      const init = await worker.fetch(post("/mcp", {}, INIT), ENV);
      expect(init.status).toBe(200);
      const list = await worker.fetch(post("/mcp"), ENV);
      expect(list.status).toBe(200);
      expect(((await list.json()) as { result: { tools: unknown[] } }).result.tools).toHaveLength(12);
      expect(upstream).toBe(0);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  test("tools/call without / with wrong key → 401 with WWW-Authenticate", async () => {
    const call = rpc("tools/call", { name: "untis_overview", arguments: {} });
    const missing = await worker.fetch(post("/mcp", {}, call), ENV);
    expect(missing.status).toBe(401);
    expect(missing.headers.get("www-authenticate")).toContain("Bearer");
    expect((await worker.fetch(post("/mcp", { Authorization: `Bearer ${"x".repeat(40)}` }, call), ENV)).status).toBe(401);
  });

  test("a batch with discovery + tools/call, unknown methods and invalid JSON need the key", async () => {
    const batch = [rpc("tools/list"), rpc("tools/call", { name: "untis_overview", arguments: {} }, 2)];
    expect((await worker.fetch(post("/mcp", {}, batch), ENV)).status).toBe(401);
    expect((await worker.fetch(post("/mcp", {}, rpc("logging/setLevel", { level: "debug" })), ENV)).status).toBe(401);
    expect((await worker.fetch(post("/mcp", {}, "{not json"), ENV)).status).toBe(401);
    expect((await worker.fetch(post("/mcp", {}, []), ENV)).status).toBe(401);
  });

  test("key in the URL is never accepted", async () => {
    const call = rpc("tools/call", { name: "untis_overview", arguments: {} });
    expect((await worker.fetch(post(`/mcp/${KEY}`, {}, call), ENV)).status).toBe(404);
    expect((await worker.fetch(post(`/mcp?key=${KEY}`, {}, call), ENV)).status).toBe(401);
  });

  test("anonymous GET /mcp → 401 (not 405)", async () => {
    expect((await worker.fetch(new Request(`${BASE}/mcp`), ENV)).status).toBe(401);
  });

  test("bearer header → tools/list", async () => {
    const res = await worker.fetch(post("/mcp", { Authorization: `Bearer ${KEY}` }), ENV);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { result: { tools: unknown[] } };
    expect(body.result.tools).toHaveLength(12);
  });
});

describe("runtime-neutral HTTP handler", () => {
  test("MCP client calls a tool through the handler", async () => {
    const handle = createHttpHandler(await readyContext(), { apiKey: KEY, createServer });
    const fetchViaHandler = (input: RequestInfo | URL, init?: RequestInit) => handle(new Request(input, init));
    const c = new Client({ name: "worker-test", version: "0" });
    await c.connect(
      new StreamableHTTPClientTransport(new URL(`${BASE}/mcp`), {
        fetch: fetchViaHandler,
        requestInit: { headers: { Authorization: `Bearer ${KEY}` } },
      }),
    );
    const res = await c.callTool({ name: "untis_list_homework", arguments: {} });
    expect(res.isError).toBeFalsy();
    await c.close();
  });

  test("public discovery is off by default (Bun/Docker behaviour unchanged)", async () => {
    const handle = createHttpHandler(await readyContext(), { apiKey: KEY, createServer });
    expect((await handle(post("/mcp"))).status).toBe(401);
  });
});
