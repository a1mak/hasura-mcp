import { describe, expect, it } from 'vitest';

import {
  classifyApiError,
  collectGraphqlErrors,
  describeFailure,
  type HasuraFailure,
} from '../../src/hasura/errors.js';

describe('classifyApiError', () => {
  it('reads the engine error shape', () => {
    expect(
      classifyApiError(
        { error: 'no such table', code: 'not-exists', path: '$.args' },
        400,
        '/v1/metadata',
      ),
    ).toEqual({ kind: 'api', code: 'not-exists', message: 'no such table', path: '$.args' });
  });

  it('separates auth failures, which need a different fix from the user', () => {
    expect(
      classifyApiError({ error: 'secret required', code: 'access-denied' }, 401, '/v1/metadata'),
    ).toMatchObject({ kind: 'unauthorized' });
  });

  it('treats any 401 as auth even when the code is unfamiliar', () => {
    expect(
      classifyApiError({ error: 'nope', code: 'something-new' }, 401, '/v1/metadata'),
    ).toMatchObject({
      kind: 'unauthorized',
    });
  });

  // Verified on v2.48.5 with HASURA_GRAPHQL_ENABLED_APIS=graphql: /v1/metadata,
  // /v2/query and /v1/graphql/explain all answer this, while /v1/graphql keeps
  // working. The same shape comes from a proxy that does not forward the path.
  it('separates an API the instance does not serve from an error it returned', () => {
    expect(
      classifyApiError(
        { error: 'resource does not exist', path: '$', code: 'not-found' },
        404,
        '/v1/metadata',
      ),
    ).toEqual({ kind: 'api-unavailable', path: '/v1/metadata' });
  });

  // A missing table answers `not-exists`, not `not-found`, so the two never
  // collide. Treating this as an absent endpoint would send the caller after
  // the wrong fix.
  it('leaves a missing table as an ordinary API error', () => {
    expect(
      classifyApiError(
        {
          error: 'table "nope" does not exist in source: default',
          code: 'not-exists',
          path: '$.args',
        },
        400,
        '/v1/metadata',
      ),
    ).toMatchObject({ kind: 'api', code: 'not-exists' });
  });

  it('needs both the status and the code before it blames the endpoint', () => {
    expect(
      classifyApiError({ error: 'gone', code: 'not-found' }, 400, '/v1/metadata'),
    ).toMatchObject({ kind: 'api', code: 'not-found' });
  });

  it('survives a body that is not the shape we expect', () => {
    expect(classifyApiError('a string', 500, '/v1/metadata')).toEqual({
      kind: 'api',
      code: 'unknown',
      message: 'Hasura returned HTTP 500',
      path: null,
    });
  });
});

describe('collectGraphqlErrors', () => {
  it('pulls the code out of extensions, where Hasura puts it', () => {
    expect(
      collectGraphqlErrors({
        errors: [{ message: 'field not found', extensions: { code: 'validation-failed' } }],
      }),
    ).toEqual([{ message: 'field not found', code: 'validation-failed', path: null }]);
  });

  it('returns nothing for a successful body', () => {
    expect(collectGraphqlErrors({ data: { x: 1 } })).toEqual([]);
  });
});

describe('describeFailure', () => {
  const cases: [HasuraFailure, string][] = [
    [{ kind: 'unreachable', detail: 'ECONNREFUSED' }, 'not the /v1/graphql path'],
    [{ kind: 'unauthorized', detail: 'denied' }, 'HASURA_ADMIN_SECRET'],
    [{ kind: 'api', code: 'x', message: 'boom', path: '$.args' }, 'boom (at $.args)'],
    [{ kind: 'api-unavailable', path: '/v1/metadata' }, 'HASURA_GRAPHQL_ENABLED_APIS'],
    [
      { kind: 'graphql', errors: [{ message: 'bad field', code: null, path: '$.sel' }] },
      'bad field (at $.sel)',
    ],
  ];

  it.each(cases)('names the next move for %o', (failure, expected) => {
    expect(describeFailure(failure)).toContain(expected);
  });

  it('names the path, the server flag and the proxy case for an absent API', () => {
    const text = describeFailure({ kind: 'api-unavailable', path: '/v1/metadata' });

    expect(text).toContain('/v1/metadata');
    expect(text).toContain('HASURA_GRAPHQL_ENABLED_APIS');
    expect(text).toMatch(/prox/i);
  });

  // Verified on v2.48.5: with only `metadata` listed, /v1/graphql answers 404;
  // with only `graphql`, the other three do. Naming the wrong one sends the
  // reader to change a flag that was already correct.
  it.each([
    ['/v1/metadata', 'metadata'],
    ['/v2/query', 'metadata'],
    ['/v1/graphql/explain', 'metadata'],
    ['/v1/graphql', 'graphql'],
  ])('names the API that actually serves %s', (path, api) => {
    const text = describeFailure({ kind: 'api-unavailable', path });

    expect(text).toContain(path);
    expect(text).toContain(`HASURA_GRAPHQL_ENABLED_APIS must list \`${api}\``);
  });

  it('claims no particular API for a path it does not know', () => {
    const text = describeFailure({ kind: 'api-unavailable', path: '/v1/something-new' });

    expect(text).toContain('/v1/something-new');
    expect(text).toContain('HASURA_GRAPHQL_ENABLED_APIS');
    expect(text).not.toMatch(/must list `/);
  });

  it('omits the location when there is none', () => {
    expect(describeFailure({ kind: 'api', code: 'x', message: 'boom', path: null })).toBe('boom');
  });
});
