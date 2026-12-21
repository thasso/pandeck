# Gateway relay

- Exit 3 requires explicit `client_revoked` on a fresh, verified gateway TLS
  admission. Send no HTTP request on the model probe and only `hello` on the
  client probe. Probe the model port at startup only if client admission is
  inconclusive, so a healthy start adds no model probe connection. On a client
  bridge accept only its first frame as admission. Forwarded 403s and transport
  errors are hints, not proof.
- Publish only fixed owner-only revoked status beside the client socket. Retire
  the previous run's marker only after both listeners bind. Never replace
  unrelated files, change identity files or enroll again on refusal. See
  `docs/workers.md` "Client mode" and `docs/deployment.md` "Gateway client
  units".
