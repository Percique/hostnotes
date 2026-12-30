import type { FolderColor, FolderMeta, Meta } from './api';

export const FOLDER_COLORS: readonly { id: FolderColor; label: string }[] = [
  { id: 'red', label: 'Red' },
  { id: 'orange', label: 'Orange' },
  { id: 'yellow', label: 'Yellow' },
  { id: 'green', label: 'Green' },
  { id: 'teal', label: 'Teal' },
  { id: 'blue', label: 'Blue' },
  { id: 'purple', label: 'Purple' },
  { id: 'gray', label: 'Gray' },
];

export const FOLDER_EMOJIS: readonly string[] = [
  '📁', '🏠', '💼', '📚', '✈️', '💡', '📝', '🎯',
  '🍳', '🌿', '🏃', '🎵', '💰', '🛠️', '📅', '⭐',
  '🔒', '🎨', '🧠', '📦', '📷', '🧾', '🧭', '❤️',
];

export const MAX_FOLDER_DEPTH = 8;

const collator = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });

export interface FolderNode {
  name: string;
  path: string;
  icon: string | null;
  color: FolderColor | null;
  ownCount: number;
  totalCount: number;
  depth: number;
  children: FolderNode[];
}

export function normalizeFolderPath(raw: string): string {
  return raw
    .normalize('NFC')
    .split('/')
    .map((s) => s.trim())
    .filter(Boolean)
    .join('/');
}

export function folderName(path: string): string {
  const i = path.lastIndexOf('/');
  return i >= 0 ? path.slice(i + 1) : path;
}

export function parentFolder(path: string): string {
  const i = path.lastIndexOf('/');
  return i >= 0 ? path.slice(0, i) : '';
}

export function folderDepth(path: string): number {
  if (!path) return 0;
  return path.split('/').length;
}

export function folderSegments(path: string): { name: string; path: string }[] {
  if (!path) return [];
  const parts = path.split('/');
  const out: { name: string; path: string }[] = [];
  let acc = '';
  for (const name of parts) {
    acc = acc ? `${acc}/${name}` : name;
    out.push({ name, path: acc });
  }
  return out;
}

export function isSameOrDescendant(candidate: string, ancestor: string): boolean {
  if (!ancestor) return true;
  const a = ancestor.toLowerCase();
  const c = candidate.toLowerCase();
  return c === a || c.startsWith(`${a}/`);
}

export function validateFolderSegment(raw: string): string | null {
  const name = raw.normalize('NFC').trim();
  if (!name) return 'Enter a folder name';
  if (name === '.' || name === '..' || name.includes('/') || name.includes('\\') || /[\x00-\x1f<>:"|?*]/.test(name)) {
    return 'Invalid characters in folder name';
  }
  if (name.length > 100) return 'Folder name is too long';
  return null;
}

/** Maximum subtree depth including the node itself (1 for a leaf). */
export function subtreeHeight(folders: Map<string, FolderMeta>, rootPath: string): number {
  const prefix = `${rootPath.toLowerCase()}/`;
  const baseDepth = folderDepth(rootPath);
  let maxH = 1;
  for (const f of folders.values()) {
    if (f.path.toLowerCase().startsWith(prefix)) {
      maxH = Math.max(maxH, folderDepth(f.path) - baseDepth + 1);
    }
  }
  return maxH;
}

/** Checks whether folder srcPath can be moved under targetParent ('' = root). */
export function canMoveFolder(
  srcPath: string,
  targetParent: string,
  folders: Map<string, FolderMeta>,
): { ok: boolean; reason?: string; toPath?: string } {
  if (!srcPath) return { ok: false, reason: 'Nothing to move' };
  const name = folderName(srcPath);
  const toPath = targetParent ? `${targetParent}/${name}` : name;
  if (toPath.toLowerCase() === srcPath.toLowerCase()) {
    return { ok: false, reason: 'Folder is already here' };
  }
  if (targetParent && isSameOrDescendant(targetParent, srcPath)) {
    return { ok: false, reason: 'Cannot move a folder into itself' };
  }
  const newMaxDepth = folderDepth(targetParent) + subtreeHeight(folders, srcPath);
  if (newMaxDepth > MAX_FOLDER_DEPTH) {
    return { ok: false, reason: `Nesting is too deep (maximum ${MAX_FOLDER_DEPTH})` };
  }
  for (const f of folders.values()) {
    if (f.path.toLowerCase() === toPath.toLowerCase()) {
      return { ok: false, reason: 'A folder with this name already exists here' };
    }
  }
  return { ok: true, toPath };
}

/** Checks whether moving noteIds to targetFolder changes at least one note. */
export function canMoveNotesTo(noteIds: string[], notes: Map<string, Meta>, targetFolder: string): boolean {
  if (!noteIds.length) return false;
  const targetKey = targetFolder.toLowerCase();
  return noteIds.some((id) => {
    const m = notes.get(id);
    return Boolean(m && !m.trashed && (m.folder || '').toLowerCase() !== targetKey);
  });
}

/** Builds a sorted folder tree with direct and recursive note counts. */
export function buildFolderTree(folders: Map<string, FolderMeta>, notes: Map<string, Meta>): FolderNode[] {
  const byKey = new Map<string, FolderNode>();
  const roots: FolderNode[] = [];

  const ensureNode = (rawPath: string, meta?: FolderMeta): FolderNode => {
    const clean = normalizeFolderPath(rawPath);
    const key = clean.toLowerCase();
    const existing = byKey.get(key);
    if (existing) {
      if (meta) {
        existing.path = meta.path;
        existing.name = folderName(meta.path);
        existing.icon = meta.icon;
        existing.color = meta.color;
      }
      return existing;
    }
    const parentPath = parentFolder(clean);
    const node: FolderNode = {
      name: folderName(clean),
      path: meta?.path ?? clean,
      icon: meta?.icon ?? null,
      color: meta?.color ?? null,
      ownCount: 0,
      totalCount: 0,
      depth: folderDepth(clean) - 1,
      children: [],
    };
    byKey.set(key, node);
    if (parentPath) {
      const parent = ensureNode(parentPath);
      parent.children.push(node);
    } else {
      roots.push(node);
    }
    return node;
  };

  for (const f of folders.values()) {
    if (f.path) ensureNode(f.path, f);
  }
  for (const n of notes.values()) {
    if (n.trashed || !n.folder) continue;
    const node = ensureNode(n.folder);
    node.ownCount++;
  }

  const finalize = (list: FolderNode[]): number => {
    list.sort((a, b) => collator.compare(a.name, b.name));
    let sum = 0;
    for (const node of list) {
      const sub = finalize(node.children);
      node.totalCount = node.ownCount + sub;
      sum += node.totalCount;
    }
    return sum;
  };
  finalize(roots);
  return roots;
}

export function findFolderNode(tree: FolderNode[], path: string): FolderNode | null {
  const key = path.toLowerCase();
  const walk = (list: FolderNode[]): FolderNode | null => {
    for (const n of list) {
      if (n.path.toLowerCase() === key) return n;
      if (key.startsWith(`${n.path.toLowerCase()}/`)) {
        const hit = walk(n.children);
        if (hit) return hit;
      }
    }
    return null;
  };
  return walk(tree);
}

export function flattenFolders(tree: FolderNode[], closed?: ReadonlySet<string>): FolderNode[] {
  const out: FolderNode[] = [];
  const walk = (list: FolderNode[]) => {
    for (const n of list) {
      out.push(n);
      if (n.children.length && (!closed || !closed.has(n.path.toLowerCase()))) {
        walk(n.children);
      }
    }
  };
  walk(tree);
  return out;
}

/** Counts all non-trashed notes inside a folder (recursively). */
export function countNotesInFolder(notes: Map<string, Meta>, folderPath: string): number {
  let count = 0;
  for (const n of notes.values()) {
    if (!n.trashed && n.folder && isSameOrDescendant(n.folder, folderPath)) count++;
  }
  return count;
}
