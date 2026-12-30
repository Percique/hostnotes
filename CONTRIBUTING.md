# Contributing to Hostnotes

Thank you for your interest in contributing to Hostnotes.

## Before opening a pull request

- Keep notes plain Markdown files on disk — never inject proprietary comments or metadata markers into note bodies.
- Preserve backward compatibility with existing `data/` directories (`note-*` front matter keys, `folders.json`, `auth.json`, `tokens.json`, `shn_` tokens, and IndexedDB storage).
- Use clear, concise English for all UI copy, server messages, comments, and documentation, while keeping Unicode and Cyrillic search/stemming working.
- Keep pull requests focused and add tests for behavioral changes.

## Local setup and checks

Requires Node.js 22.13 or newer.

```sh
npm ci
npm run build
npm test
node --disable-warning=ExperimentalWarning --test test/tools/blocks.test.js test/tools/offline.test.js
```

For browser end-to-end tests (requires Chrome and `playwright-core`):

```sh
bash test/tools/run-e2e.sh
bash test/tools/run-offline-e2e.sh
```

Never commit personal data, signing keys (`*.jks`), APKs (`*.apk`), `.env`, `data/`, or `web/custom/`.
