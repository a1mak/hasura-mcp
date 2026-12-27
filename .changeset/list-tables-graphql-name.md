---
'@a1mak/hasura-mcp': minor
---

`list_tables` now reports each table's GraphQL name alongside its database name. The two differ on
any instance using a camelCase naming convention, or wherever a table carries a `custom_name`, and
the GraphQL one is what a query must actually use — so the orientation tool no longer hands back
names that do not work.

The name is read, never calculated from the naming convention. Hasura applies two different
transforms to one table name, so a calculated name would be confidently wrong for a whole class of
instances. Where the name cannot be read, the field is `null` rather than a guess: a null is
distinguishable from a verified answer, the database name is not.

Metadata is read first and introspection second. Where a table carries a `custom_name` or a
`custom_root_fields.select`, metadata states the field name outright, and it is used verbatim —
a naming convention reshapes only the suffixes Hasura appends to it. `custom_root_fields.select`
takes precedence, because it renames the select field alone while `custom_name` renames the stem
every generated field and type is built from; with both set, reading `custom_name` would name a
field that does not exist. Metadata covers renamed tables only, so a table that was never
customised still resolves through the live schema.

Ambiguity is answered the same way. Where two data sources hold a table of the same name, or the
only candidate field is one the live schema never tied to a table — a remote schema or an action
contributes those — the name is `null` instead of whichever field happened to look closest.

Losing the GraphQL names never loses the answer. If introspection fails, the table list is still
returned, and every renamed table keeps its name because metadata already supplied it.
