import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { beforeAll, describe, expect, it } from 'vitest';

import { createQueryRootReader } from '../../src/graphql/introspect.js';
import type { HasuraClient } from '../../src/hasura/client.js';
import { createMetadataReader } from '../../src/metadata.js';
import { createServer, type ToolContext } from '../../src/server.js';

/**
 * A real client wired to a real server in one process — genuine `tools/list` and
 * `tools/call`, no subprocess and no network. Hasura is stubbed, so these assert
 * the protocol surface rather than engine behaviour.
 */

const stubHasura = (): HasuraClient =>
  ({
    version: () => Promise.resolve({ ok: true, data: { server_type: 'ce', version: 'v2.48.5' } }),
    metadata: (type: string) => {
      if (type === 'export_metadata') {
        return Promise.resolve({
          ok: true,
          data: {
            version: 3,
            sources: [
              {
                name: 'default',
                kind: 'postgres',
                tables: [
                  { table: { schema: 'public', name: 'invoice' } },
                  { table: { schema: 'public', name: 'patient_consent' } },
                  { table: { schema: 'billing', name: 'ledger' } },
                ],
              },
            ],
          },
        });
      }
      if (type === 'get_inconsistent_metadata') {
        return Promise.resolve({
          ok: true,
          data: { is_consistent: true, inconsistent_objects: [] },
        });
      }
      return Promise.resolve({
        ok: false,
        failure: { kind: 'api', code: 'not-supported', message: type, path: null },
      });
    },
    readOnlySql: () => Promise.resolve({ ok: true, data: { result_type: 'TuplesOk', result: [] } }),
    explain: () => Promise.resolve({ ok: true, data: [] }),
    graphql: () => Promise.resolve({ ok: true, data: { data: { __type: null } } }),
  }) as unknown as HasuraClient;

const connect = async (client: HasuraClient = stubHasura()): Promise<Client> => {
  const context: ToolContext = {
    config: { endpoint: 'http://localhost:8299', adminSecret: 'fixture', projectDir: null },
    client,
    metadata: createMetadataReader(client),
    queryRoot: createQueryRootReader(client),
  };

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await createServer(context).connect(serverTransport);

  const mcp = new Client({ name: 'protocol-test', version: '0' });
  await mcp.connect(clientTransport);
  return mcp;
};

/** Every property the schema declares, nested ones as `parent.child`, so a
 *  renamed or dropped output field fails here and not in a consumer. */
const schemaKeys = (schema: unknown, prefix = ''): string[] => {
  if (typeof schema !== 'object' || schema === null) return [];
  const node = schema as { properties?: Record<string, unknown>; items?: unknown };
  if (node.items !== undefined) return schemaKeys(node.items, prefix);
  return Object.entries(node.properties ?? {}).flatMap(([key, value]) => [
    `${prefix}${key}`,
    ...schemaKeys(value, `${prefix}${key}.`),
  ]);
};

describe('tools/list', () => {
  let tools: Awaited<ReturnType<Client['listTools']>>['tools'];

  beforeAll(async () => {
    tools = (await (await connect()).listTools()).tools;
  });

  it('advertises every tool unconditionally', () => {
    // #17: a tool whose prerequisite is missing still appears and explains itself.
    expect(tools.map((t) => t.name).sort()).toEqual(['list_tables', 'server_info']);
  });

  it('marks every tool read-only, which is what lets a host auto-approve it', () => {
    for (const tool of tools) {
      expect(tool.annotations).toMatchObject({ readOnlyHint: true, openWorldHint: false });
    }
  });

  it('gives every tool a title and a description', () => {
    for (const tool of tools) {
      expect(tool.title ?? '').not.toBe('');
      expect((tool.description ?? '').length).toBeGreaterThan(40);
    }
  });

  it('declares an output schema for every tool, so results are validated', () => {
    for (const tool of tools) expect(tool.outputSchema).toBeDefined();
  });

  it('keeps the advertised surface stable', () => {
    // The tool surface is the public API: a diff here is an API change.
    // Sorted, so reordering registrations is not a false failure.
    expect(
      tools
        .map((t) => ({
          name: t.name,
          title: t.title,
          input: Object.keys((t.inputSchema.properties ?? {}) as Record<string, unknown>).sort(),
          output: schemaKeys(t.outputSchema).sort(),
        }))
        .sort((a, b) => a.name.localeCompare(b.name)),
    ).toMatchInlineSnapshot(`
      [
        {
          "input": [
            "limit",
            "prefix",
            "schema",
            "source",
          ],
          "name": "list_tables",
          "output": [
            "tables",
            "tables.graphqlName",
            "tables.name",
            "tables.schema",
            "totalMatched",
            "truncated",
          ],
          "title": "List tables",
        },
        {
          "input": [],
          "name": "server_info",
          "output": [
            "inconsistentCount",
            "metadataConsistent",
            "mutationsEnabled",
            "projectDir",
            "projectDirValid",
            "serverType",
            "sources",
            "sources.kind",
            "sources.name",
            "version",
          ],
          "title": "Server info",
        },
      ]
    `);
  });
});

describe('tools/call', () => {
  it('returns server_info as validated structured content', async () => {
    const result = await (await connect()).callTool({ name: 'server_info', arguments: {} });

    expect(result.isError ?? false).toBe(false);
    expect(result.structuredContent).toMatchObject({
      version: 'v2.48.5',
      serverType: 'ce',
      sources: [{ name: 'default', kind: 'postgres' }],
      mutationsEnabled: false,
    });
  });

  it('reports an absent project directory rather than hiding the drift tools', async () => {
    const result = await (await connect()).callTool({ name: 'server_info', arguments: {} });

    expect(result.structuredContent).toMatchObject({ projectDir: null, projectDirValid: false });
  });

  it('lists tables sorted by schema then name', async () => {
    const result = await (await connect()).callTool({ name: 'list_tables', arguments: {} });

    expect(result.structuredContent).toMatchObject({
      tables: [
        { schema: 'billing', name: 'ledger' },
        { schema: 'public', name: 'invoice' },
        { schema: 'public', name: 'patient_consent' },
      ],
      truncated: false,
      totalMatched: 3,
    });
  });

  it('filters by schema', async () => {
    const result = await (
      await connect()
    ).callTool({
      name: 'list_tables',
      arguments: { schema: 'billing' },
    });

    expect(result.structuredContent).toMatchObject({ totalMatched: 1 });
  });

  it('filters by prefix', async () => {
    const result = await (
      await connect()
    ).callTool({
      name: 'list_tables',
      arguments: { prefix: 'patient' },
    });

    expect(result.structuredContent).toMatchObject({
      tables: [{ schema: 'public', name: 'patient_consent' }],
      totalMatched: 1,
    });
  });

  it('caps and reports the full match count, never silently truncating', async () => {
    const result = await (
      await connect()
    ).callTool({
      name: 'list_tables',
      arguments: { limit: 1 },
    });

    expect(result.structuredContent).toMatchObject({ truncated: true, totalMatched: 3 });
    expect((result.structuredContent as { tables: unknown[] }).tables).toHaveLength(1);
  });

  it('surfaces an engine failure as isError, not as an empty result', async () => {
    const failing = {
      ...stubHasura(),
      metadata: () =>
        Promise.resolve({ ok: false, failure: { kind: 'unauthorized', detail: 'denied' } }),
    } as unknown as HasuraClient;

    const result = await (await connect(failing)).callTool({ name: 'list_tables', arguments: {} });

    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain('HASURA_ADMIN_SECRET');
  });

  it('reports the GraphQL name beside the database name', async () => {
    const named = {
      ...stubHasura(),
      graphql: () =>
        Promise.resolve({
          ok: true,
          data: {
            data: {
              __type: {
                fields: [
                  {
                    name: 'patientConsent',
                    description: 'fetch data from the table: "patient_consent"',
                    args: [],
                    type: { kind: 'OBJECT', name: 'PatientConsent', ofType: null },
                  },
                ],
              },
            },
          },
        }),
    } as unknown as HasuraClient;

    const result = await (
      await connect(named)
    ).callTool({
      name: 'list_tables',
      arguments: { prefix: 'patient' },
    });

    expect(result.structuredContent).toMatchObject({
      tables: [{ schema: 'public', name: 'patient_consent', graphqlName: 'patientConsent' }],
    });
  });

  // Hasura applies `custom_root_fields.select` on top of `custom_name`: with both
  // set, only the aggregate and by-pk fields keep the `custom_name` stem. Reading
  // `custom_name` here would name a field that does not exist.
  it('takes the GraphQL name from metadata, preferring custom_root_fields over custom_name', async () => {
    const configured = {
      ...stubHasura(),
      metadata: (type: string) =>
        type === 'export_metadata'
          ? Promise.resolve({
              ok: true,
              data: {
                version: 3,
                sources: [
                  {
                    name: 'default',
                    kind: 'postgres',
                    tables: [
                      {
                        table: { schema: 'billing', name: 'ledger' },
                        configuration: {
                          custom_name: 'ledgerEntries',
                          custom_root_fields: { select: 'bookkeeping' },
                        },
                      },
                    ],
                  },
                ],
              },
            })
          : Promise.resolve({
              ok: false,
              failure: { kind: 'api', code: 'not-supported', message: type, path: null },
            }),
    } as unknown as HasuraClient;

    const result = await (await connect(configured)).callTool({ name: 'list_tables' });

    expect(result.structuredContent).toMatchObject({
      tables: [{ schema: 'billing', name: 'ledger', graphqlName: 'bookkeeping' }],
    });
  });

  // The stub answers introspection with `__type: null`, so this resolves on
  // metadata alone — a renamed table keeps its GraphQL name when introspection
  // is unavailable.
  it('resolves a configured name without introspection', async () => {
    const configured = {
      ...stubHasura(),
      metadata: (type: string) =>
        type === 'export_metadata'
          ? Promise.resolve({
              ok: true,
              data: {
                version: 3,
                sources: [
                  {
                    name: 'default',
                    kind: 'postgres',
                    tables: [
                      {
                        table: { schema: 'billing', name: 'ledger' },
                        configuration: { custom_name: 'ledgerEntries' },
                      },
                    ],
                  },
                ],
              },
            })
          : Promise.resolve({
              ok: false,
              failure: { kind: 'api', code: 'not-supported', message: type, path: null },
            }),
      graphql: () =>
        Promise.resolve({ ok: false, failure: { kind: 'unreachable', detail: 'down' } }),
    } as unknown as HasuraClient;

    const result = await (await connect(configured)).callTool({ name: 'list_tables' });

    expect(result.isError ?? false).toBe(false);
    expect(result.structuredContent).toMatchObject({
      tables: [{ schema: 'billing', name: 'ledger', graphqlName: 'ledgerEntries' }],
    });
  });

  it('reports a null GraphQL name rather than echoing the database name', async () => {
    const result = await (
      await connect()
    ).callTool({
      name: 'list_tables',
      arguments: { prefix: 'patient' },
    });

    expect(result.structuredContent).toMatchObject({
      tables: [{ name: 'patient_consent', graphqlName: null }],
    });
  });

  it('introspects once for two calls inside the cache window', async () => {
    let calls = 0;
    const counting = {
      ...stubHasura(),
      graphql: () => {
        calls += 1;
        return Promise.resolve({ ok: true, data: { data: { __type: null } } });
      },
    } as unknown as HasuraClient;
    const mcp = await connect(counting);

    await mcp.callTool({ name: 'list_tables', arguments: {} });
    await mcp.callTool({ name: 'list_tables', arguments: {} });

    expect(calls).toBe(1);
  });

  it('still returns the table list when introspection fails', async () => {
    const broken = {
      ...stubHasura(),
      graphql: () =>
        Promise.resolve({ ok: false, failure: { kind: 'unreachable', detail: 'down' } }),
    } as unknown as HasuraClient;

    const result = await (await connect(broken)).callTool({ name: 'list_tables', arguments: {} });

    expect(result.isError ?? false).toBe(false);
    expect(result.structuredContent).toMatchObject({ totalMatched: 3 });
  });

  it('names an unknown source rather than returning an empty list', async () => {
    const result = await (
      await connect()
    ).callTool({
      name: 'list_tables',
      arguments: { source: 'warehouse' },
    });

    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain('warehouse');
  });

  it('returns an empty list for a source that genuinely has no tracked tables', async () => {
    const empty = {
      ...stubHasura(),
      metadata: (type: string) =>
        type === 'export_metadata'
          ? Promise.resolve({
              ok: true,
              data: { version: 3, sources: [{ name: 'default', kind: 'postgres', tables: [] }] },
            })
          : Promise.resolve({
              ok: false,
              failure: { kind: 'api', code: 'not-supported', message: type, path: null },
            }),
    } as unknown as HasuraClient;

    const result = await (await connect(empty)).callTool({ name: 'list_tables', arguments: {} });

    expect(result.isError ?? false).toBe(false);
    expect(result.structuredContent).toMatchObject({ tables: [], totalMatched: 0 });
  });

  const withSources = (sources: unknown[]): HasuraClient =>
    ({
      ...stubHasura(),
      metadata: (type: string) =>
        type === 'export_metadata'
          ? Promise.resolve({ ok: true, data: { version: 3, sources } })
          : Promise.resolve({
              ok: false,
              failure: { kind: 'api', code: 'not-supported', message: type, path: null },
            }),
    }) as unknown as HasuraClient;

  it('answers from the requested source when the instance has several', async () => {
    const client = withSources([
      { name: 'first', kind: 'postgres', tables: [{ table: { schema: 'public', name: 'alpha' } }] },
      { name: 'second', kind: 'postgres', tables: [{ table: { schema: 'public', name: 'beta' } }] },
    ]);

    const result = await (
      await connect(client)
    ).callTool({ name: 'list_tables', arguments: { source: 'second' } });

    expect(result.structuredContent).toMatchObject({
      tables: [{ schema: 'public', name: 'beta' }],
      totalMatched: 1,
    });
  });

  it('refuses a source whose tables are not identified by schema and name', async () => {
    const client = withSources([
      {
        name: 'default',
        kind: 'bigquery',
        tables: [{ table: { dataset: 'analytics', name: 'events' } }],
      },
    ]);

    const result = await (await connect(client)).callTool({ name: 'list_tables', arguments: {} });

    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain('bigquery');
  });

  it('makes no pg-prefixed metadata call, so a non-Postgres source still answers', async () => {
    const calls: string[] = [];
    const recording = {
      ...stubHasura(),
      metadata: (type: string) => {
        calls.push(type);
        return type === 'export_metadata'
          ? Promise.resolve({
              ok: true,
              data: {
                version: 3,
                sources: [
                  {
                    name: 'default',
                    kind: 'mssql',
                    tables: [{ table: { schema: 'dbo', name: 'invoice' } }],
                  },
                ],
              },
            })
          : Promise.resolve({
              ok: false,
              failure: { kind: 'api', code: 'not-supported', message: type, path: null },
            });
      },
    } as unknown as HasuraClient;

    const result = await (
      await connect(recording)
    ).callTool({
      name: 'list_tables',
      arguments: {},
    });

    expect(calls.some((c) => c.startsWith('pg_'))).toBe(false);
    expect(result.structuredContent).toMatchObject({
      tables: [{ schema: 'dbo', name: 'invoice' }],
    });
  });
});
