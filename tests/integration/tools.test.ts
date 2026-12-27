import { describe, expect, it } from 'vitest';

import { createQueryRootReader } from '../../src/graphql/introspect.js';
import { createClient } from '../../src/hasura/client.js';
import { createMetadataReader } from '../../src/metadata.js';
import { runListTables } from '../../src/tools/list-tables.js';
import { runServerInfo } from '../../src/tools/server-info.js';
import type { ToolContext } from '../../src/server.js';

const contextFor = (projectDir: string | null = null): ToolContext => {
  const config = {
    endpoint: process.env.HASURA_TEST_ENDPOINT ?? 'http://localhost:8299',
    adminSecret: process.env.HASURA_TEST_ADMIN_SECRET ?? 'fixture',
    projectDir,
  };
  const client = createClient(config);
  return {
    config,
    client,
    metadata: createMetadataReader(client),
    queryRoot: createQueryRootReader(client),
  };
};

const structured = (result: { structuredContent?: Record<string, unknown> }) =>
  result.structuredContent ?? {};

describe('server_info against a live engine', () => {
  it('reports the version, edition and the source names other tools accept', async () => {
    const result = await runServerInfo(contextFor());

    expect(result.isError ?? false).toBe(false);
    expect(structured(result)).toMatchObject({
      serverType: 'ce',
      sources: [{ name: 'default', kind: 'postgres' }],
      metadataConsistent: true,
      inconsistentCount: 0,
    });
    expect(structured(result).version).toMatch(/^v2\./);
  });

  it('rejects an invalid project directory rather than claiming it works', async () => {
    const result = await runServerInfo(contextFor('/definitely/not/a/hasura/project'));

    expect(structured(result)).toMatchObject({
      projectDir: '/definitely/not/a/hasura/project',
      projectDirValid: false,
    });
  });

  it('reports a bad admin secret as an auth failure naming the variable to fix', async () => {
    const config = {
      endpoint: process.env.HASURA_TEST_ENDPOINT ?? 'http://localhost:8299',
      adminSecret: 'wrong',
      projectDir: null,
    };
    const client = createClient(config);
    const result = await runServerInfo({
      config,
      client,
      metadata: createMetadataReader(client),
      queryRoot: createQueryRootReader(client),
    });

    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain('HASURA_ADMIN_SECRET');
  });
});

describe('list_tables against a live engine', () => {
  it('finds the tracked fixture table', async () => {
    const result = await runListTables(contextFor(), { source: 'default', limit: 200 });

    expect(result.isError ?? false).toBe(false);
    expect(structured(result).tables).toContainEqual({
      schema: 'public',
      name: 'patient_consent',
      graphqlName: 'patient_consent',
    });
  });

  it('omits a table that exists in the database but is not tracked', async () => {
    const result = await runListTables(contextFor(), { source: 'default', limit: 200 });
    const names = (structured(result).tables as { name: string }[]).map((t) => t.name);

    expect(names).not.toContain('untracked_by_design');
  });

  it('names the sources that exist when asked for an unknown one', async () => {
    const result = await runListTables(contextFor(), { source: 'nope', limit: 200 });

    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain('nope');
    expect(JSON.stringify(result.content)).toContain('default');
  });

  it('filters by prefix', async () => {
    const all = await runListTables(contextFor(), { source: 'default', limit: 200 });
    const filtered = await runListTables(contextFor(), {
      source: 'default',
      limit: 200,
      prefix: 'patient',
    });

    expect(structured(filtered).totalMatched).toBeLessThanOrEqual(
      structured(all).totalMatched as number,
    );
    expect(structured(filtered).tables).toContainEqual({
      schema: 'public',
      name: 'patient_consent',
      graphqlName: 'patient_consent',
    });
  });

  it('reports a GraphQL name for every table it lists', async () => {
    const result = await runListTables(contextFor(), {
      schema: 'public',
      source: 'default',
      limit: 200,
    });
    const { tables } = structured(result) as {
      tables: { name: string; graphqlName: string | null }[];
    };

    // The public tables use hasura-default, where the two names coincide — what
    // this pins is that the name was resolved at all, not that it was transformed.
    expect(tables.length).toBeGreaterThan(0);
    for (const table of tables) expect(table.graphqlName).not.toBeNull();
    expect(tables.find((t) => t.name === 'patient_consent')?.graphqlName).toBe('patient_consent');
  });

  it('resolves a schema-qualified table to a GraphQL name that differs from its database name', async () => {
    const result = await runListTables(contextFor(), { source: 'default', limit: 200 });
    const { tables } = structured(result) as {
      tables: { schema: string; name: string; graphqlName: string | null }[];
    };

    expect(tables).toContainEqual({
      schema: 'billing',
      name: 'ledger',
      graphqlName: 'ledgerEntries',
    });
    expect(tables.find((t) => t.name === 'ledger')?.graphqlName).not.toBe('ledger');
  });

  it('filters to one schema when two are tracked', async () => {
    const result = await runListTables(contextFor(), {
      schema: 'billing',
      source: 'default',
      limit: 200,
    });

    expect(structured(result).tables).toEqual([
      { schema: 'billing', name: 'invoice', graphqlName: 'invoicesFeed' },
      { schema: 'billing', name: 'ledger', graphqlName: 'ledgerEntries' },
    ]);
  });

  // The engine generates `invoicesFeed` for the select field and keeps the
  // `custom_name` stem for the other two, so reading `custom_name` would report
  // `invoiceRecords` — a field no query can use.
  it('prefers custom_root_fields.select over custom_name', async () => {
    const result = await runListTables(contextFor(), { source: 'default', limit: 200 });
    const { tables } = structured(result) as {
      tables: { name: string; graphqlName: string | null }[];
    };

    expect(tables.find((t) => t.name === 'invoice')?.graphqlName).toBe('invoicesFeed');
  });

  it('does not list the computed field as if it were a table', async () => {
    const result = await runListTables(contextFor(), { source: 'default', limit: 200 });
    const names = (structured(result).tables as { name: string }[]).map((t) => t.name);

    expect(names).not.toContain('is_active');
    expect(names).not.toContain('consent_is_active');
  });
});
