# webtranslateit

The TypeScript SDK for the [WebTranslateIt](https://webtranslateit.com) API v2.

> **Alpha: the API and the SDK may change.** API v2 is itself in beta. This release is built from the
> contract version `2.0.0-beta.1` ([openapi.yaml](openapi.yaml); the live one is at
> <https://webtranslateit.com/api/v2/openapi.json>). `API_VERSION` holds the version it was built from.

- No runtime dependencies: it uses the built-in `fetch`.
- ESM with type declarations, Node 20 or later. The main entry also runs in browsers and edge runtimes; the
  file-system helpers live in `webtranslateit/sync`, which is Node only.
- The generated declarations name a few DOM types (`RequestCredentials`, `WindowOrWorkerGlobalScope`). In a
  Node-only TypeScript project, keep `skipLibCheck: true` (the `tsc --init` default) or add `"DOM"` to `lib`.

## Install

```sh
npm install webtranslateit
```

## Quick start

Create an API token in your project's settings, then:

```ts
import { WebTranslateIt } from 'webtranslateit';
import { pushFile, sync } from 'webtranslateit/sync';

const client = new WebTranslateIt({ token: process.env.WTI_TOKEN! });

// The projects this token can reach.
for await (const project of client.paginate(client.projects.listProjects, {})) {
  console.log(project.id, project.name, project.sourceLocaleCode);
}

const projectId = 1234;

// Push the source file, and wait for its import to finish.
const { data: [file] } = await client.files.listFiles({ projectId, path: 'config/locales/en.yml' });
const fileImport = await pushFile(client, projectId, file!.id, 'en', 'config/locales/en.yml');
console.log(`${fileImport.segmentsCreated} new segments`);

// Download every translation that changed into the current folder.
const summary = await sync(client, projectId, '.', { locales: ['fr', 'de'] });
console.log(summary.downloaded, summary.unchanged, summary.skipped);
```

Every operation of the API is on the client, grouped by tag, with the generated request and model
types: `client.tokens`, `client.projects`, `client.locales`, `client.files`,
`client.imports`, `client.segments`, `client.translations`. Field names are camelCase
(`next_cursor` becomes `nextCursor`).

```ts
const token = await client.tokens.getToken();
const { data: languages } = await client.locales.listLocales({ projectId });
const segment = await client.segments.createSegment({ projectId, segmentCreate: { key: 'home.title' } });
await client.translations.setTranslation({
  projectId, segmentId: segment.id, localeCode: 'fr', translationWrite: { text: 'Accueil' },
});
```

### Helpers

- `client.paginate(listOperation, params)`: an async iterator over every item of any list operation.
- `client.waitForImport(projectId, importId, { timeout, interval })`: polls an import. It returns the import
  when it succeeded, throws `ImportFailedError` (with `fileImport` and its `errors`) when it failed, and
  `ImportTimeoutError` when it takes longer than `timeout` (10 minutes by default).
- `client.push(projectId, fileId, localeCode, bytes, options)`: uploads a `Blob`, `Uint8Array`,
  `ArrayBuffer` or string. Unchanged content returns at once. Otherwise it waits for the import unless
  `wait: false`. When another import of the file is running, it waits for that one and tries once more.
  Options: `merge`, `keepMissing`, `minorChanges`, `ifMatch`, `wait`, `timeout`, `interval`.
- `pushFile(client, projectId, fileId, localeCode, path, options)` (`webtranslateit/sync`): `push` with a
  local file.
- `sync(client, projectId, directory, { locales, concurrency })` (`webtranslateit/sync`): reads the file
  manifest and downloads what changed, 4 files at a time. A file whose local MD5 matches the server and
  that is up to date is skipped. Files are written through a temporary file and a rename. A path that would
  land outside `directory` (absolute, `..`, or through a symlink) is refused and reported in `skipped`.

## Errors and retries

Every non-2xx answer throws an `ApiError` with `status`, `code`, `message`, `requestId`, `details` and
`retryAfter`. Branch on `code`, or on the subclass:

| Status   | Class                   |
| -------- | ----------------------- |
| 400, 422 | `InvalidRequestError`   |
| 401      | `AuthenticationError`   |
| 402      | `PaymentRequiredError`  |
| 403      | `PermissionDeniedError` |
| 404      | `NotFoundError`         |
| 409, 412 | `ConflictError`         |
| 413      | `PayloadTooLargeError`  |
| 429      | `RateLimitError`        |
| 5xx      | `ServerError`           |

A request that gets no answer throws `ConnectionError`.

```ts
import { ConflictError, NotFoundError } from 'webtranslateit';

try {
  await client.segments.deleteSegment({ projectId, segmentId: 42 });
} catch (error) {
  if (error instanceof NotFoundError) console.log('Already gone', error.requestId);
  else throw error;
}
```

The client retries on its own, up to 5 attempts in all (`maxRetries: 4`):

- 429: after `Retry-After` seconds, with a little jitter, for every request.
- 502, 503, 504 and connection errors: with exponential backoff and jitter, for `GET`, `HEAD`, `PUT`,
  `DELETE`, and `POST` requests that carry an `Idempotency-Key`.
- Never on 409 or any other 4xx.

Every `POST` gets a random `Idempotency-Key`, the same across its retries, so a retried `POST` is never
applied twice. Pass your own with the operation's `idempotencyKey` parameter, or turn this off with
`idempotencyKeys: false` (such POSTs are then not retried).

## Options

```ts
new WebTranslateIt({
  token: 'wti_...',
  baseUrl: 'https://webtranslateit.com/api/v2', // the default
  timeout: 60_000,  // milliseconds per attempt
  maxRetries: 4,
  fetch: myFetch,   // any fetch-compatible function, for proxies or tests
});
```

## Development

```sh
npm ci
npm run lint && npm run typecheck && npm test
./scripts/generate   # regenerates src/generated from openapi.yaml (needs Docker)
```

`src/generated` is produced by [OpenAPI Generator](https://openapi-generator.tech) (`typescript-fetch`)
and never edited by hand; CI fails when it does not match `openapi.yaml`.

## License

MIT. See [LICENSE](LICENSE).
