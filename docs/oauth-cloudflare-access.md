# OAuth via Cloudflare Access (Managed OAuth)

With `MCP_AUTH=cloudflare_access` the server does not use a shared bearer key. Instead a Cloudflare Access application with **Managed OAuth** sits in front of the MCP URL and runs the OAuth flow (dynamic client registration + PKCE) for the MCP client. Clients such as Claude (custom connectors) or ChatGPT connect with nothing but the URL; each person signs in with the identity provider configured in Access. The server implements no OAuth server of its own.

```text
MCP client → OAuth (DCR + PKCE) with Cloudflare Access → person signs in (IdP of the Access app)
           → Access forwards the request with Cf-Access-Jwt-Assertion → server verifies the JWT + allowlist
           → server → WebUntis with the configured student account (unchanged)
```

Works for the Cloudflare Worker and for the Bun/Docker server behind a Cloudflare Tunnel; the check is the same code.

## Security model

- **Client → server:** every request on `/mcp`, discovery included, needs a `Cf-Access-Jwt-Assertion` that the server verifies itself – the Access policy is not trusted as the only check: RS256 signature against `<team>/cdn-cgi/access/certs` (keys cached for 10 minutes, one forced refresh for an unknown key id), `iss` = `ACCESS_TEAM_DOMAIN`, `aud` contains `ACCESS_AUD`, not expired (60 s clock skew), and a user `email` plus `sub`. Service-token JWTs (no user) are refused.
- **Who may use it:** `MCP_READERS`, a comma-separated list of exact addresses (`parent@example.org`) or whole domains (`@example.org`). A domain entry matches exactly that domain, no subdomains or look-alikes; wildcards are rejected. Anyone Access lets in but who is not listed gets `403`. The server is read-only, so there is no writer list.
- **No public discovery** in this mode (unlike bearer mode on the Worker): Access answers unauthenticated requests itself with the OAuth challenge; a request that reaches the server without a JWT did not pass Access and gets `401`.
- The client's `Authorization` header belongs to Access and is neither used nor forwarded. `MCP_API_KEY` is ignored in this mode.
- **Worker → WebUntis** is unchanged: one student account (QR secret or password) for everybody on the allowlist. Everyone listed sees the same (redacted) data – list only people who may see this student's school data.
- The signed-in identity is never logged or returned; failures log a fixed code only (`ACCESS_JWT_INVALID`, `ACCESS_JWT_EXPIRED`, `ACCESS_USER_REQUIRED`, `ACCESS_USER_NOT_ALLOWED`, `ACCESS_KEYS_UNAVAILABLE`). Who connected is visible in the Access logs.
- `/healthz` is not checked by the server, but it sits behind the same Access application (whole hostname) and returns no data.

## Setup (Cloudflare Worker)

Never paste tokens or tags into chats, tickets, commits or URLs. The team domain and AUD tag identify your setup: keep them in the dashboard, not in `wrangler.jsonc`.

1. **Deploy** the Worker as in the README (section 2c). `MCP_API_KEY` is not needed for this mode.
2. **Enable Access on the Worker:** *Workers → untis-mcp → Settings → Domains & Routes → workers.dev → Enable Cloudflare Access* (or attach a custom domain and create the application for it). Access then covers the whole hostname.
3. **Edit the Access application** (*Zero Trust → Access → Applications*):
   - Identity providers: only the ones you want (e.g. your Azure AD / Google). Avoid One-time PIN together with domain-wide rules.
   - Allow policy for the intended people only (e.g. *Emails* `parent@example.org`). **No Bypass policy** – a bypass forwards requests without a user JWT, which the server then refuses.
   - *Advanced settings → Managed OAuth*: on, *Dynamic Client Registration* on, allowed redirect URIs of your clients, e.g. `https://claude.ai/api/mcp/auth_callback` and `https://claude.com/api/mcp/auth_callback` (check the client's current callback URL when connecting).
   - Copy the **Application Audience (AUD) tag**.
4. **Worker variables** (*Settings → Variables and Secrets*; plain text is fine, survives deploys thanks to `keep_vars`):

   | Variable | Value |
   |---|---|
   | `MCP_AUTH` | `cloudflare_access` |
   | `ACCESS_TEAM_DOMAIN` | `https://<team>.cloudflareaccess.com` |
   | `ACCESS_AUD` | the AUD tag (64 hex characters) |
   | `MCP_READERS` | `parent@example.org,@family.example` |

   An existing `MCP_API_KEY` secret can be deleted afterwards.
5. **Connect the client** with URL `https://<worker host>/mcp` and no client id/secret (DCR). Claude Team/Enterprise: an owner adds the custom connector, each member selects *Connect* and signs in through Access.

## Acceptance

- `GET /healthz` through Access → `{"status":"ok"}`; `503 misconfigured` with `check: [...]` names the variables to fix (never values).
- In the client: `tools/list` shows 12 tools, a harmless read (e.g. `untis_overview`) works.
- Negative checks: a person not in the Access policy cannot connect; a person in Access but not in `MCP_READERS` gets `403`; a request with only a bearer key (no Access) gets `401`.

## Switching back

Set `MCP_AUTH=bearer` (or delete it), set `MCP_API_KEY` again and disable Access on the hostname.
