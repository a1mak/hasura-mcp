---
'@a1mak/hasura-mcp': patch
---

A Hasura instance that serves GraphQL but not its metadata API now says so. Every
metadata-backed tool used to fail with the engine's raw body, which named neither the cause nor a
fix:

```
resource does not exist (at $)
```

The obvious reading of that — that the *table* does not exist — is wrong, and an agent acting on
it retries with different arguments forever. The message now names the path, the server flag and
the proxy case, and says that retrying will not help.

This happens when the engine is started without the metadata API, which
`HASURA_GRAPHQL_ENABLED_APIS` controls, or when a proxy in front of the endpoint forwards only
`/v1/graphql`. Verified on v2.48.5 that `/v1/metadata`, `/v2/query` and `/v1/graphql/explain` all
answer HTTP 404 `not-found` in that state while `/v1/graphql` keeps working.

An error about the request's own contents is untouched. A missing table answers `not-exists` and
an unknown command `parse-failed`, so neither is mistaken for an absent endpoint — pinned against
the live fixture.
