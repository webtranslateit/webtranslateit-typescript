import { ConnectionError, errorFromResponse } from './errors.js';

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface TransportOptions {
  token: string;
  userAgent: string;
  timeout: number;
  maxRetries: number;
  idempotencyKeys: boolean;
  fetch: FetchLike;
  sleep: (ms: number) => Promise<void>;
  random: () => number;
}

const SAFE_METHODS = new Set(['GET', 'HEAD', 'PUT', 'DELETE']);
const RETRYABLE_STATUSES = new Set([502, 503, 504]);

function newIdempotencyKey(): string {
  return globalThis.crypto.randomUUID();
}

/**
 * A fetch with WebTranslateIt's rules: auth, User-Agent, idempotency keys, retries, timeouts,
 * and typed errors. It answers only 2xx responses; anything else is thrown as an ApiError.
 */
export function createTransport(options: TransportOptions): FetchLike {
  const backoff = (attempt: number): number => {
    const ceiling = Math.min(8000, 500 * 2 ** attempt);
    return ceiling / 2 + (ceiling / 2) * options.random();
  };

  return async function send(input, init = {}) {
    const headers = new Headers(init.headers);
    headers.set('Authorization', `Bearer ${options.token}`);
    headers.set('User-Agent', options.userAgent);
    const method = (init.method ?? 'GET').toUpperCase();
    if (method === 'POST' && options.idempotencyKeys && !headers.has('Idempotency-Key')) {
      headers.set('Idempotency-Key', newIdempotencyKey());
    }
    const retryable = SAFE_METHODS.has(method) || (method === 'POST' && headers.has('Idempotency-Key'));
    const callerSignal = init.signal ?? undefined;

    for (let attempt = 0; ; attempt++) {
      const canRetry = attempt < options.maxRetries;
      const controller = new AbortController();
      const abort = (): void => controller.abort(callerSignal?.reason);
      callerSignal?.addEventListener('abort', abort, { once: true });
      if (callerSignal?.aborted) abort();
      const timer = setTimeout(() => controller.abort(new Error('timeout')), options.timeout);
      let response: Response;
      try {
        response = await options.fetch(input, { ...init, method, headers, signal: controller.signal });
      } catch (cause) {
        if (callerSignal?.aborted) throw cause;
        if (retryable && canRetry) {
          await options.sleep(backoff(attempt));
          continue;
        }
        const timedOut = controller.signal.aborted;
        throw new ConnectionError(timedOut ? `Timed out after ${options.timeout} ms` : 'Connection failed', { cause });
      } finally {
        clearTimeout(timer);
        callerSignal?.removeEventListener('abort', abort);
      }

      if (response.ok) return response;
      const error = await errorFromResponse(response);
      if (response.status === 429 && canRetry) {
        await options.sleep((error.retryAfter ?? 1) * 1000 + 250 * options.random());
        continue;
      }
      if (RETRYABLE_STATUSES.has(response.status) && retryable && canRetry) {
        await options.sleep(Math.max(backoff(attempt), (error.retryAfter ?? 0) * 1000));
        continue;
      }
      throw error;
    }
  };
}
