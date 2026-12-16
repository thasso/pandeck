# Gateway UI listener

Contract: `docs/workers.md` "The gateway's sign-in and UI".

- Imports only `node:`, itself, `oauth4webapi`, `webStatic.ts` and
  `@assistant/shared`'s `gatewayUi` and `forgejoInstance`; only `gatewayEdge.ts`
  imports it, nothing else `oauth4webapi` (`workerBoundary.test`).
- The user comes only from the session (callbacks too), the session only from a
  validated callback, never a query, header or body; `/mcp`'s from a live access
  token. The allow rule runs before the registry sees an identity.
- Every non-GET/HEAD needs `Origin` equal to `publicOrigin` and
  `x-gateway-ui: 1`; `/mcp` and `/oauth/{register,token}` refuse any `Origin`.
- Each only through its injected port: accounts and logins (`accounts.ts`),
  integration credentials (`integrations.ts`), clients and MCP tokens
  (`clients.ts`), requests (`requests.ts`), tool switches (`tools.ts`), direct
  `/mcp` grants (`mcpOAuth.ts`), users (`users.ts`). Sessions own their logins;
  `Sessions.onEnded` ends them. Logins answer fixed codes, no driver or vault
  text.
- Codes and tokens appear only in the answer that creates them; no integration
  token in any answer.
- Only a session's click decides an enrollment or mints an OAuth code; user
  codes and consent requests go only in a fragment or POST body. OAuth codes:
  loopback `http` callbacks only, PKCE S256, single use; scopes stay
  server-side.
- Refusals and logs are fixed: no secret, code, state, nonce, verifier, token,
  cookie or email in logs, refusal bodies or redirects back to the gateway; only
  provider authorization redirects, a connect answer's `authorizeUrl` and the
  consent fragment carry state, nonce or PKCE challenge. Never echo provider
  errors.
- OIDC discovery names the issuer exactly; endpoints `https`. ID tokens only
  from its token endpoint, signatures checked against its `jwks_uri`
  (single-flight, once a minute at most). `oidcTestOptions`: tests only.
- Static files only from the tree enumerated at start; no request path reaches
  the filesystem.
