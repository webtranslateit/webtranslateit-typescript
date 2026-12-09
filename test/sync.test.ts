import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { pushFile, sync } from '../src/sync.js';
import { apiError, fileImport, json, mockClient } from './helpers.js';

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, rename: vi.fn(actual.rename) };
});

const md5 = (text: string) => createHash('md5').update(text).digest('hex');

function entry(filePath: string, extra: Record<string, unknown> = {}) {
  return { file_id: 7, locale_code: 'fr', path: filePath, source: false, checksum: null, size: null,
    up_to_date: true, import_status: 'idle', content_changed_at: null, ...extra };
}

function manifest(entries: unknown[], next: string | null = null) {
  return json({ data: entries, has_more: next !== null, next_cursor: next, generated_at: '2026-12-01T00:00:00Z' });
}

const file = (text: string) => new Response(text, { headers: { 'Content-Type': 'application/octet-stream', ETag: `"${md5(text)}"` } });

let dir: string;
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(tmpdir(), 'wti-sync-'));
  vi.mocked(fs.rename).mockClear();
});
afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

describe('sync', () => {
  it('skips a file identical to the server’s copy', async () => {
    await fs.writeFile(path.join(dir, 'fr.yml'), 'same');
    const { client, calls } = mockClient([manifest([entry('fr.yml', { checksum: md5('same') })])]);
    const summary = await sync(client, 1, dir);
    expect(summary).toEqual({ downloaded: [], unchanged: ['fr.yml'], skipped: [] });
    expect(calls).toHaveLength(1);
  });

  it('downloads a changed file atomically, sending the local checksum', async () => {
    await fs.mkdir(path.join(dir, 'config'));
    await fs.writeFile(path.join(dir, 'config/fr.yml'), 'old');
    const { client, calls } = mockClient([manifest([entry('config/fr.yml', { checksum: md5('new') })]), file('new')]);
    const summary = await sync(client, 1, dir);
    expect(summary.downloaded).toEqual(['config/fr.yml']);
    expect(calls[1]!.url).toBe('https://webtranslateit.com/api/v2/projects/1/files/7/locales/fr/content');
    expect(calls[1]!.headers.get('if-none-match')).toBe(`"${md5('old')}"`);
    expect(await fs.readFile(path.join(dir, 'config/fr.yml'), 'utf8')).toBe('new');
    const [from, to] = vi.mocked(fs.rename).mock.calls[0]!;
    expect(path.dirname(String(from))).toBe(path.dirname(String(to)));
    expect(String(to)).toBe(path.join(await fs.realpath(dir), 'config/fr.yml'));
    expect(await fs.readdir(path.join(dir, 'config'))).toEqual(['fr.yml']);
  });

  it('downloads a file that is not up to date even when the checksum matches', async () => {
    await fs.writeFile(path.join(dir, 'fr.yml'), 'same');
    const notModified = new Response(null, { status: 304 });
    const { client } = mockClient([manifest([entry('fr.yml', { checksum: md5('same'), up_to_date: false })]), notModified]);
    expect(await sync(client, 1, dir)).toEqual({ downloaded: [], unchanged: ['fr.yml'], skipped: [] });
  });

  it('refuses paths outside the directory', async () => {
    const outside = await fs.mkdtemp(path.join(tmpdir(), 'wti-outside-'));
    await fs.symlink(outside, path.join(dir, 'link'));
    const { client, calls } = mockClient([manifest([entry('../evil'), entry('/etc/evil'), entry('a/../../evil'), entry('link/evil')])]);
    const summary = await sync(client, 1, dir);
    expect(summary.skipped.map((s) => s.path)).toEqual(['../evil', '/etc/evil', 'a/../../evil', 'link/evil']);
    expect(summary.downloaded).toEqual([]);
    expect(calls).toHaveLength(1);
    expect(await fs.readdir(outside)).toEqual([]);
    await fs.rm(outside, { recursive: true });
  });

  it('retries file_not_ready after Retry-After, across manifest pages, for chosen locales', async () => {
    const { client, calls, sleeps } = mockClient([
      manifest([entry('fr.yml')], 'p2'),
      manifest([entry('de.yml', { locale_code: 'de' }), entry('es.yml', { locale_code: 'es' })]),
      apiError(409, 'file_not_ready', { headers: { 'Retry-After': '3' } }),
      file('bonjour'),
      file('hallo'),
    ]);
    const summary = await sync(client, 1, dir, { locales: ['fr', 'de'], concurrency: 1 });
    expect(summary.downloaded).toEqual(['fr.yml', 'de.yml']);
    expect(sleeps).toEqual([3000]);
    expect(calls).toHaveLength(5);
    expect(await fs.readFile(path.join(dir, 'fr.yml'), 'utf8')).toBe('bonjour');
  });
});

describe('pushFile', () => {
  it('uploads the bytes of a local file', async () => {
    await fs.writeFile(path.join(dir, 'en.yml'), 'hello: Hello\n');
    const { client, calls } = mockClient([json(fileImport(9, 'succeeded', { unchanged: true }))]);
    await pushFile(client, 1, 7, 'en', path.join(dir, 'en.yml'));
    expect(calls[0]!.body).toBe('hello: Hello\n');
  });
});
