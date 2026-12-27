import { createCachedReader, type CacheOptions, type CachedReader } from './cache.js';
import type { HasuraResult } from './hasura/errors.js';

export type TableName = { readonly schema: string; readonly name: string };

/**
 * Every root field Hasura lets a table rename. Verified against v2.48.5 by
 * setting all eleven at once and reading them back: the engine keeps exactly
 * these and drops any other key silently, reporting success.
 */
export type CustomRootFields = {
  readonly select?: string;
  readonly select_by_pk?: string;
  readonly select_aggregate?: string;
  readonly select_stream?: string;
  readonly insert?: string;
  readonly insert_one?: string;
  readonly update?: string;
  readonly update_by_pk?: string;
  readonly update_many?: string;
  readonly delete?: string;
  readonly delete_by_pk?: string;
};

export type TableConfiguration = {
  readonly custom_name?: string;
  readonly custom_root_fields?: CustomRootFields;
  readonly column_config?: unknown;
  readonly custom_column_names?: unknown;
};

export type MetadataTable = {
  readonly table: TableName;
  readonly configuration?: TableConfiguration;
  readonly select_permissions?: readonly { readonly role: string }[];
  readonly insert_permissions?: readonly { readonly role: string }[];
  readonly update_permissions?: readonly { readonly role: string }[];
  readonly delete_permissions?: readonly { readonly role: string }[];
  readonly computed_fields?: readonly { readonly name: string }[];
  readonly event_triggers?: readonly { readonly name: string }[];
};

export type MetadataSource = {
  readonly name: string;
  readonly kind: string;
  readonly tables?: readonly MetadataTable[];
};

export type Metadata = {
  readonly version: number;
  readonly sources?: readonly MetadataSource[];
  readonly actions?: readonly { readonly name: string }[];
  readonly remote_schemas?: readonly { readonly name: string }[];
  readonly cron_triggers?: readonly { readonly name: string }[];
};

/** The single call this reader makes. Stated non-generically so the dependency
 *  is the one method, and a test double is a plain object rather than a cast. */
export type MetadataFetcher = {
  readonly metadata: (type: string) => Promise<HasuraResult<Metadata>>;
};

export type MetadataReader = CachedReader<Metadata>;

export const createMetadataReader = (
  client: MetadataFetcher,
  options: CacheOptions = {},
): MetadataReader => createCachedReader(() => client.metadata('export_metadata'), options);

/**
 * The select root field exactly as metadata declares it, or null where metadata
 * declares none and only introspection can say.
 *
 * Both names are used verbatim. Verified on v2.48.5 under `graphql-default`,
 * where an untouched `billing.ledger` surfaces as `billingLedger`: a
 * `custom_name` of `ledger_entries_SNAKE` still produced exactly that field.
 * The convention reshapes only the suffixes it appends.
 *
 * `custom_root_fields.select` wins because it renames the select field alone,
 * while `custom_name` renames the stem every generated field and type is built
 * from. With both set the select field is the former and the aggregate and
 * by-pk fields keep the latter.
 */
export const configuredQueryField = (table: MetadataTable): string | null =>
  table.configuration?.custom_root_fields?.select ?? table.configuration?.custom_name ?? null;

export const tableKey = (table: TableName): string => `${table.schema}.${table.name}`;

export const findSource = (metadata: Metadata, name: string): MetadataSource | undefined =>
  metadata.sources?.find((source) => source.name === name);

export const findTable = (
  source: MetadataSource | undefined,
  table: TableName,
): MetadataTable | undefined =>
  source?.tables?.find((t) => t.table.name === table.name && t.table.schema === table.schema);

export const allTables = (source: MetadataSource | undefined): TableName[] =>
  (source?.tables ?? []).map((entry) => entry.table);

const PERMISSION_KEYS = [
  ['select_permissions', 'select'],
  ['insert_permissions', 'insert'],
  ['update_permissions', 'update'],
  ['delete_permissions', 'delete'],
] as const;

export type Operation = 'select' | 'insert' | 'update' | 'delete';

/** Role → operations it holds on this table, from metadata alone. */
export const permissionMatrix = (table: MetadataTable): Record<string, Operation[]> => {
  const matrix: Record<string, Operation[]> = {};

  for (const [key, operation] of PERMISSION_KEYS) {
    for (const entry of table[key] ?? []) {
      matrix[entry.role] = [...(matrix[entry.role] ?? []), operation];
    }
  }

  return matrix;
};
