import { z } from 'zod';

import { cap } from '../budget.js';
import { buildNameMap, lookupByNormalised, lookupTable } from '../graphql/name-map.js';
import type { ToolContext } from '../server.js';
import {
  allTables,
  configuredQueryField,
  findSource,
  tableKey,
  type TableName,
} from '../metadata.js';
import { fromFailure, toolError, toolOk, type ToolResult } from './result.js';

export const listTablesInput = z.object({
  schema: z.string().optional().describe('Restrict to one schema. Omit for all.'),
  prefix: z.string().optional().describe('Only tables whose name starts with this.'),
  source: z.string().default('default').describe('Data source name, from server_info.'),
  limit: z.number().int().min(1).max(500).default(200),
});

export const listTablesOutput = z.object({
  tables: z.array(
    z.object({
      schema: z.string(),
      name: z.string(),
      graphqlName: z
        .string()
        .nullable()
        .describe('The name to write in a GraphQL query. Null means it could not be read.'),
    }),
  ),
  truncated: z.boolean(),
  totalMatched: z.number(),
});

export const listTablesDescription =
  'Every table tracked by this Hasura instance, with both its database name and the name it is ' +
  'queried by in GraphQL — the GraphQL one is what a query must use. The orientation call for ' +
  'an unfamiliar database, and the way to find the exact name to pass to describe_table. ' +
  'Returns tracked tables only — a table that exists in the database but is untracked is not ' +
  'queryable through GraphQL and does not appear here.';

export type ListTablesArgs = z.infer<typeof listTablesInput>;

const bySchemaThenName = (a: TableName, b: TableName): number =>
  a.schema === b.schema ? a.name.localeCompare(b.name) : a.schema.localeCompare(b.schema);

const hasSchemaAndName = (table: unknown): table is TableName =>
  typeof table === 'object' &&
  table !== null &&
  typeof (table as Record<string, unknown>).schema === 'string' &&
  typeof (table as Record<string, unknown>).name === 'string';

const matching =
  (args: ListTablesArgs) =>
  (table: TableName): boolean =>
    (args.schema === undefined || table.schema === args.schema) &&
    (args.prefix === undefined || table.name.startsWith(args.prefix));

export const runListTables = async (
  context: ToolContext,
  args: ListTablesArgs,
): Promise<ToolResult> => {
  const metadata = await context.metadata.read();
  if (!metadata.ok) return fromFailure(metadata.failure);

  const source = findSource(metadata.data, args.source);
  if (source === undefined) {
    const names = (metadata.data.sources ?? []).map((s) => s.name).join(', ');
    return toolError(
      `No data source named '${args.source}'. This instance has: ${names || 'none'}.`,
    );
  }

  const tables: unknown[] = allTables(source);
  if (!tables.every(hasSchemaAndName)) {
    return toolError(
      `This tool cannot express table identifiers for a '${source.kind}' source: its tables are ` +
        'not identified by a schema and a name.',
    );
  }

  // Deriving the list from query_root field names instead would drop a table
  // named e.g. `payment_stream`, break under per-table root-field renaming, and
  // hide insert-only tables.
  const matched = tables.filter(matching(args)).sort(bySchemaThenName);

  const { items, truncated, totalMatched } = cap(matched, args.limit);

  // Where metadata names the field it is the field, so it is read first: it is
  // declared configuration rather than prose, and it resolves even when
  // introspection is unavailable. It covers only renamed tables — metadata is
  // silent about a table that was never customised.
  const configured = new Map<string, string>();
  for (const entry of source.tables ?? []) {
    const field = configuredQueryField(entry);
    if (field !== null) configured.set(tableKey(entry.table), field);
  }

  const queryRoot = await context.queryRoot.read();
  // Losing introspection costs the GraphQL names, not the answer: the database
  // names are already known and are what describe_table takes.
  const fields = queryRoot.ok ? queryRoot.data : [];
  const nameMap = buildNameMap(fields);

  return toolOk({
    tables: items.map((table) => ({
      schema: table.schema,
      name: table.name,
      graphqlName:
        configured.get(tableKey(table)) ??
        (lookupTable(nameMap, table) ?? lookupByNormalised(nameMap, fields, table))?.queryField ??
        null,
    })),
    truncated,
    totalMatched,
  });
};
