import type { FileImport, ImportIssue } from './generated/index.js';

/** One entry of `error.details`: an invalid field or a conflicting record. */
export interface ApiErrorDetail {
  code: string;
  message: string;
  field: string | null;
  importId: number | null;
}

interface ApiErrorInit {
  status: number;
  type: string;
  code: string;
  message: string;
  requestId: string | null;
  details: ApiErrorDetail[];
  retryAfter: number | null;
}

/** Any non-2xx answer from the API. Branch on `code`, never on `message`. */
export class ApiError extends Error {
  override name = 'ApiError';
  readonly status: number;
  readonly type: string;
  readonly code: string;
  readonly requestId: string | null;
  readonly details: ApiErrorDetail[];
  /** Seconds from the `Retry-After` header, when the server sent one. */
  readonly retryAfter: number | null;

  constructor(init: ApiErrorInit) {
    super(init.message);
    this.status = init.status;
    this.type = init.type;
    this.code = init.code;
    this.requestId = init.requestId;
    this.details = init.details;
    this.retryAfter = init.retryAfter;
  }
}

export class InvalidRequestError extends ApiError { override name = 'InvalidRequestError'; }
export class AuthenticationError extends ApiError { override name = 'AuthenticationError'; }
export class PaymentRequiredError extends ApiError { override name = 'PaymentRequiredError'; }
export class PermissionDeniedError extends ApiError { override name = 'PermissionDeniedError'; }
export class NotFoundError extends ApiError { override name = 'NotFoundError'; }
export class ConflictError extends ApiError { override name = 'ConflictError'; }
export class PayloadTooLargeError extends ApiError { override name = 'PayloadTooLargeError'; }
export class RateLimitError extends ApiError { override name = 'RateLimitError'; }
export class ServerError extends ApiError { override name = 'ServerError'; }
/** A 304 answer to a request that sent `If-None-Match`: the local copy is current. */
export class NotModifiedError extends ApiError { override name = 'NotModifiedError'; }

/** The request never got an answer (network failure or timeout), after any retries. */
export class ConnectionError extends Error {
  override name = 'ConnectionError';
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
  }
}

export class ImportFailedError extends Error {
  override name = 'ImportFailedError';
  readonly errors: ImportIssue[];
  constructor(readonly fileImport: FileImport) {
    super(`Import ${fileImport.id} failed: ${fileImport.errors.map((e) => e.message).join('; ') || 'no reason given'}`);
    this.errors = fileImport.errors;
  }
}

export class ImportTimeoutError extends Error {
  override name = 'ImportTimeoutError';
  constructor(readonly fileImport: FileImport) {
    super(`Import ${fileImport.id} still ${fileImport.status} when the wait timed out`);
  }
}

const BY_STATUS: Record<number, typeof ApiError> = {
  304: NotModifiedError,
  400: InvalidRequestError,
  401: AuthenticationError,
  402: PaymentRequiredError,
  403: PermissionDeniedError,
  404: NotFoundError,
  409: ConflictError,
  412: ConflictError,
  413: PayloadTooLargeError,
  422: InvalidRequestError,
  429: RateLimitError,
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const str = (value: unknown, fallback: string): string => (typeof value === 'string' ? value : fallback);
const num = (value: unknown): number | null => (typeof value === 'number' ? value : null);

/** Seconds to wait from a `Retry-After` header (delta-seconds or an HTTP date). */
export function parseRetryAfter(value: string | null): number | null {
  if (value === null || value.trim() === '') return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds);
  const date = Date.parse(value);
  return Number.isNaN(date) ? null : Math.max(0, (date - Date.now()) / 1000);
}

/** Builds the typed error for a non-2xx response, reading its `{"error": {...}}` body. */
export async function errorFromResponse(response: Response): Promise<ApiError> {
  let body: unknown = null;
  try {
    body = await response.json();
  } catch {
    // Not JSON (a proxy's HTML page, an empty 304): keep the defaults below.
  }
  const error = isRecord(body) && isRecord(body.error) ? body.error : {};
  const details = Array.isArray(error.details) ? error.details.filter(isRecord) : [];
  const Klass = BY_STATUS[response.status] ?? (response.status >= 500 ? ServerError : ApiError);
  return new Klass({
    status: response.status,
    type: str(error.type, 'api_error'),
    code: str(error.code, response.status === 304 ? 'not_modified' : 'unknown'),
    message: str(error.message, `HTTP ${response.status} ${response.statusText}`.trim()),
    requestId: typeof error.request_id === 'string' ? error.request_id : response.headers.get('x-request-id'),
    details: details.map((d) => ({
      code: str(d.code, 'unknown'),
      message: str(d.message, ''),
      field: typeof d.field === 'string' ? d.field : null,
      importId: num(d.import_id),
    })),
    retryAfter: parseRetryAfter(response.headers.get('retry-after')),
  });
}
