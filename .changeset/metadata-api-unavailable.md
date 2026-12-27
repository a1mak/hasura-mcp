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

This happens when the engine is started without the API that serves the path, which
`HASURA_GRAPHQL_ENABLED_APIS` controls, or when a proxy in front of the endpoint does not forward
it. The message names the entry that path actually needs, which is not always the obvious one —
verified on v2.48.5 that `/v2/query` and `/v1/graphql/explain` are served by `metadata` rather
than by `graphql`, and that `/v1/graphql` itself answers the same 404 when `graphql` is the entry
left out.

An error about the request's own contents is untouched. A missing table answers `not-exists` and
an unknown command `parse-failed`, so neither is mistaken for an absent endpoint — pinned against
the live fixture.
