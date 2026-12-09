import { WebTranslateIt, type ClientOptions } from '../src/index.js';

export interface Call {
  url: string;
  method: string;
  headers: Headers;
  body: string | null;
}

type Reply = Response | Error | ((call: Call) => Response | Error);

/** A client whose fetch answers from a script of replies, recording every request. */
export function mockClient(replies: Reply[], options: Partial<ClientOptions> = {}) {
  const calls: Call[] = [];
  const sleeps: number[] = [];
  let clock = 0;
  const fetch = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const body = init.body instanceof Blob ? await init.body.text() : typeof init.body === 'string' ? init.body : null;
    const call: Call = { url: String(input), method: init.method ?? 'GET', headers: new Headers(init.headers), body };
    calls.push(call);
    const next = replies.shift();
    if (next === undefined) throw new Error(`unexpected request ${call.method} ${call.url}`);
    const reply = typeof next === 'function' ? next(call) : next;
    if (reply instanceof Error) throw reply;
    return reply;
  };
  const client = new WebTranslateIt({
    token: 'wti_test',
    fetch,
    sleep: async (ms) => {
      sleeps.push(ms);
      clock += ms;
    },
    now: () => clock,
    random: () => 0.5,
    ...options,
  });
  return { client, calls, sleeps, pending: replies };
}

export function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });
}

export function apiError(status: number, code: string, extra: { headers?: Record<string, string>; details?: unknown[] } = {}): Response {
  return json(
    { error: { type: 'invalid_request_error', code, message: `${code} happened`, request_id: 'req_1', details: extra.details ?? [] } },
    status,
    extra.headers,
  );
}

export function fileImport(id: number, status: string, extra: Record<string, unknown> = {}) {
  return {
    id, file_id: 7, locale_code: 'en', path: 'en.yml', status, stage: null, unchanged: false, errors: [],
    segments_created: null, segments_updated: null, segments_obsoleted: null, translations_saved: null,
    translations_skipped: null, created_by: { type: 'api_token', id: 1, name: 'CI' },
    created_at: '2026-12-01T00:00:00Z', started_at: null, finished_at: null, ...extra,
  };
}
