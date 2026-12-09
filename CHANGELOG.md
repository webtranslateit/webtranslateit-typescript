# Changelog

## 0.1.0-alpha.0

First release, built from the API v2 contract `2.0.0-beta.1`.

- `WebTranslateIt` client over the generated API classes: tokens, projects, locales, files, imports, segments, translations.
- Typed errors (`ApiError` and one subclass per status family).
- Retries: 429 after `Retry-After`; 502, 503, 504 and connection errors with exponential backoff for idempotent requests.
- An `Idempotency-Key` on every POST, kept across its retries.
- `paginate`, `waitForImport` and `push`.
- `webtranslateit/sync` (Node only): `sync` and `pushFile`.
