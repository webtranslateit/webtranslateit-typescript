import {
  Configuration,
  FetchError,
  FilesApi,
  ImportsApi,
  LocalesApi,
  MetaApi,
  ProjectsApi,
  ResponseError,
  SegmentsApi,
  TokensApi,
  TranslationsApi,
  type FileImport,
} from './generated/index.js';
import { ConflictError, errorFromResponse, ImportFailedError, ImportTimeoutError } from './errors.js';
import { createTransport, type FetchLike } from './transport.js';

export const VERSION = '0.1.0-alpha.0';
/** The version of openapi.yaml this SDK was generated from. */
export const API_VERSION = '2.0.0-beta.1';
export const DEFAULT_BASE_URL = 'https://webtranslateit.com/api/v2';

export interface ClientOptions {
  /** An API token, `wti_...`. */
  token: string;
  baseUrl?: string;
  /** Milliseconds per attempt. Default 60 000. */
  timeout?: number;
  /** Retries after the first attempt. Default 4, so 5 attempts in all. */
  maxRetries?: number;
  /** Add a random `Idempotency-Key` to every POST that has none, which also makes it retryable. Default true. */
  idempotencyKeys?: boolean;
  /** A fetch implementation. Default: the global fetch. */
  fetch?: FetchLike;
  /** Waits between retries and polls. Inject a fast one in tests. */
  sleep?: (ms: number) => Promise<void>;
  /** Clock used for wait timeouts, in milliseconds. */
  now?: () => number;
  /** Source of jitter, in [0, 1). */
  random?: () => number;
}

export interface WaitOptions {
  /** Milliseconds before giving up. Default 10 minutes. */
  timeout?: number;
  /** Milliseconds between polls. Default 2 000 (the API asks for no more than one a second). */
  interval?: number;
}

export interface PushOptions extends WaitOptions {
  merge?: boolean;
  keepMissing?: boolean;
  minorChanges?: boolean;
  ifMatch?: string;
  /** Wait for the import to finish. Default true. */
  wait?: boolean;
}

export interface Page<T> {
  data: T[];
  hasMore: boolean;
  nextCursor: string | null;
}

export type FileContent = Blob | ArrayBuffer | Uint8Array | string;

/** Makes a generated API class throw the SDK's errors instead of the generator's wrappers. */
function withSdkErrors<T extends object>(api: T): T {
  const rethrow = async (error: unknown): Promise<never> => {
    if (error instanceof FetchError) throw error.cause;
    if (error instanceof ResponseError) throw await errorFromResponse(error.response);
    throw error;
  };
  return new Proxy(api, {
    get(target, property, receiver) {
      const value: unknown = Reflect.get(target, property, receiver);
      if (typeof value !== 'function') return value;
      return (...args: unknown[]): unknown => {
        const result: unknown = Reflect.apply(value, target, args);
        return result instanceof Promise ? result.catch(rethrow) : result;
      };
    },
  });
}

export class WebTranslateIt {
  static readonly VERSION = VERSION;
  static readonly API_VERSION = API_VERSION;

  readonly tokens: TokensApi;
  readonly projects: ProjectsApi;
  readonly locales: LocalesApi;
  readonly files: FilesApi;
  readonly imports: ImportsApi;
  readonly segments: SegmentsApi;
  readonly translations: TranslationsApi;
  readonly meta: MetaApi;
  /** @internal */
  readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;

  constructor(options: ClientOptions) {
    if (!options.token) throw new TypeError('WebTranslateIt: a token is required');
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.now = options.now ?? Date.now;
    const fetchApi = createTransport({
      token: options.token,
      userAgent: `webtranslateit-typescript/${VERSION}`,
      timeout: options.timeout ?? 60_000,
      maxRetries: options.maxRetries ?? 4,
      idempotencyKeys: options.idempotencyKeys ?? true,
      fetch: options.fetch ?? ((input, init) => globalThis.fetch(input, init)),
      sleep: this.sleep,
      random: options.random ?? Math.random,
    });
    const config = new Configuration({ basePath: (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, ''), fetchApi });
    this.tokens = withSdkErrors(new TokensApi(config));
    this.projects = withSdkErrors(new ProjectsApi(config));
    this.locales = withSdkErrors(new LocalesApi(config));
    this.files = withSdkErrors(new FilesApi(config));
    this.imports = withSdkErrors(new ImportsApi(config));
    this.segments = withSdkErrors(new SegmentsApi(config));
    this.translations = withSdkErrors(new TranslationsApi(config));
    this.meta = withSdkErrors(new MetaApi(config));
  }

  /**
   * Every item of a list operation, following `nextCursor` page after page.
   * `for await (const s of client.paginate(client.segments.listSegments, { projectId: 1 }))`
   */
  async *paginate<P extends { cursor?: string }, T>(
    list: (params: P) => Promise<Page<T>>,
    params: P,
  ): AsyncGenerator<T, void, undefined> {
    let cursor = params.cursor;
    for (;;) {
      const page = await list({ ...params, cursor });
      yield* page.data;
      if (!page.hasMore || page.nextCursor === null) return;
      cursor = page.nextCursor;
    }
  }

  /** Polls an import until it succeeds (returned) or fails (ImportFailedError). */
  async waitForImport(projectId: number, importId: number, options: WaitOptions = {}): Promise<FileImport> {
    const deadline = this.now() + (options.timeout ?? 600_000);
    const interval = options.interval ?? 2000;
    for (;;) {
      const fileImport = await this.imports.getImport({ projectId, importId });
      if (fileImport.status === 'succeeded') return fileImport;
      if (fileImport.status === 'failed') throw new ImportFailedError(fileImport);
      if (this.now() + interval > deadline) throw new ImportTimeoutError(fileImport);
      await this.sleep(interval);
    }
  }

  /**
   * Uploads a file in one language. Unchanged content returns at once; otherwise this waits for
   * the import unless `wait: false`. When another import of the file is running, it waits for
   * that one and tries once more.
   */
  async push(
    projectId: number,
    fileId: number,
    localeCode: string,
    content: FileContent,
    options: PushOptions = {},
  ): Promise<FileImport> {
    const { wait = true, merge, keepMissing, minorChanges, ifMatch, ...waitOptions } = options;
    const body = content instanceof Blob ? content : new Blob([content as BlobPart]);
    const upload = () =>
      this.files.uploadFileContentRaw({ projectId, fileId, localeCode, body, merge, keepMissing, minorChanges, ifMatch });

    let response;
    try {
      response = await upload();
    } catch (error) {
      const runningId = error instanceof ConflictError && error.code === 'import_in_progress' ? error.details[0]?.importId : null;
      if (runningId == null) throw error;
      await this.waitForImport(projectId, runningId, waitOptions).catch((e: unknown) => {
        if (!(e instanceof ImportFailedError)) throw e;
      });
      response = await upload();
    }
    const fileImport = await response.value();
    if (response.raw.status === 200 || !wait) return fileImport;
    return this.waitForImport(projectId, fileImport.id, waitOptions);
  }
}
