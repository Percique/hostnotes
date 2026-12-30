// MCP server (Streamable HTTP, stateless JSON) for notes and folders.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import fs from 'node:fs';
import { z } from 'zod';
import { normalizeFolder } from './files.js';
import { BadRequest, Conflict, NotFound } from './store.js';

const PKG_VERSION = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

const ok = (data) => ({ content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] });
const err = (text) => ({ isError: true, content: [{ type: 'text', text }] });

const isoMeta = (n) => ({
  id: n.id,
  title: n.title,
  folder: n.folder,
  created: new Date(n.created).toISOString(),
  updated: new Date(n.updated).toISOString(),
  pinned: n.pinned,
  todo: n.todo,
  done: n.done,
});

export function createMcpServer(store) {
  const server = new McpServer({ name: 'hostnotes', version: PKG_VERSION });

  server.registerTool('search_notes', {
    description: 'Full-text search across notes (excluding Trash), optionally scoped to a folder and its subfolders. Returns id, title, folder, ISO updated timestamp, and a snippet.',
    inputSchema: {
      query: z.string().min(1).max(300).describe('Search query'),
      folder: z.string().optional().describe('Limit search to a folder and its subfolders (for example "Work/Projects")'),
      limit: z.number().int().min(1).max(100).default(20).describe('Maximum results (default 20)'),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, ({ query, folder, limit }) => {
    try {
      const notes = [];
      for (const h of store.search(query, { limit, folder })) {
        const m = store.getMeta(h.id);
        if (!m || m.trashed) continue;
        notes.push({
          id: m.id,
          title: m.title,
          folder: m.folder,
          updated: new Date(m.updated).toISOString(),
          snippet: h.snippet.replace(/[\u0001\u0002]/g, ''),
        });
      }
      return ok({ notes });
    } catch (e) {
      if (e instanceof BadRequest) return err(e.message);
      throw e;
    }
  });

  server.registerTool('list_notes', {
    description: 'List notes (excluding Trash) with optional folder or view filtering. Pinned notes come first, then newest updated.',
    inputSchema: {
      folder: z.string().optional().describe('Folder filter ("" for root, for example "Work" or "Work/Projects")'),
      recursive: z.boolean().default(true).describe('Include notes from nested subfolders (default true)'),
      view: z.enum(['all', 'todo']).default('all').describe('Section: all notes or notes with open tasks'),
      limit: z.number().int().min(1).max(100).default(30).describe('Maximum notes to return (default 30)'),
      offset: z.number().int().min(0).default(0).describe('Pagination offset (default 0)'),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, ({ folder, recursive, view, limit, offset }) => {
    let want;
    if (folder !== undefined) {
      try { want = normalizeFolder(folder, { allowRoot: true }); } catch (e) { return err(e.message); }
    }
    const filtered = store.list().filter((n) => {
      if (n.trashed) return false;
      if (view === 'todo' && !(n.todo > n.done)) return false;
      if (want !== undefined) {
        if (want === '') {
          if (!recursive && n.folder !== '') return false;
        } else if (recursive) {
          if (n.folder !== want && !n.folder.startsWith(want + '/')) return false;
        } else if (n.folder !== want) {
          return false;
        }
      }
      return true;
    });
    filtered.sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updated - a.updated);
    const notes = filtered.slice(offset, offset + limit).map((n) => ({ ...isoMeta(n), preview: n.preview }));
    return ok({ notes, total: filtered.length, offset, limit });
  });

  server.registerTool('list_folders', {
    description: 'List all folders (including empty ones) with icon, color, and direct non-trashed note count.',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, () => ok({ folders: store.listFolders() }));

  server.registerTool('get_note', {
    description: 'Read a note by id or exact case-insensitive title. Returns body, rev, metadata, and backlinks. Long notes can be read in chunks using offset and limit.',
    inputSchema: {
      id: z.string().min(1).optional().describe('Note id'),
      title: z.string().min(1).optional().describe('Exact note title (case-insensitive)'),
      offset: z.number().int().min(0).default(0).describe('Character offset (default 0)'),
      limit: z.number().int().min(1).max(200_000).default(60_000).describe('Maximum characters to return per call (default 60000)'),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, ({ id, title, offset, limit }) => {
    if (!id && !title) return err('Provide a note id or title');
    let noteId = id;
    if (!noteId) {
      const matches = store.findByTitle(title);
      if (!matches.length) return err('Note not found');
      if (matches.length > 1) {
        return ok({
          ambiguous: true,
          message: 'Multiple notes match this title. Retry with an exact id.',
          candidates: matches.map((m) => ({ ...isoMeta(m), preview: m.preview })),
        });
      }
      noteId = matches[0].id;
    }
    let note;
    try { note = store.get(noteId); } catch (e) {
      if (e instanceof NotFound) return err('Note not found');
      throw e;
    }
    if (note.trashed) return err('Note not found');
    const totalLength = note.body.length;
    const body = note.body.slice(offset, offset + limit);
    const truncated = offset + body.length < totalLength;
    return ok({
      body,
      rev: note.rev,
      meta: isoMeta(note),
      backlinks: note.backlinks,
      truncated,
      totalLength,
      offset,
      ...(truncated ? { nextOffset: offset + body.length } : {}),
    });
  });

  server.registerTool('create_note', {
    description: 'Create a new note (optionally inside a folder). If the text does not start with an H1 (# ), a first line up to 80 characters becomes the title; otherwise the current date and time are used.',
    inputSchema: {
      text: z.string().min(1).max(200_000).describe('Markdown note body'),
      folder: z.string().optional().describe('Target folder (for example "Work/Projects"); created automatically if missing'),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, ({ text, folder }) => {
    try {
      const { note } = store.capture({ text, folder });
      return ok({ id: note.id, rev: note.rev, meta: isoMeta(note) });
    } catch (e) {
      if (e instanceof BadRequest || e instanceof Conflict) return err(e.message);
      throw e;
    }
  });

  server.registerTool('append_to_note', {
    description: 'Append text to the end of a non-trashed note after a blank line.',
    inputSchema: {
      id: z.string().min(1).describe('Note id'),
      text: z.string().min(1).max(200_000).describe('Text to append'),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, ({ id, text }) => {
    try {
      const { note } = store.append(id, text);
      return ok({ id: note.id, rev: note.rev, meta: isoMeta(note) });
    } catch (e) {
      if (e instanceof NotFound) return err('Note not found');
      throw e;
    }
  });

  server.registerTool('update_note', {
    description: 'Replace the full Markdown body of a non-trashed note. The rev parameter is required; stale revisions are rejected without modifying the file.',
    inputSchema: {
      id: z.string().min(1).describe('Note id'),
      body: z.string().describe('Full replacement Markdown content'),
      rev: z.string().min(1).describe('Current revision rev returned by get_note'),
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  }, ({ id, body, rev }) => {
    try {
      const { note } = store.updateStrict(id, body, rev);
      return ok({ id: note.id, rev: note.rev, meta: isoMeta(note) });
    } catch (e) {
      if (e instanceof NotFound) return err('Note not found');
      if (e instanceof Conflict) return err(e.message);
      throw e;
    }
  });

  server.registerTool('move_note', {
    description: 'Move a non-trashed note to another folder ("" for root). Missing folders are created automatically.',
    inputSchema: {
      id: z.string().min(1).describe('Note id'),
      folder: z.string().describe('Target folder ("" for root, for example "Work/Archive")'),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, ({ id, folder }) => {
    try {
      const note = store.move(id, folder);
      return ok({ id: note.id, rev: note.rev, meta: isoMeta(note) });
    } catch (e) {
      if (e instanceof NotFound || e instanceof BadRequest || e instanceof Conflict) return err(e.message);
      throw e;
    }
  });

  return server;
}

export async function handleMcpRequest(store, req, reply) {
  // In stateless mode the SDK requires a fresh transport per request.
  const server = createMcpServer(store);
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  await server.connect(transport);
  try {
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) {
      if (v === undefined) continue;
      if (Array.isArray(v)) for (const item of v) headers.append(k, item);
      else headers.set(k, v);
    }
    const url = `${req.protocol}://${req.host || 'localhost'}${req.url}`;
    const webReq = new Request(url, { method: req.method, headers });
    const res = await transport.handleRequest(webReq, { parsedBody: req.body });
    reply.code(res.status);
    for (const [k, v] of res.headers.entries()) reply.header(k, v);
    const text = await res.text();
    return text ? reply.send(text) : reply.send();
  } finally {
    await transport.close().catch(() => {});
    await server.close().catch(() => {});
  }
}
