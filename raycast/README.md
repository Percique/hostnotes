# Hostnotes for Raycast

Raycast extension for [Hostnotes](https://github.com/Percique/hostnotes) — self-hosted Markdown notes that stay plain files.

## Install from source

Requires macOS, Node.js 22+, and Raycast.

```bash
cd raycast
npm install
npm run build
```

Then open Raycast, run **Import Extension**, and select the `raycast` directory.

## Token and preferences

Create a capture-scoped API token on your Hostnotes server:

```bash
npm run token -- create raycast capture
```

On first launch (or via Raycast → Settings → Extensions → **Hostnotes**), configure:

- **Server URL** (`serverUrl`) — address of your Hostnotes server (for example `https://notes.example.com`). HTTPS is required for public hosts; plain HTTP is allowed only for `localhost`, private IPs, `.local`, `.ts.net`, and single-label hostnames.
- **API Token** (`token`) — the capture token created above.

## Usage

- **Quick Note** (`quick-note`) — capture a note directly from the Raycast bar (required note text + optional folder) and show a HUD.
- **New Note** (`new-note`) — Markdown form with drafts enabled, folder memory (per server), `⌘↵` to save, and an **Insert Selected Text** (`⌘⇧↵`) action when text is selected in the frontmost app.
- **Sync Waiting Notes** (`flush-queue`) — flushes queued notes FIFO to the configured server. Runs automatically in the background every 10 minutes and stays silent when nothing is waiting.

### Offline queue

On network errors, timeouts (8 s), or `5xx` responses, notes are stored locally with a client-generated UUID and retried in FIFO order on the next command run or background sync. Notes are removed from the queue only after a `2xx` response. Each queued note is bound to the server URL it was written for and is never sent to a different server. On `401`/`403`, notes stay in the queue with an auth error prompt.

## Development checks

```bash
npm test
npx tsc --noEmit
npx eslint .
npx prettier --check "src/**/*.{ts,tsx}" "test/**/*.ts"
npm run build
```
