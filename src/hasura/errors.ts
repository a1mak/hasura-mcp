import { match } from 'ts-pattern';

export type GraphqlError = {
  readonly message: string;
  readonly code: string | null;
  readonly path: string | null;
};

export type HasuraFailure =
  /** The endpoint could not be reached at all — wrong URL, engine down, DNS. */
  | { readonly kind: 'unreachable'; readonly detail: string }
  | { readonly kind: 'unauthorized'; readonly detail: string }
  /** The endpoint answered, but does not serve this API at all. */
  | { readonly kind: 'api-unavailable'; readonly path: string }
  /** A metadata or query API call the engine understood and refused. */
  | {
      readonly kind: 'api';
      readonly code: string;
      readonly message: string;
      readonly path: string | null;
    }
  | { readonly kind: 'graphql'; readonly errors: readonly GraphqlError[] };

export type HasuraResult<T> =
  { readonly ok: true; readonly data: T } | { readonly ok: false; readonly failure: HasuraFailure };

export const ok = <T>(data: T): HasuraResult<T> => ({ ok: true, data });
export const err = <T>(failure: HasuraFailure): HasuraResult<T> => ({ ok: false, failure });

type ApiErrorBody = { error?: unknown; code?: unknown; path?: unknown };
type GraphqlBody = { errors?: { message?: unknown; path?: unknown; extensions?: unknown }[] };

const asString = (value: unknown): string | null => (typeof value === 'string' ? value : null);

const AUTH_CODES = new Set(['access-denied', 'invalid-headers', 'unauthorized']);

/**
 * `requestPath` is the path the client asked for, which the body never carries.
 * Without it a 404 cannot be told from an error about the request's contents.
 */
export const classifyApiError = (
  body: unknown,
  status: number,
  requestPath: string,
): HasuraFailure => {
  const { error, code, path } = (body ?? {}) as ApiErrorBody;
  const message = asString(error) ?? `Hasura returned HTTP ${String(status)}`;
  const errorCode = asString(code) ?? 'unknown';

  if (AUTH_CODES.has(errorCode) || status === 401) {
    return { kind: 'unauthorized', detail: message };
  }
  // A table or source the instance does not have answers `not-exists`, so this
  // pair means the endpoint itself is absent rather than the thing asked for.
  if (status === 404 && errorCode === 'not-found') {
    return { kind: 'api-unavailable', path: requestPath };
  }
  return { kind: 'api', code: errorCode, message, path: asString(path) };
};

export const collectGraphqlErrors = (body: unknown): readonly GraphqlError[] => {
  const { errors } = (body ?? {}) as GraphqlBody;
  if (!Array.isArray(errors)) return [];

  return errors.map((entry) => {
    const extensions = (entry.extensions ?? {}) as { code?: unknown; path?: unknown };
    return {
      message: asString(entry.message) ?? 'Unknown GraphQL error',
      code: asString(extensions.code),
      path: asString(entry.path) ?? asString(extensions.path),
    };
  });
};

/**
 * Which `HASURA_GRAPHQL_ENABLED_APIS` entry serves each path this client calls.
 * Verified on v2.48.5: with only `metadata` listed, `/v1/graphql` answers 404;
 * with only `graphql`, the other three do. Explain and `/v2/query` belong to
 * `metadata` despite their names.
 */
const SERVED_BY: Readonly<Record<string, string>> = {
  '/v1/graphql': 'graphql',
  '/v1/metadata': 'metadata',
  '/v2/query': 'metadata',
  '/v1/graphql/explain': 'metadata',
};

/** One sentence a tool can hand to an agent, naming the next move where there is one. */
export const describeFailure = (failure: HasuraFailure): string =>
  match(failure)
    .with(
      { kind: 'unreachable' },
      (f) =>
        `Could not reach the Hasura endpoint (${f.detail}). Check HASURA_ENDPOINT is the base URL ` +
        `of a running instance, not the /v1/graphql path.`,
    )
    .with(
      { kind: 'unauthorized' },
      (f) => `Hasura rejected the admin secret (${f.detail}). Check HASURA_ADMIN_SECRET.`,
    )
    .with({ kind: 'api-unavailable' }, (f) => {
      const api = SERVED_BY[f.path];
      const flag =
        api === undefined
          ? 'HASURA_GRAPHQL_ENABLED_APIS may not list the API that serves it'
          : `HASURA_GRAPHQL_ENABLED_APIS must list \`${api}\``;

      return (
        `This Hasura instance does not serve ${f.path} (HTTP 404). Either the engine was ` +
        `started without that API — ${flag} — or a proxy in front of the endpoint does not ` +
        `forward the path. Other Hasura endpoints can work while this one does not, so ` +
        `retrying with different arguments will not help.`
      );
    })
    .with({ kind: 'api' }, (f) => (f.path === null ? f.message : `${f.message} (at ${f.path})`))
    .with({ kind: 'graphql' }, (f) =>
      f.errors.map((e) => (e.path === null ? e.message : `${e.message} (at ${e.path})`)).join('; '),
    )
    .exhaustive();
