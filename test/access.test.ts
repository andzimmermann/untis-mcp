import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createServer } from "../src/app";
import { AccessError, type AccessSettings, clearAccessKeyCache, isListed, verifyAccessJwt } from "../src/auth/access";
import { loadConfig } from "../src/config";
import { createHttpHandler } from "../src/http";
import worker, { resetWorkerState } from "../src/worker";
import { readyContext } from "./fixtures";

// Fictional Access team and application – never contacted (the key endpoint is mocked).
const TEAM = "https://example-team.cloudflareaccess.com";
const AUD = "a".repeat(64);
const SETTINGS: AccessSettings = { teamDomain: TEAM, audience: AUD, users: ["parent@example.org", "@family.example"] };
const BASE = "https://worker.example";

let keyPair: CryptoKeyPair;
let otherPair: CryptoKeyPair;
let jwk: JsonWebKey;
let certFetches = 0;

const b64url = (data: string | ArrayBuffer) => Buffer.from(typeof data === "string" ? data : new Uint8Array(data)).toString("base64url");

async function sign(claims: Record<string, unknown>, { kid = "k1", key = keyPair.privateKey, alg = "RS256" } = {}) {
  const head = b64url(JSON.stringify({ alg, kid, typ: "JWT" }));
  const body = b64url(JSON.stringify(claims));
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(`${head}.${body}`));
  return `${head}.${body}.${b64url(sig)}`;
}

const now = () => Math.floor(Date.now() / 1000);
const claims = (over: Record<string, unknown> = {}) => ({
  iss: TEAM,
  aud: [AUD],
  sub: "user-sub-1",
  email: "parent@example.org",
  iat: now(),
  exp: now() + 600,
  ...over,
});

const certs = (async (input: string) => {
  certFetches++;
  if (input !== `${TEAM}/cdn-cgi/access/certs`) return new Response("not found", { status: 404 });
  return Response.json({ keys: [{ ...jwk, kid: "k1", alg: "RS256" }] });
}) as (input: string, init?: RequestInit) => Promise<Response>;

beforeAll(async () => {
  const params = { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" };
  keyPair = (await crypto.subtle.generateKey(params, true, ["sign", "verify"])) as CryptoKeyPair;
  otherPair = (await crypto.subtle.generateKey(params, true, ["sign", "verify"])) as CryptoKeyPair;
  jwk = await crypto.subtle.exportKey("jwk", keyPair.publicKey);
});

afterEach(() => {
  clearAccessKeyCache();
  resetWorkerState();
  certFetches = 0;
});

const verify = (jwt: string) => verifyAccessJwt(jwt, SETTINGS, certs);
const code = async (p: Promise<unknown>) => {
  try {
    await p;
    return "ok";
  } catch (e) {
    return e instanceof AccessError ? e.code : String(e);
  }
};

describe("Access JWT verification", () => {
  test("valid token → lower-cased e-mail and subject", async () => {
    expect(await verify(await sign(claims({ email: "Parent@Example.org" })))).toEqual({ email: "parent@example.org", sub: "user-sub-1" });
  });

  test("keys are cached", async () => {
    await verify(await sign(claims()));
    await verify(await sign(claims()));
    expect(certFetches).toBe(1);
  });

  test("rejects wrong signature, issuer, audience, algorithm and garbage", async () => {
    expect(await code(verify(await sign(claims(), { key: otherPair.privateKey })))).toBe("ACCESS_JWT_INVALID");
    expect(await code(verify(await sign(claims({ iss: "https://other.cloudflareaccess.com" }))))).toBe("ACCESS_JWT_INVALID");
    expect(await code(verify(await sign(claims({ aud: ["b".repeat(64)] }))))).toBe("ACCESS_JWT_INVALID");
    expect(await code(verify(await sign(claims(), { alg: "HS256" })))).toBe("ACCESS_JWT_INVALID");
    expect(await code(verify("not.a.jwt"))).toBe("ACCESS_JWT_INVALID");
    expect(await code(verify("abc"))).toBe("ACCESS_JWT_INVALID");
  });

  test("unknown key id → one forced refresh, then rejected", async () => {
    expect(await code(verify(await sign(claims(), { kid: "unknown" })))).toBe("ACCESS_JWT_INVALID");
    expect(certFetches).toBe(2);
  });

  test("expired / not yet valid", async () => {
    expect(await code(verify(await sign(claims({ exp: now() - 120 }))))).toBe("ACCESS_JWT_EXPIRED");
    expect(await code(verify(await sign(claims({ exp: undefined }))))).toBe("ACCESS_JWT_EXPIRED");
    expect(await code(verify(await sign(claims({ nbf: now() + 600 }))))).toBe("ACCESS_JWT_INVALID");
  });

  test("service tokens (no e-mail) are refused", async () => {
    expect(await code(verify(await sign(claims({ email: undefined }))))).toBe("ACCESS_USER_REQUIRED");
    expect(await code(verify(await sign(claims({ sub: "" }))))).toBe("ACCESS_USER_REQUIRED");
  });

  test("key endpoint unavailable", async () => {
    const down = async () => new Response("", { status: 500 });
    expect(await code(verifyAccessJwt(await sign(claims()), SETTINGS, down))).toBe("ACCESS_KEYS_UNAVAILABLE");
  });

  test("allowlist: exact addresses and whole domains, no subdomains or look-alikes", () => {
    expect(isListed(SETTINGS.users, "parent@example.org")).toBe(true);
    expect(isListed(SETTINGS.users, "someone@family.example")).toBe(true);
    expect(isListed(SETTINGS.users, "someone@sub.family.example")).toBe(false);
    expect(isListed(SETTINGS.users, "someone@evilfamily.example")).toBe(false);
    expect(isListed(SETTINGS.users, "other@example.org")).toBe(false);
    expect(isListed([], "parent@example.org")).toBe(false);
  });
});

describe("HTTP handler in Access mode", () => {
  const rpc = (method: string, params: unknown = {}) => ({ jsonrpc: "2.0", id: 1, method, params });
  const post = (headers: Record<string, string>, body: unknown = rpc("tools/list")) =>
    new Request(`${BASE}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
      body: JSON.stringify(body),
    });
  const handler = async () => createHttpHandler(await readyContext(), { access: SETTINGS, accessFetch: certs, createServer });

  test("no JWT → 401, even for discovery; a bearer key is not a substitute", async () => {
    const handle = await handler();
    expect((await handle(post({}))).status).toBe(401);
    expect((await handle(post({ Authorization: `Bearer ${"k".repeat(40)}` }))).status).toBe(401);
  });

  test("allowlisted person → MCP client lists and calls tools", async () => {
    const handle = await handler();
    const jwt = await sign(claims());
    const c = new Client({ name: "access-test", version: "0" });
    await c.connect(
      new StreamableHTTPClientTransport(new URL(`${BASE}/mcp`), {
        fetch: (input, init) => handle(new Request(input, init)),
        // Access also forwards its own Authorization header – it must be ignored.
        requestInit: { headers: { "Cf-Access-Jwt-Assertion": jwt, Authorization: "Bearer access-token-not-for-us" } },
      }),
    );
    expect((await c.listTools()).tools).toHaveLength(12);
    expect((await c.callTool({ name: "untis_list_homework", arguments: {} })).isError).toBeFalsy();
    await c.close();
  });

  test("whole-domain entry works", async () => {
    const handle = await handler();
    expect((await handle(post({ "Cf-Access-Jwt-Assertion": await sign(claims({ email: "kid@family.example" })) }))).status).toBe(200);
  });

  test("authenticated but not allowlisted → 403", async () => {
    const handle = await handler();
    const res = await handle(post({ "Cf-Access-Jwt-Assertion": await sign(claims({ email: "stranger@example.org" })) }));
    expect(res.status).toBe(403);
    expect(await res.text()).not.toContain("stranger");
  });

  test("invalid / expired JWT → 401; GET with a valid JWT → 405", async () => {
    const handle = await handler();
    expect((await handle(post({ "Cf-Access-Jwt-Assertion": await sign(claims(), { key: otherPair.privateKey }) }))).status).toBe(401);
    expect((await handle(post({ "Cf-Access-Jwt-Assertion": await sign(claims({ exp: now() - 600 })) }))).status).toBe(401);
    const get = new Request(`${BASE}/mcp`, { headers: { "Cf-Access-Jwt-Assertion": await sign(claims()) } });
    expect((await handle(get)).status).toBe(405);
  });

  test("key endpoint down → 503", async () => {
    const handle = createHttpHandler(await readyContext(), {
      access: SETTINGS,
      accessFetch: async () => new Response("", { status: 502 }),
      createServer,
    });
    expect((await handle(post({ "Cf-Access-Jwt-Assertion": await sign(claims()) }))).status).toBe(503);
  });

  test("exactly one auth mode", async () => {
    const ctx = await readyContext();
    expect(() => createHttpHandler(ctx, { createServer })).toThrow();
    expect(() => createHttpHandler(ctx, { apiKey: "k".repeat(40), access: SETTINGS, createServer })).toThrow();
  });
});

describe("configuration", () => {
  const QR = "untis://setschool?url=example.invalid&school=x&user=x&key=ABCDEFGHIJKLMNOP";
  const base = { UNTIS_QR_URL: QR, MCP_TRANSPORT: "http", MCP_AUTH: "cloudflare_access" };
  const full = {
    ...base,
    ACCESS_TEAM_DOMAIN: `${TEAM}/`,
    ACCESS_AUD: AUD.toUpperCase(),
    MCP_READERS: "Parent@Example.org, @family.example",
  };

  test("Access mode needs no API key and normalises its values", () => {
    const cfg = loadConfig(full);
    expect(cfg.auth).toBe("cloudflare_access");
    expect(cfg.apiKey).toBeUndefined();
    expect(cfg.access).toEqual(SETTINGS);
  });

  test("a configured API key is dropped in Access mode", () => {
    expect(loadConfig({ ...full, MCP_API_KEY: "k".repeat(40) }).apiKey).toBeUndefined();
  });

  test("missing or invalid values are named", () => {
    expect(() => loadConfig(base)).toThrow(/ACCESS_TEAM_DOMAIN[\s\S]*ACCESS_AUD[\s\S]*MCP_READERS/);
    expect(() => loadConfig({ ...full, ACCESS_TEAM_DOMAIN: "https://example.com" })).toThrow(/ACCESS_TEAM_DOMAIN/);
    expect(() => loadConfig({ ...full, ACCESS_AUD: "short" })).toThrow(/ACCESS_AUD/);
    expect(() => loadConfig({ ...full, MCP_READERS: "*@example.org" })).toThrow(/MCP_READERS/);
    expect(() => loadConfig({ ...full, MCP_TRANSPORT: "stdio" })).toThrow(/MCP_TRANSPORT=http/);
    expect(() => loadConfig({ ...full, MCP_AUTH: "oauth" })).toThrow(/MCP_AUTH/);
  });

  test("bearer stays the default", () => {
    expect(loadConfig({ UNTIS_QR_URL: QR, MCP_TRANSPORT: "http", MCP_API_KEY: "k".repeat(40) }).auth).toBe("bearer");
  });
});

describe("Worker in Access mode", () => {
  const ENV = {
    UNTIS_BASE_URL: "https://example.invalid",
    UNTIS_SCHOOL: "x",
    UNTIS_USERNAME: "x",
    UNTIS_PASSWORD: "dummy-password",
    MCP_AUTH: "cloudflare_access",
    ACCESS_TEAM_DOMAIN: TEAM,
    ACCESS_AUD: AUD,
    MCP_READERS: "parent@example.org",
    REDACTION_SECRET: "r".repeat(32),
    LOG_LEVEL: "error",
  };
  const list = (headers: Record<string, string> = {}) =>
    new Request(`${BASE}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });

  test("no public discovery; a valid JWT lists the tools without a WebUntis login", async () => {
    const realFetch = globalThis.fetch;
    let upstream = 0;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.startsWith(TEAM)) return certs(url, init);
      upstream++;
      return new Response("", { status: 500 });
    }) as typeof fetch;
    try {
      expect((await worker.fetch(list(), ENV)).status).toBe(401);
      const res = await worker.fetch(list({ "Cf-Access-Jwt-Assertion": await sign(claims()) }), ENV);
      expect(res.status).toBe(200);
      expect(((await res.json()) as { result: { tools: unknown[] } }).result.tools).toHaveLength(12);
      expect(upstream).toBe(0);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  test("/healthz names misconfigured Access variables, never values", async () => {
    const res = await worker.fetch(new Request(`${BASE}/healthz`), { ...ENV, ACCESS_AUD: "secret-ish-value" });
    expect(res.status).toBe(503);
    const body = await res.json();
    expect(body).toEqual({ status: "misconfigured", check: ["ACCESS_AUD"] });
  });
});
