/**
 * Cloudflare Workers entry point (Streamable HTTP, stateless).
 *
 * - POST /mcp, authentication chosen by MCP_AUTH:
 *   · bearer (default): `Authorization: Bearer <MCP_API_KEY>` (header only – the key never goes into the URL).
 *     Discovery (initialize, tools/list) works without the key so the connector can be set up first;
 *     every tool call requires it. Discovery never triggers a WebUntis login.
 *   · cloudflare_access: OAuth via Cloudflare Access Managed OAuth in front of the Worker. Every request,
 *     discovery included, needs a verified `Cf-Access-Jwt-Assertion` of a person in MCP_READERS
 *     (see docs/oauth-cloudflare-access.md).
 * - GET /healthz – no auth, no details.
 *
 * Configuration comes from Worker vars/secrets with the same names as the environment variables
 * of the Bun server (see .env.example). Nothing is written to disk: REDACTION_SECRET is required,
 * the teacher directory lives in memory, downloads are not cached and DOWNLOAD_DIR is ignored.
 * The WebUntis login, caches and the person registry live per isolate and are rebuilt after a restart.
 */
import { createApp, createServer } from "./app";
import { type Config, ConfigError, loadConfig } from "./config";
import { createHttpHandler } from "./http";
import { log, setLogLevel } from "./log";

type WorkerEnv = Record<string, unknown>;

let state: { handle: (req: Request) => Promise<Response> } | undefined;
let configError: string | undefined;
/** Names of the variables with problems (never values) – shown by /healthz for diagnosis without log access. */
let configProblems: string[] = [];

function init(env: WorkerEnv) {
  if (state || configError) return;
  const strings: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(env)) if (typeof v === "string") strings[k] = v;
  // Fixed for the Worker: HTTP only, no files on disk
  strings.MCP_TRANSPORT = "http";
  delete strings.DOWNLOAD_DIR;
  for (const k of Object.keys(strings)) if (k.endsWith("_FILE")) delete strings[k];

  let cfg: Config;
  try {
    cfg = loadConfig(strings, () => {
      throw new Error("no file system");
    });
    if (!cfg.redactionSecret) throw new ConfigError(["REDACTION_SECRET is required on Cloudflare Workers"]);
  } catch (e) {
    configError = e instanceof ConfigError ? e.message : "Could not load the configuration.";
    configProblems =
      e instanceof ConfigError
        ? [
            ...new Set(
              e.issues.flatMap(
                (i) => i.match(/\b(?:UNTIS|MCP|ACCESS|REDACTION|REDACT|KEEP|ABSENCE|TIMEZONE|MAX|CACHE|MIN|LOG)_?[A-Z_]*\b/g) ?? [],
              ),
            ),
          ]
        : [];
    log.error("Configuration invalid", { error: configError });
    return;
  }
  setLogLevel(cfg.logLevel);
  const { ctx } = createApp(cfg, { persist: false });
  const handle = createHttpHandler(ctx, {
    ...(cfg.access ? { access: cfg.access } : { apiKey: cfg.apiKey!, publicDiscovery: true }), // enforced by loadConfig for http
    allowedOrigins: cfg.allowedOrigins,
    createServer,
  });
  state = { handle };
}

export default {
  async fetch(req: Request, env: WorkerEnv): Promise<Response> {
    init(env);
    if (!state) {
      // Config errors only go to the Workers log; the response reveals nothing.
      const path = new URL(req.url).pathname;
      if (path === "/healthz") return Response.json({ status: "misconfigured", check: configProblems }, { status: 503 });
      return Response.json({ jsonrpc: "2.0", error: { code: -32000, message: "Server not configured" }, id: null }, { status: 503 });
    }
    return state.handle(req);
  },
};

/** Test hook: forget the per-isolate state. */
export function resetWorkerState() {
  state = undefined;
  configError = undefined;
  configProblems = [];
}
