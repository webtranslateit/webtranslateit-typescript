/**
 * Node-only helpers that read and write the local file system: `webtranslateit/sync`.
 */
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import * as path from 'node:path';
import type { WebTranslateIt, PushOptions } from './client.js';
import { ConflictError, NotModifiedError } from './errors.js';
import type { FileImport, FileLocale } from './generated/index.js';

export interface SyncOptions {
  /** Only these locale codes. Default: every language of the project. */
  locales?: string[];
  /** Downloads at a time. Default 4. */
  concurrency?: number;
  /** Tries per file while the server answers 409 `file_not_ready`. Default 5. */
  notReadyAttempts?: number;
}

export interface SyncSummary {
  downloaded: string[];
  unchanged: string[];
  skipped: { path: string; reason: string }[];
}

/** Reads a local file and uploads it with `client.push`. */
export async function pushFile(
  client: WebTranslateIt,
  projectId: number,
  fileId: number,
  localeCode: string,
  filePath: string,
  options?: PushOptions,
): Promise<FileImport> {
  return client.push(projectId, fileId, localeCode, await readFile(filePath), options);
}

const md5 = (bytes: Uint8Array): string => createHash('md5').update(bytes).digest('hex');

const isMissing = (error: unknown): boolean =>
  error instanceof Error && 'code' in error && (error.code === 'ENOENT' || error.code === 'ENOTDIR');

/** The absolute target for a manifest path, or null when it would land outside `root`. */
export async function safeTarget(root: string, relative: string): Promise<string | null> {
  if (relative === '' || relative.includes('\0') || path.isAbsolute(relative) || /^[A-Za-z]:|^[\\/]/.test(relative)) return null;
  if (relative.split(/[\\/]/).includes('..')) return null;
  const realRoot = await realpath(root);
  const target = path.resolve(realRoot, relative);
  if (!target.startsWith(realRoot + path.sep)) return null;
  // Walk up to the deepest existing ancestor: a symlink anywhere on the way must stay inside root.
  let existing = target;
  for (;;) {
    try {
      const stat = await lstat(existing);
      if (existing === target && stat.isSymbolicLink()) return null;
      break;
    } catch (error) {
      if (!isMissing(error)) throw error;
      existing = path.dirname(existing);
    }
  }
  const realExisting = await realpath(existing);
  return realExisting === realRoot || realExisting.startsWith(realRoot + path.sep) ? target : null;
}

async function readIfExists(file: string): Promise<Uint8Array | null> {
  try {
    return await readFile(file);
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}

/** Writes through a temporary file in the same folder and a rename, so readers never see half a file. */
export async function writeAtomically(file: string, bytes: Uint8Array): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const temp = path.join(path.dirname(file), `.${path.basename(file)}.${randomUUID()}.tmp`);
  try {
    await writeFile(temp, bytes);
    await rename(temp, file);
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
}

/** Downloads every file of a project that differs from its copy in `directory`. */
export async function sync(
  client: WebTranslateIt,
  projectId: number,
  directory: string,
  options: SyncOptions = {},
): Promise<SyncSummary> {
  const locales = options.locales ? new Set(options.locales) : null;
  const locale = options.locales?.length === 1 ? options.locales[0] : undefined;
  const entries: FileLocale[] = [];
  for await (const entry of client.paginate(client.files.listFileManifest, { projectId, locale })) {
    if (!locales || locales.has(entry.localeCode)) entries.push(entry);
  }
  await mkdir(directory, { recursive: true });
  const summary: SyncSummary = { downloaded: [], unchanged: [], skipped: [] };

  const syncOne = async (entry: FileLocale): Promise<void> => {
    const target = await safeTarget(directory, entry.path);
    if (target === null) {
      summary.skipped.push({ path: entry.path, reason: 'path outside the directory' });
      return;
    }
    const local = await readIfExists(target);
    const localMd5 = local === null ? null : md5(local);
    if (localMd5 !== null && localMd5 === entry.checksum && entry.upToDate) {
      summary.unchanged.push(entry.path);
      return;
    }
    const ifNoneMatch = localMd5 === null ? undefined : `"${localMd5}"`;
    const attempts = options.notReadyAttempts ?? 5;
    for (let attempt = 1; ; attempt++) {
      try {
        const blob = await client.files.downloadFileContent({
          projectId, fileId: entry.fileId, localeCode: entry.localeCode, ifNoneMatch,
        });
        await writeAtomically(target, new Uint8Array(await blob.arrayBuffer()));
        summary.downloaded.push(entry.path);
        return;
      } catch (error) {
        if (error instanceof NotModifiedError) {
          summary.unchanged.push(entry.path);
          return;
        }
        if (!(error instanceof ConflictError && error.code === 'file_not_ready')) throw error;
        if (attempt >= attempts) {
          summary.skipped.push({ path: entry.path, reason: 'file_not_ready' });
          return;
        }
        await client.sleep((error.retryAfter ?? 1) * 1000);
      }
    }
  };

  const queue = entries.slice();
  const worker = async (): Promise<void> => {
    for (let entry = queue.shift(); entry; entry = queue.shift()) await syncOne(entry);
  };
  await Promise.all(Array.from({ length: Math.max(1, options.concurrency ?? 4) }, worker));
  return summary;
}
