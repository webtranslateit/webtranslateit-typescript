import { describe, expect, it } from 'vitest';
import {
  API_VERSION,
  ApiError,
  AuthenticationError,
  ConflictError,
  ConnectionError,
  InvalidRequestError,
  NotFoundError,
  PayloadTooLargeError,
  PaymentRequiredError,
  PermissionDeniedError,
  RateLimitError,
  ServerError,
  VERSION,
} from '../src/index.js';
import { FetchError, ResponseError } from '../src/generated/index.js';
import { apiError, json, mockClient } from './helpers.js';

const token = { id: 1, name: 'CI', kind: 'integration', scope: 'write', prefix: 'wti_x', owner_type: 'project',
  owner_id: 5, organization_id: 9, expires_at: null, created_at: '2026-12-01T00:00:00Z' };
const segment = { id: 3, key: 'hello', context: null, plural: false, status: 'current', file_id: null,
  developer_comment: null, labels: [], created_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T00:00:00Z' };

describe('client', () => {
  it('sends the token, a User-Agent, and parses models', async () => {
    const { client, calls } = mockClient([json(token)]);
    const result = await client.tokens.getToken();
    expect(result.ownerId).toBe(5);
    expect(calls[0]!.url).toBe('https://webtranslateit.com/api/v2/token');
    expect(calls[0]!.headers.get('authorization')).toBe('Bearer wti_test');
    expect(calls[0]!.headers.get('user-agent')).toBe(`webtranslateit-typescript/${VERSION}`);
    expect(API_VERSION).toBe('2.0.0-beta.1');
  });

  it('exposes locales', async () => {
    const locale = { id: 1, code: 'fr', name: 'French', source: false, direction: 'ltr', parent_code: null, plural_forms: ['one', 'other'] };
    const { client, calls } = mockClient([json({ data: [locale], has_more: false, next_cursor: null })]);
    const page = await client.locales.listLocales({ projectId: 5 });
    expect(page.data[0]!.code).toBe('fr');
    expect(calls[0]!.url).toBe('https://webtranslateit.com/api/v2/projects/5/locales');
  });

  it('honours baseUrl', async () => {
    const { client, calls } = mockClient([json(token)], { baseUrl: 'http://localhost:3000/api/v2/' });
    await client.tokens.getToken();
    expect(calls[0]!.url).toBe('http://localhost:3000/api/v2/token');
  });
});

describe('errors', () => {
  it.each([
    [400, InvalidRequestError], [401, AuthenticationError], [402, PaymentRequiredError],
    [403, PermissionDeniedError], [404, NotFoundError], [409, ConflictError], [412, ConflictError],
    [413, PayloadTooLargeError], [422, InvalidRequestError], [500, ServerError],
  ])('maps %i to %o', async (status, Klass) => {
    const { client } = mockClient([apiError(status, 'some_code', { details: [{ code: 'invalid_parameter', message: 'bad', field: 'limit', import_id: null }] })]);
    const error = await client.projects.getProject({ projectId: 1 }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Klass);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).not.toBeInstanceOf(ResponseError);
    expect(error).not.toBeInstanceOf(FetchError);
    expect(error).toMatchObject({
      status, code: 'some_code', message: 'some_code happened', requestId: 'req_1',
      details: [{ code: 'invalid_parameter', message: 'bad', field: 'limit', importId: null }],
    });
  });

  it('maps an exhausted 429 to RateLimitError with retryAfter', async () => {
    const { client } = mockClient([apiError(429, 'rate_limited', { headers: { 'Retry-After': '7' } })], { maxRetries: 0 });
    const error = await client.tokens.getToken().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RateLimitError);
    expect(error).toMatchObject({ retryAfter: 7 });
  });

  it('copes with a body that is not JSON', async () => {
    const { client } = mockClient([new Response('<html>Bad gateway</html>', { status: 418, headers: { 'X-Request-Id': 'abc' } })]);
    const error = await client.tokens.getToken().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status: 418, code: 'unknown', requestId: 'abc' });
  });
});

describe('retries', () => {
  it('waits Retry-After on 429, then succeeds', async () => {
    const { client, calls, sleeps } = mockClient([apiError(429, 'rate_limited', { headers: { 'Retry-After': '2' } }), json(token)]);
    await client.tokens.getToken();
    expect(calls).toHaveLength(2);
    expect(sleeps[0]).toBeGreaterThanOrEqual(2000);
    expect(sleeps[0]).toBeLessThan(2300);
  });

  it('gives up after 5 attempts', async () => {
    const replies = Array.from({ length: 6 }, () => apiError(503, 'service_unavailable'));
    const { client, calls } = mockClient(replies);
    await expect(client.tokens.getToken()).rejects.toBeInstanceOf(ServerError);
    expect(calls).toHaveLength(5);
  });

  it('retries a 503 on GET with backoff', async () => {
    const { client, calls, sleeps } = mockClient([apiError(503, 'service_unavailable'), apiError(502, 'x'), json(token)]);
    await client.tokens.getToken();
    expect(calls).toHaveLength(3);
    expect(sleeps).toEqual([375, 750]);
  });

  it('retries connection errors on GET, then raises ConnectionError', async () => {
    const { client, calls } = mockClient([new TypeError('fetch failed'), new TypeError('fetch failed')], { maxRetries: 1 });
    await expect(client.tokens.getToken()).rejects.toBeInstanceOf(ConnectionError);
    expect(calls).toHaveLength(2);
  });

  it('does not retry a 503 on a POST without an idempotency key', async () => {
    const { client, calls } = mockClient([apiError(503, 'service_unavailable'), json(segment, 201)], { idempotencyKeys: false });
    await expect(client.segments.createSegment({ projectId: 1, segmentCreate: { key: 'hello' } })).rejects.toBeInstanceOf(ServerError);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.headers.has('idempotency-key')).toBe(false);
  });

  it('gives every POST a key and keeps it across retries', async () => {
    const { client, calls } = mockClient([apiError(503, 'service_unavailable'), new TypeError('reset'), json(segment, 201)]);
    const created = await client.segments.createSegment({ projectId: 1, segmentCreate: { key: 'hello' } });
    expect(created.key).toBe('hello');
    expect(calls).toHaveLength(3);
    const keys = calls.map((c) => c.headers.get('idempotency-key'));
    expect(keys[0]).toMatch(/^[0-9a-f-]{36}$/);
    expect(new Set(keys).size).toBe(1);
    expect(JSON.parse(calls[2]!.body!)).toEqual({ key: 'hello' });
  });

  it('keeps the caller’s key', async () => {
    const { client, calls } = mockClient([json(segment, 201)]);
    await client.segments.createSegment({ projectId: 1, segmentCreate: { key: 'hello' }, idempotencyKey: 'mine' });
    expect(calls[0]!.headers.get('idempotency-key')).toBe('mine');
  });

  it('never retries 409', async () => {
    const { client, calls } = mockClient([apiError(409, 'conflict'), json(segment)]);
    await expect(client.segments.deleteSegment({ projectId: 1, segmentId: 3 })).rejects.toBeInstanceOf(ConflictError);
    expect(calls).toHaveLength(1);
  });
});

describe('paginate', () => {
  it('follows the cursor across 3 pages', async () => {
    const page = (ids: number[], next: string | null) =>
      json({ data: ids.map((id) => ({ ...segment, id })), has_more: next !== null, next_cursor: next });
    const { client, calls } = mockClient([page([1, 2], 'c2'), page([3], 'c3'), page([4], null)]);
    const ids: number[] = [];
    for await (const s of client.paginate(client.segments.listSegments, { projectId: 1, limit: 2 })) ids.push(s.id);
    expect(ids).toEqual([1, 2, 3, 4]);
    expect(calls.map((c) => new URL(c.url).searchParams.get('cursor'))).toEqual([null, 'c2', 'c3']);
    expect(calls.every((c) => new URL(c.url).searchParams.get('limit') === '2')).toBe(true);
  });
});
