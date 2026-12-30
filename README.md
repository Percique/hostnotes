# Hostnotes

Self-hosted Markdown notes that stay plain files.

![Hostnotes on desktop](docs/desktop.png)

<p>
  <img src="docs/phone-list.png" width="240" alt="Note list on a phone">
  <img src="docs/phone-editor.png" width="240" alt="Editor on a phone">
  <img src="docs/desktop-dark.png" width="480" alt="Dark theme">
</p>

Hostnotes stores every note as a regular `.md` file inside plain folders on disk. You can read, edit, back up, or sync your notes with any external tool, while writing in a fast web app on desktop and phone.

## Features

- **Plain files and real folders**: Notes live in `data/notes/` as `.md` files with minimal YAML front matter (`note-id`, `note-created`, `note-updated`). External edits and folder changes are picked up automatically.
- **Live Markdown and block editing**: Headings, checklists, nested lists, code blocks with syntax highlighting, tables, callouts (`> [!info]`, `> [!tip]`, etc.), `[[wikilinks]]`, subpage cards, backlinks, drag-and-drop blocks, slash (`/`) insert menu, and section folding.
- **Full-text search**: SQLite FTS5 search with folder scoping, phrase queries, prefix matching, and Unicode/Cyrillic stemming support (`ё`/`е` folding included).
- **Offline-first PWA**: Service Worker shell caching, local IndexedDB cache and sync queue (outbox), offline search, offline attachments, and conflict copies so edits are never silently overwritten.
- **Three themes**: Light, Warm, and Dark (plus automatic system theme).
- **Integrations**: Scoped Bearer tokens (`capture` and `full`), a stateless Streamable HTTP MCP server at `/mcp`, an Android wrapper app, and a Raycast extension.

## Quick start with Docker

Requires Docker with Compose v2.

```sh
git clone https://github.com/Percique/hostnotes.git
cd hostnotes
mkdir -p data
docker compose up -d --build
docker compose logs hostnotes
```

On first start, the logs print a one-time setup link:

```text
Hostnotes: http://localhost:4321
Create your account at: http://localhost:4321/#setup=<one-time-code>
```

Open that URL in your browser to choose your username and password (at least 8 characters).

> On Linux, the container runs as UID/GID `1000` (`node`). Make sure the data folder is writable:
>
> ```sh
> sudo chown 1000:1000 data
> ```

## Running with Node.js

Requires **Node.js 22.13 or newer** (uses built-in `node:sqlite`).

```sh
npm ci
npm run build
npm start
```

Open the setup link printed in stdout to create your owner account.

Environment variables:

| Variable | Default | Description |
| --- | --- | --- |
| `HOST` | `127.0.0.1` | Bind address (`0.0.0.0` in Docker) |
| `PORT` | `4321` | HTTP port |
| `DATA_DIR` | `./data` | Directory storing notes, assets, trash, auth, and tokens |
| `INDEX_DIR` | `DATA_DIR` | Directory for `index.db` (keep on a local filesystem) |
| `TRUST_PROXY` | `0` | Set to `1` behind a trusted reverse proxy |
| `SECURE_COOKIE` | `0` | Set to `1` when served over HTTPS |

To reset credentials from the command line (closes existing sessions; restart the server afterward):

```sh
npm run password
npm run password -- --user alice
```

You can also pipe the password over stdin:

```sh
printf 'your-new-password\n' | npm run password -- --user alice
```

## HTTPS, reverse proxy, and Tailscale

By default `compose.yaml` binds only to `127.0.0.1:4321`. When exposing Hostnotes outside localhost, always terminate TLS in front of it and set both `TRUST_PROXY=1` and `SECURE_COOKIE=1` in `compose.yaml` (so rate limiting sees real client IPs and session cookies carry the `Secure` attribute).

### Caddy example

```caddyfile
notes.example.com {
    reverse_proxy 127.0.0.1:4321
}
```

### Tailscale Serve example

```sh
tailscale serve --bg 4321
```

Then uncomment `TRUST_PROXY: "1"` and `SECURE_COOKIE: "1"` in `compose.yaml` and restart the container:

```sh
docker compose up -d
```

## Backup and restore

Everything lives in `data/`:

| Path | Contents |
| --- | --- |
| `data/notes/` | Plain Markdown notes and folders |
| `data/assets/` | Uploaded images and files |
| `data/trash/` | Trashed notes (with `note-folder` preserved for restore) |
| `data/folders.json` | Folder icons and colors |
| `data/auth.json` | Username, scrypt password hash, and cookie sessions |
| `data/tokens.json` | SHA-256 hashes of API tokens |
| `data/index.db` | SQLite FTS5 cache (stored in the `index` volume in Docker) |

- **Backup**: Copy `data/` (for example with `rsync` or `tar`). `index.db` can be skipped; Hostnotes rebuilds it automatically from `data/notes/` and `data/trash/`.
- **Restore**: Copy `data/` back to your server, check ownership (`1000:1000` in Docker), and start Hostnotes.

## Upgrading

- **Docker**:
  ```sh
  git pull
  docker compose up -d --build
  ```
- **Node.js**:
  ```sh
  git pull
  npm ci
  npm run build
  npm start
  ```

Upgrading on the same origin preserves existing notes, sessions, tokens, asset caches, and any queued offline edits in IndexedDB.

- **Upgrading from a password-only install**: Existing sessions stay valid. On your next sign-in, Hostnotes prompts you to choose a username to pair with your existing password.
- **Migrating legacy folder tags**: If you previously imported notes using `--folder-tags`, you can convert trailing folder tags into real folders on disk (stop the server before running `--apply`):
  ```sh
  npm run migrate-folders              # dry run (prints planned moves as JSON)
  npm run migrate-folders -- --apply   # moves files and updates front matter safely
  ```

## Importing from Bear and Obsidian

- **Bear**: Export notes as Markdown or `.textbundle`. Extract `.bear2bk` and `.textpack` archives first.
- **Obsidian**: Point the importer directly at your vault directory.

```sh
npm run import -- "/path/to/export" --dry   # preview without writing
npm run import -- "/path/to/export"
```

Options:

- `--folder-tags`: Convert source subdirectories into nested `#folder/subfolder` tags.
- `--all-files`: Collect unreferenced non-Markdown files into an `Unlinked files` note.

Source files are never modified. Re-running the importer skips notes that were already imported.

## API tokens

Bearer tokens (`Authorization: Bearer <token>`) allow scripts, Raycast, Android widgets, and MCP clients to access Hostnotes without a browser cookie:

```sh
npm run token -- create quick-capture capture   # POST /api/capture only
npm run token -- create claude full             # full API, /assets, and /mcp (no auth/account routes)
npm run token -- list
npm run token -- revoke quick-capture
```

`create` prints only the raw token (`shn_...`) to stdout; notices go to stderr. Changes to `data/tokens.json` take effect immediately without restarting the server.

In Docker, run token commands inside the container:

```sh
docker compose exec hostnotes npm run token -- create claude full
```

## MCP server

Hostnotes exposes a stateless Streamable HTTP MCP endpoint at `/mcp`. It requires a `full` scope Bearer token (`GET` and `DELETE` return `405`).

Available tools:

- `search_notes` — full-text search with optional `folder` filter
- `list_notes` — list notes by `folder`, `recursive`, `view`, `limit`, `offset`
- `list_folders` — list all folders with icons, colors, and direct note counts
- `get_note` — read a note by `id` or exact `title` (supports `offset`/`limit` for large notes)
- `create_note` — create a note in an optional `folder`
- `append_to_note` — append text to a note
- `update_note` — replace note content with optimistic `rev` check
- `move_note` — move a note to another folder or root

Deletion and Trash access are intentionally excluded from MCP.

Example MCP client configuration:

```json
{
  "mcpServers": {
    "hostnotes": {
      "type": "http",
      "url": "https://notes.example.com/mcp",
      "headers": {
        "Authorization": "Bearer shn_your_full_scope_token"
      }
    }
  }
}
```

## Companion clients

- **Android app** ([download APK](https://github.com/Percique/hostnotes/releases/latest)): Native WebView wrapper with home-screen widgets, quick capture, and server switching — see [android/README.md](android/README.md).
- **Raycast extension**: Quick capture from macOS — see [raycast/README.md](raycast/README.md).

## Custom font override

Hostnotes bundles **Wix Madefor Text** (OFL) and **JetBrains Mono** (OFL) by default. All typography flows through `--font` and `--font-mono`.

If you want to use a private or commercial font locally without modifying tracked files:

1. Create `web/custom/custom.css` (gitignored).
2. Place font files in `web/custom/` (referenced via `./...`) or `web/custom/fonts/` (referenced via `/fonts/...`).
3. Override `--font` and/or `--font-mono`:

```css
@font-face {
  font-family: 'My Font';
  src: url('./MyFont-Regular.woff2') format('woff2');
  font-weight: 400;
  font-style: normal;
  font-display: swap;
}

:root {
  --font: 'My Font', system-ui, sans-serif;
}
```

4. Rebuild with `npm run build` (or `docker compose up -d --build`). Vite appends `web/custom/custom.css` after the main stylesheet, copies custom font files into the output, and precaches them in the Service Worker automatically. Without `web/custom/custom.css`, the build is unchanged.

## Keyboard shortcuts

| Shortcut | Action |
| --- | --- |
| `⌥N` | New note |
| `⌘K` | Quick open (notes and folders) |
| `⌘⇧F` | Search notes |
| `⌘F` | Find in current note |
| `⌘\` | Cycle panels |
| `⌘⇧M` | Move note(s) to folder |
| `⌘⇧N` | New folder |
| `⌘1`–`⌘4` | Heading level (`⌥⌘1`–`⌥⌘4` fallback) |
| `⌘B` / `⌘I` / `⌘E` / `⌘⇧X` | Bold, italic, inline code, strikethrough |
| `⌘⇧7` / `⌘⇧8` / `⌘⇧9` | Numbered list, bullet list, checklist |
| `Tab` / `⇧Tab` | Indent / outdent list items |
| `⌘Enter` | Toggle task checkbox |
| `⌥↑` / `⌥↓` | Move block up / down |
| `Esc`, `⇧↑` / `⇧↓` | Select block(s) |
| `/` | Insert block menu |
| `⇧`+click, `⌘`+click, `⌘A` | Multi-select notes in list |

## Limits

- **Single owner per server**: One owner account per instance; no multi-user workspaces or sharing permissions.
- **No end-to-end encryption**: Notes are stored as plain UTF-8 Markdown files on server disk so external editors, backups, and search work directly on them.
- **Attachment limit**: Up to 50 MB per uploaded file.

## Development and tests

```sh
npm ci
npm run build
npm test
node --disable-warning=ExperimentalWarning --test test/tools/blocks.test.js test/tools/offline.test.js
```

Live frontend development (start the server in another terminal with `npm start`):

```sh
npm run dev
```

Browser end-to-end tests (run on temporary demo data in Chrome):

```sh
bash test/tools/run-e2e.sh
bash test/tools/run-offline-e2e.sh
```

## License

MIT. See [LICENSE](LICENSE).
