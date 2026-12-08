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

const post = (path: string, headers: Record<string, string> = {}) =>
  new Request(`${BASE}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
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

  test("/healthz without auth", async () => {
    const res = await worker.fetch(new Request(`${BASE}/healthz`), ENV);
    expect(res.status).toBe(200);
  });

  test("bearer header: missing / wrong → 401 with WWW-Authenticate", async () => {
    const missing = await worker.fetch(post("/mcp"), ENV);
    expect(missing.status).toBe(401);
    expect(missing.headers.get("www-authenticate")).toContain("Bearer");
    expect((await worker.fetch(post("/mcp", { Authorization: `Bearer ${"x".repeat(40)}` }), ENV)).status).toBe(401);
  });

  test("key in the URL is never accepted", async () => {
    expect((await worker.fetch(post(`/mcp/${KEY}`), ENV)).status).toBe(404);
    expect((await worker.fetch(post(`/mcp?key=${KEY}`), ENV)).status).toBe(401);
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
});
