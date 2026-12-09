import { describe, expect, it } from 'vitest';
import { ConflictError, ImportFailedError, ImportTimeoutError } from '../src/index.js';
import { apiError, fileImport, json, mockClient } from './helpers.js';

describe('waitForImport', () => {
  it('polls until the import succeeds', async () => {
    const { client, calls, sleeps } = mockClient([
      json(fileImport(9, 'queued')), json(fileImport(9, 'processing')), json(fileImport(9, 'succeeded')),
    ]);
    const result = await client.waitForImport(1, 9, { interval: 1000 });
    expect(result.status).toBe('succeeded');
    expect(calls[0]!.url).toBe('https://webtranslateit.com/api/v2/projects/1/imports/9');
    expect(sleeps).toEqual([1000, 1000]);
  });

  it('raises ImportFailedError with the import’s errors', async () => {
    const errors = [{ code: 'parse_error', message: 'Bad YAML', line: 3 }];
    const { client } = mockClient([json(fileImport(9, 'failed', { errors }))]);
    const error = await client.waitForImport(1, 9).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ImportFailedError);
    expect((error as ImportFailedError).errors).toEqual(errors);
    expect((error as ImportFailedError).fileImport.id).toBe(9);
  });

  it('raises ImportTimeoutError when it takes too long', async () => {
    const { client, calls } = mockClient(Array.from({ length: 10 }, () => json(fileImport(9, 'processing'))));
    await expect(client.waitForImport(1, 9, { timeout: 5000, interval: 2000 })).rejects.toBeInstanceOf(ImportTimeoutError);
    expect(calls).toHaveLength(3);
  });
});

describe('push', () => {
  it('returns at once when the content is unchanged (200)', async () => {
    const { client, calls } = mockClient([json(fileImport(9, 'succeeded', { unchanged: true }))]);
    const result = await client.push(1, 7, 'en', new TextEncoder().encode('hello: Hello\n'), { merge: true });
    expect(result.unchanged).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.method).toBe('PUT');
    expect(calls[0]!.url).toBe('https://webtranslateit.com/api/v2/projects/1/files/7/locales/en/content?merge=true');
    expect(calls[0]!.headers.get('content-type')).toBe('application/octet-stream');
    expect(calls[0]!.body).toBe('hello: Hello\n');
  });

  it('waits for the import after a 202', async () => {
    const { client, calls } = mockClient([json(fileImport(9, 'queued'), 202), json(fileImport(9, 'succeeded'))]);
    const result = await client.push(1, 7, 'en', 'hello: Hello\n');
    expect(result.status).toBe('succeeded');
    expect(calls.map((c) => c.method)).toEqual(['PUT', 'GET']);
  });

  it('does not wait with wait: false', async () => {
    const { client, calls } = mockClient([json(fileImport(9, 'queued'), 202)]);
    expect((await client.push(1, 7, 'en', 'x', { wait: false })).status).toBe('queued');
    expect(calls).toHaveLength(1);
  });

  it('waits for the running import after a 409, then tries once more', async () => {
    const busy = () => apiError(409, 'import_in_progress', { details: [{ code: 'import_in_progress', message: 'busy', field: null, import_id: 8 }] });
    const { client, calls } = mockClient([
      busy(), json(fileImport(8, 'succeeded')), json(fileImport(10, 'queued'), 202), json(fileImport(10, 'succeeded')),
    ]);
    const result = await client.push(1, 7, 'en', 'x');
    expect(result.id).toBe(10);
    expect(calls.map((c) => `${c.method} ${new URL(c.url).pathname}`)).toEqual([
      'PUT /api/v2/projects/1/files/7/locales/en/content',
      'GET /api/v2/projects/1/imports/8',
      'PUT /api/v2/projects/1/files/7/locales/en/content',
      'GET /api/v2/projects/1/imports/10',
    ]);
  });

  it('gives up when the second try conflicts too', async () => {
    const busy = () => apiError(409, 'import_in_progress', { details: [{ code: 'import_in_progress', message: 'busy', field: null, import_id: 8 }] });
    const { client } = mockClient([busy(), json(fileImport(8, 'failed')), busy()]);
    await expect(client.push(1, 7, 'en', 'x')).rejects.toBeInstanceOf(ConflictError);
  });
});
