import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Confirm, ContextMenu, type MenuItem } from './bits';
import {
  beginPointerDrag, type DragPayload, type DropTarget, registerDragCallbacks, useActiveDrag,
} from './dragState';
import {
  buildFolderTree, canMoveFolder, canMoveNotesTo, countNotesInFolder, flattenFolders,
  folderName, type FolderNode, parentFolder, validateFolderSegment,
} from './folders';
import { FolderStyleContent, FolderStylePopover } from './FolderStylePopover';
import { FolderIcon, Icon, Logo } from './icons';
import type { MoveTarget } from './MoveFolderModal';
import { addWidget, canAddWidget, haptic, isAndroidBrowser, needsApkUpdate, syncNativeTheme } from './native';
import { navToScreen, useIsMobile } from './nav';
import { Sheet } from './Sheet';
import {
  createFolder, createNote, deleteFolder, moveFolderTo, moveNotes, renameFolder,
  set, state as appState, toast, useStore, type View,
} from './store';

const THEMES = [
  ['', 'auto', 'Theme: System', 'Auto'],
  ['light', 'sun', 'Theme: Light', 'Light'],
  ['warm', 'leaf', 'Theme: Warm', 'Warm'],
  ['dark', 'moon', 'Theme: Dark', 'Dark'],
] as const;

const CLOSED_KEY = 'shn-folder-closed';

function pluralNotes(n: number): string {
  return n === 1 ? '1 note' : `${n} notes`;
}

function loadClosed(): Set<string> {
  try {
    const parsed = JSON.parse(localStorage.getItem(CLOSED_KEY) ?? '[]');
    return new Set(Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : []);
  } catch {
    return new Set();
  }
}

export function Sidebar({
  onOpenAccount,
  onOpenMove,
}: {
  onOpenAccount: () => void;
  onOpenMove: (target: MoveTarget) => void;
}) {
  const { notes, folders, view, online, username } = useStore();
  const isMobile = useIsMobile();
  const drag = useActiveDrag();
  const scrollRef = useRef<HTMLDivElement>(null);
  const treeRef = useRef<HTMLUListElement>(null);
  const inlineRef = useRef<HTMLInputElement>(null);
  const [collapsed, setCollapsed] = useState(false);

  const tree = useMemo(() => buildFolderTree(folders, notes), [folders, notes]);
  const [closed, setClosed] = useState<Set<string>>(loadClosed);
  const closedInit = useRef(localStorage.getItem(CLOSED_KEY) !== null);
  const closedRef = useRef(closed);
  closedRef.current = closed;

  // Collapse large archive branches (>8 subfolders) on first open so the tree stays calm.
  useEffect(() => {
    if (closedInit.current || !tree.length) return;
    closedInit.current = true;
    const countSub = (node: FolderNode): number =>
      node.children.reduce((acc, c) => acc + 1 + countSub(c), 0);
    const big = new Set<string>();
    const walk = (list: FolderNode[]) => {
      for (const n of list) {
        if (countSub(n) > 8) big.add(n.path.toLowerCase());
        else walk(n.children);
      }
    };
    walk(tree);
    if (big.size) {
      setClosed(big);
      try { localStorage.setItem(CLOSED_KEY, JSON.stringify([...big])); } catch {}
    }
  }, [tree]);

  const [theme, setTheme] = useState(() => localStorage.getItem('shn-theme') ?? '');
  const [focusedPath, setFocusedPath] = useState<string | null>(null);

  // Inline create or rename input inside the tree.
  const [creatingParent, setCreatingParent] = useState<string | null>(null);
  const [renamingPath, setRenamingPath] = useState<string | null>(null);
  const [draftName, setDraftName] = useState('');
  const submittingInline = useRef(false);

  // Context menu, icon/color popover, and delete confirmation.
  const [ctxMenu, setCtxMenu] = useState<{ x: number; y: number; path: string } | null>(null);
  const [stylePop, setStylePop] = useState<{ x: number; y: number; path: string } | null>(null);
  const [confirmDel, setConfirmDel] = useState<{ path: string; noteCount: number } | null>(null);

  // Mobile sheets (folder actions, style, create/rename).
  const [mobileMenuPath, setMobileMenuPath] = useState<string | null>(null);
  const [mobileStylePath, setMobileStylePath] = useState<string | null>(null);
  const [mobilePrompt, setMobilePrompt] = useState<{ mode: 'create' | 'rename'; path: string; value: string } | null>(null);

  const counts = useMemo(() => {
    const c = { all: 0, todo: 0, unfiled: 0, trash: 0 };
    for (const n of notes.values()) {
      if (n.trashed) { c.trash++; continue; }
      c.all++;
      if (n.todo > n.done) c.todo++;
      if (!n.folder) c.unfiled++;
    }
    return c;
  }, [notes]);

  const visibleFlat = useMemo(() => flattenFolders(tree, closed), [tree, closed]);

  const saveClosed = (next: Set<string>) => {
    try { localStorage.setItem(CLOSED_KEY, JSON.stringify([...next])); } catch {}
  };

  const toggle = (path: string) => {
    const key = path.toLowerCase();
    setClosed((old) => {
      const next = new Set(old);
      if (!next.delete(key)) next.add(key);
      saveClosed(next);
      return next;
    });
  };

  const ensureExpanded = (path: string) => {
    if (!path) return;
    const parts = path.split('/');
    setClosed((old) => {
      let changed = false;
      const next = new Set(old);
      let acc = '';
      for (const part of parts) {
        acc = acc ? `${acc}/${part}` : part;
        if (next.delete(acc.toLowerCase())) changed = true;
      }
      if (!changed) return old;
      saveClosed(next);
      return next;
    });
  };

  // Auto-expand collapsed folder while hovering over it during drag-and-drop.
  const expandTimer = useRef(0);
  const expandTarget = useRef<string | null>(null);

  useEffect(() => {
    if (isMobile) return;
    registerDragCallbacks({
      resolveTarget: (cx, cy, payload): DropTarget | null => {
        const el = document.elementFromPoint(cx, cy) as HTMLElement | null;
        const zone = el?.closest<HTMLElement>('[data-drop-folder]');
        if (!zone) return null;
        const folder = zone.dataset.dropFolder ?? '';
        if (payload.kind === 'folder') {
          const check = canMoveFolder(payload.path, folder, appState.folders);
          return { folder, allow: check.ok, reason: check.reason };
        }
        const ok = canMoveNotesTo(payload.ids, appState.notes, folder);
        return { folder, allow: ok, reason: ok ? undefined : 'Already in this folder' };
      },
      onHoverFolder: (folder) => {
        if (folder === expandTarget.current) return;
        clearTimeout(expandTimer.current);
        expandTarget.current = folder;
        if (folder && closedRef.current.has(folder.toLowerCase())) {
          expandTimer.current = window.setTimeout(() => {
            ensureExpanded(folder);
          }, 420);
        }
      },
      onDrop: (payload: DragPayload, target: DropTarget) => {
        if (!target.allow) return;
        if (payload.kind === 'folder') {
          void moveFolderTo(payload.path, target.folder);
        } else {
          void moveNotes(payload.ids, target.folder);
        }
      },
    });
    return () => {
      clearTimeout(expandTimer.current);
      registerDragCallbacks(null);
    };
  }, [isMobile]);

  const startCreate = (parent = '') => {
    if (!appState.online) { toast('Creating folders requires a connection to the server'); return; }
    if (isMobile) {
      setMobilePrompt({ mode: 'create', path: parent, value: '' });
      return;
    }
    if (parent) ensureExpanded(parent);
    setRenamingPath(null);
    setCreatingParent(parent);
    setDraftName('');
    submittingInline.current = false;
    requestAnimationFrame(() => {
      inlineRef.current?.focus();
      inlineRef.current?.scrollIntoView({ block: 'nearest' });
    });
  };

  const startRename = (path: string) => {
    if (!appState.online) { toast('Renaming folders requires a connection to the server'); return; }
    if (isMobile) {
      setMobilePrompt({ mode: 'rename', path, value: folderName(path) });
      return;
    }
    setCreatingParent(null);
    setRenamingPath(path);
    setDraftName(folderName(path));
    submittingInline.current = false;
    requestAnimationFrame(() => {
      const inp = inlineRef.current;
      if (!inp) return;
      inp.focus();
      inp.select();
    });
  };

  const cancelInline = () => {
    setCreatingParent(null);
    setRenamingPath(null);
    setDraftName('');
  };

  const commitInline = async () => {
    if (submittingInline.current) return;
    const raw = draftName.trim();
    if (!raw) { cancelInline(); return; }
    const err = validateFolderSegment(raw);
    if (err) {
      toast(err);
      requestAnimationFrame(() => inlineRef.current?.focus());
      return;
    }
    submittingInline.current = true;
    if (creatingParent !== null) {
      const fullPath = creatingParent ? `${creatingParent}/${raw}` : raw;
      cancelInline();
      const created = await createFolder(fullPath);
      if (created) {
        if (creatingParent) ensureExpanded(creatingParent);
        set({ view: { kind: 'folder', path: created.path }, screen: 'list' });
      }
    } else if (renamingPath) {
      const oldPath = renamingPath;
      const parent = parentFolder(oldPath);
      const nextPath = parent ? `${parent}/${raw}` : raw;
      cancelInline();
      if (nextPath !== oldPath) {
        await renameFolder(oldPath, nextPath);
      }
    }
    submittingInline.current = false;
  };

  // Global Escape cancels inline folder create/rename even if focus moved away.
  useEffect(() => {
    if (creatingParent === null && renamingPath === null) return;
    const onEsc = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.isComposing) {
        e.preventDefault();
        e.stopPropagation();
        cancelInline();
      }
    };
    document.addEventListener('keydown', onEsc, true);
    return () => document.removeEventListener('keydown', onEsc, true);
  }, [creatingParent, renamingPath]);

  // Global shortcut for new folder (⌘⇧N).
  useEffect(() => {
    const onNew = (e: Event) => {
      const detail = (e as CustomEvent<{ parent?: string }>).detail;
      const parent = detail?.parent ?? (appState.view.kind === 'folder' ? appState.view.path : '');
      startCreate(parent);
    };
    window.addEventListener('shn-new-folder', onNew);
    return () => window.removeEventListener('shn-new-folder', onNew);
  }, [isMobile]);

  const go = (v: View) => {
    if (isMobile) {
      haptic('tick');
      set({ view: v });
      navToScreen('list');
    } else {
      set({ view: v, screen: 'list' });
    }
  };

  const applyTheme = (t: string) => {
    if (t) { localStorage.setItem('shn-theme', t); document.documentElement.dataset.theme = t; }
    else { localStorage.removeItem('shn-theme'); delete document.documentElement.dataset.theme; }
    setTheme(t);
    syncNativeTheme();
  };
  const nextTheme = () => {
    const t = THEMES[(THEMES.findIndex((x) => x[0] === theme) + 1) % THEMES.length][0];
    applyTheme(t);
  };
  const [, themeIcon, themeLabel] = THEMES.find((x) => x[0] === theme) ?? THEMES[0];

  const askDelete = (path: string) => {
    if (!appState.online) { toast('Deleting folders requires a connection to the server'); return; }
    setConfirmDel({ path, noteCount: countNotesInFolder(notes, path) });
  };

  const folderMenuItems = (path: string, anchorX: number, anchorY: number): MenuItem[] => [
    {
      icon: 'notes',
      label: 'New note here',
      run: () => {
        set({ view: { kind: 'folder', path } });
        createNote('', 'blank', undefined, { folder: path });
      },
    },
    { icon: 'folderPlus', label: 'New subfolder', hint: online ? undefined : 'Offline', disabled: !online, title: !online ? 'Requires connection to server' : undefined, run: () => startCreate(path) },
    { icon: 'edit', label: 'Rename', hint: online ? 'F2' : 'Offline', disabled: !online, title: !online ? 'Requires connection to server' : undefined, run: () => startRename(path) },
    { icon: 'palette', label: 'Icon & color…', hint: online ? undefined : 'Offline', disabled: !online, title: !online ? 'Requires connection to server' : undefined, run: () => setStylePop({ x: anchorX, y: anchorY, path }) },
    { icon: 'folderMove', label: 'Move…', hint: online ? undefined : 'Offline', disabled: !online, title: !online ? 'Requires connection to server' : undefined, run: () => onOpenMove({ kind: 'folder', path }) },
    { icon: 'trash', label: 'Delete', hint: online ? '⌫' : 'Offline', danger: true, disabled: !online, title: !online ? 'Requires connection to server' : undefined, run: () => askDelete(path) },
  ];

  const focusTreeRow = (path: string) => {
    setFocusedPath(path);
    requestAnimationFrame(() => {
      treeRef.current?.querySelector<HTMLElement>(`[data-folder-path="${CSS.escape(path)}"]`)?.focus();
    });
  };

  const onTreeKeyDown = (e: React.KeyboardEvent, node: FolderNode) => {
    if (renamingPath || creatingParent !== null) return;
    const idx = visibleFlat.findIndex((n) => n.path === node.path);
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (visibleFlat[idx + 1]) focusTreeRow(visibleFlat[idx + 1].path);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (visibleFlat[idx - 1]) focusTreeRow(visibleFlat[idx - 1].path);
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      if (node.children.length) {
        if (closed.has(node.path.toLowerCase())) toggle(node.path);
        else focusTreeRow(node.children[0].path);
      }
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault();
      if (node.children.length && !closed.has(node.path.toLowerCase())) {
        toggle(node.path);
      } else {
        const up = parentFolder(node.path);
        if (up) focusTreeRow(up);
      }
    } else if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      go({ kind: 'folder', path: node.path });
    } else if (e.key === 'F2') {
      e.preventDefault();
      startRename(node.path);
    } else if (e.key === 'Delete' || e.key === 'Backspace') {
      e.preventDefault();
      askDelete(node.path);
    }
  };

  const dropStateFor = (folderPath: string): 'allow' | 'forbid' | undefined => {
    if (!drag?.target) return undefined;
    if (drag.target.folder.toLowerCase() !== folderPath.toLowerCase()) return undefined;
    return drag.target.allow ? 'allow' : 'forbid';
  };

  const renderInlineInput = (depth: number, key: string) => (
    <li key={key} role="none" className="folder-item">
      <div className="folder-row is-editing" style={{ '--depth': depth } as React.CSSProperties}>
        <span className="folder-chev-slot" aria-hidden="true" />
        <FolderIcon size={16} />
        <input
          ref={inlineRef}
          autoFocus
          className="folder-inline-input"
          value={draftName}
          placeholder="Folder name"
          aria-label={renamingPath ? 'Rename folder' : 'New folder name'}
          onChange={(e) => setDraftName(e.target.value)}
          onKeyDown={(e) => {
            e.stopPropagation();
            if (e.nativeEvent.isComposing) return;
            if (e.key === 'Enter') { e.preventDefault(); void commitInline(); }
            else if (e.key === 'Escape') { e.preventDefault(); cancelInline(); }
          }}
          onBlur={() => { void commitInline(); }}
        />
      </div>
    </li>
  );

  // Long press on a mobile folder row opens the folder actions sheet.
  const holdTimer = useRef(0);
  const holdFired = useRef(false);
  const holdPos = useRef({ x: 0, y: 0 });

  const renderBranch = (list: FolderNode[], depth: number) => (
    <>
      {list.map((node) => {
        const key = node.path.toLowerCase();
        const hasKids = node.children.length > 0;
        const isOpen = !closed.has(key);
        const isCurrent = view.kind === 'folder' && view.path.toLowerCase() === key;
        const isRenaming = renamingPath === node.path;
        const isTarget = ctxMenu?.path === node.path || stylePop?.path === node.path;
        const isDraggingSelf = drag?.payload.kind === 'folder' && drag.payload.path === node.path;
        const dropState = dropStateFor(node.path);
        const isTabbable = focusedPath ? focusedPath === node.path : (isCurrent || visibleFlat[0]?.path === node.path);

        if (isRenaming) {
          return (
            <li key={key} role="none" className="folder-item">
              <div className="folder-row is-editing" style={{ '--depth': depth } as React.CSSProperties}>
                <span className="folder-chev-slot" aria-hidden="true">
                  {hasKids && <Icon name="chevron" size={11} />}
                </span>
                <FolderIcon icon={node.icon} color={node.color} size={16} />
                <input
                  ref={inlineRef}
                  className="folder-inline-input"
                  value={draftName}
                  aria-label="Rename folder"
                  onChange={(e) => setDraftName(e.target.value)}
                  onKeyDown={(e) => {
                    e.stopPropagation();
                    if (e.nativeEvent.isComposing) return;
                    if (e.key === 'Enter') { e.preventDefault(); void commitInline(); }
                    else if (e.key === 'Escape') { e.preventDefault(); cancelInline(); }
                  }}
                  onBlur={() => { void commitInline(); }}
                />
              </div>
              {hasKids && isOpen && (
                <ul role="group" className="folder-children">
                  {renderBranch(node.children, depth + 1)}
                </ul>
              )}
            </li>
          );
        }

        return (
          <li
            key={key}
            role="treeitem"
            aria-level={depth + 1}
            aria-expanded={hasKids ? isOpen : undefined}
            aria-selected={isCurrent}
            className="folder-item"
          >
            <div
              className="folder-row"
              style={{ '--depth': depth } as React.CSSProperties}
              data-folder-path={node.path}
              data-drop-folder={node.path}
              data-drop={dropState}
              data-current={isCurrent || undefined}
              data-target={isTarget || undefined}
              data-dragging={isDraggingSelf || undefined}
              tabIndex={isMobile ? 0 : (isTabbable ? 0 : -1)}
              title={node.path}
              onKeyDown={(e) => onTreeKeyDown(e, node)}
              onFocus={() => setFocusedPath(node.path)}
              onClick={() => {
                if (holdFired.current) { holdFired.current = false; return; }
                go({ kind: 'folder', path: node.path });
              }}
              onDoubleClick={(e) => {
                if (isMobile) return;
                if ((e.target as HTMLElement).closest('.folder-chev')) return;
                e.preventDefault();
                e.stopPropagation();
                startRename(node.path);
              }}
              onContextMenu={(e) => {
                e.preventDefault();
                if (isMobile) { haptic('ok'); setMobileMenuPath(node.path); return; }
                setCtxMenu({ x: e.clientX, y: e.clientY, path: node.path });
              }}
              onPointerDown={(e) => {
                if (isMobile || !online) return;
                if ((e.target as HTMLElement).closest('.folder-chev')) return;
                beginPointerDrag(e, {
                  kind: 'folder',
                  path: node.path,
                  name: node.name,
                  icon: node.icon,
                  color: node.color,
                });
              }}
              onTouchStart={(e) => {
                if (!isMobile || e.touches.length !== 1) return;
                if ((e.target as HTMLElement).closest('.folder-chev')) return;
                clearTimeout(holdTimer.current);
                holdFired.current = false;
                holdPos.current = { x: e.touches[0].clientX, y: e.touches[0].clientY };
                holdTimer.current = window.setTimeout(() => {
                  holdFired.current = true;
                  haptic('ok');
                  setMobileMenuPath(node.path);
                }, 430);
              }}
              onTouchMove={(e) => {
                if (!holdTimer.current || e.touches.length !== 1) return;
                if (Math.hypot(e.touches[0].clientX - holdPos.current.x, e.touches[0].clientY - holdPos.current.y) > 10) {
                  clearTimeout(holdTimer.current);
                  holdTimer.current = 0;
                }
              }}
              onTouchEnd={() => { clearTimeout(holdTimer.current); holdTimer.current = 0; }}
              onTouchCancel={() => { clearTimeout(holdTimer.current); holdTimer.current = 0; }}
            >
              {depth > 0 && (
                <span className="folder-guides" aria-hidden="true">
                  {Array.from({ length: depth }, (_, i) => (
                    <i key={i} style={{ left: isMobile ? `calc(29px + ${i} * 18px)` : `calc(13px + ${i} * 16px)` }} />
                  ))}
                </span>
              )}
              {hasKids ? (
                <button
                  type="button"
                  tabIndex={-1}
                  className="folder-chev"
                  data-open={isOpen || undefined}
                  aria-label={`${isOpen ? 'Collapse' : 'Expand'} ${node.name}`}
                  onClick={(e) => { e.stopPropagation(); toggle(node.path); }}
                >
                  <Icon name="chevron" size={11} />
                </button>
              ) : (
                <span className="folder-chev-slot" aria-hidden="true" />
              )}
              <FolderIcon icon={node.icon} color={node.color} size={16} />
              <span className="folder-label">{node.name}</span>
              {node.totalCount > 0 && <em className="folder-count">{node.totalCount}</em>}
            </div>
            {(hasKids || creatingParent === node.path) && (
              <div className="folder-collapse" data-open={(isOpen || creatingParent === node.path) || undefined}>
                <div className="folder-collapse-inner">
                  {(isOpen || creatingParent === node.path) && (
                    <ul role="group" className="folder-children">
                      {creatingParent === node.path && renderInlineInput(depth + 1, '__new_child__')}
                      {renderBranch(node.children, depth + 1)}
                    </ul>
                  )}
                </div>
              </div>
            )}
          </li>
        );
      })}
    </>
  );

  const navItem = (
    kind: 'all' | 'todo' | 'unfiled' | 'trash',
    icon: string,
    label: string,
    dropFolder?: string,
  ) => (
    <button
      type="button"
      className="nav"
      aria-current={view.kind === kind || undefined}
      data-drop-folder={dropFolder}
      data-drop={dropFolder !== undefined ? dropStateFor(dropFolder) : undefined}
      onClick={() => go({ kind })}
    >
      <Icon name={icon} size={17} />
      <span>{label}</span>
      <em>{counts[kind] || ''}</em>
    </button>
  );

  const confirmDialog = confirmDel ? (
    <Confirm
      title={`Delete folder "${folderName(confirmDel.path)}"?`}
      text={
        confirmDel.noteCount > 0
          ? `${pluralNotes(confirmDel.noteCount)} inside will be moved to Trash. You can restore the folder and notes.`
          : 'This empty folder will be deleted.'
      }
      action="Delete"
      onYes={() => { void deleteFolder(confirmDel.path); }}
      close={() => setConfirmDel(null)}
    />
  ) : null;

  if (isMobile) {
    const showInstall = isAndroidBrowser();
    const showUpdate = needsApkUpdate();
    const showWidget = canAddWidget();
    return (
      <nav className="sidebar" aria-label="Sections and folders">
        <header className="mobile-top-header" data-collapsed={collapsed || undefined}>
          <span className="header-spacer" aria-hidden="true" />
          <button
            type="button"
            className="compact-title"
            data-visible={collapsed || undefined}
            onClick={() => scrollRef.current?.scrollTo({ top: 0, behavior: 'smooth' })}
          >
            Folders
          </button>
          <button
            type="button"
            className="icon"
            aria-label="New folder"
            disabled={!online}
            title={online ? 'New folder' : 'Requires connection to server'}
            onClick={() => startCreate('')}
          >
            <Icon name="folderPlus" size={20} />
          </button>
        </header>
        <div
          className="scroll tags-scroll"
          ref={scrollRef}
          onScroll={(e) => setCollapsed(e.currentTarget.scrollTop > 38)}
        >
          <div className="large-title-wrap">
            <h1 className="large-title">Folders</h1>
          </div>

          <div className="tags-card">
            {navItem('all', 'notes', 'All notes')}
            {navItem('todo', 'todo', 'With tasks')}
            {navItem('unfiled', 'unfiled', 'No folder')}
          </div>

          <div className="tags-section">
            <div className="mobile-sec-head">
              <h2 className="tags-section-title">Folders</h2>
              <button
                type="button"
                className="text-btn"
                disabled={!online}
                title={online ? 'New folder' : 'Requires connection to server'}
                onClick={() => startCreate('')}
              >
                + New
              </button>
            </div>
            {!online && (
              <p className="mobile-offline-hint">Creating and editing folders requires a connection to the server</p>
            )}
            {tree.length > 0 ? (
              <ul className="folder-tree tags-card" role="tree" aria-label="Folders" ref={treeRef}>
                {renderBranch(tree, 0)}
              </ul>
            ) : (
              <div className="tags-card mobile-folders-empty">
                <p>No folders yet</p>
              </div>
            )}
          </div>

          <div className="tags-card">
            {navItem('trash', 'trash', 'Trash')}
          </div>

          <div className="tags-section tags-footer-section">
            <h2 className="tags-section-title">Appearance</h2>
            <div className="theme-segment" role="radiogroup" aria-label="Color theme">
              {THEMES.map(([code, ic, fullLabel, shortLabel]) => (
                <button
                  key={code || 'auto'}
                  type="button"
                  role="radio"
                  aria-checked={theme === code}
                  aria-label={fullLabel}
                  className="theme-pill"
                  onClick={() => { haptic('tick'); applyTheme(code); }}
                >
                  <Icon name={ic} size={16} />
                  <span>{shortLabel}</span>
                </button>
              ))}
            </div>
          </div>

          <div className="tags-card tags-actions-card">
            {showUpdate && (
              <a className="nav tags-link" href="https://github.com/Percique/hostnotes/releases/latest/download/hostnotes.apk" target="_blank" rel="noopener noreferrer">
                <Icon name="download" size={18} />
                <span>Update app</span>
              </a>
            )}
            {showInstall && (
              <a className="nav tags-link" href="https://github.com/Percique/hostnotes/releases/latest/download/hostnotes.apk" target="_blank" rel="noopener noreferrer">
                <Icon name="download" size={18} />
                <span>Install app</span>
              </a>
            )}
            {showWidget && (
              <button type="button" className="nav" onClick={() => { haptic('tick'); addWidget(); }}>
                <Icon name="widget" size={18} />
                <span>Add widget</span>
              </button>
            )}
            <button type="button" className="nav" onClick={() => { haptic('tick'); onOpenAccount(); }}>
              <Icon name="user" size={18} />
              <span>Account</span>
              {username && <em>{username}</em>}
            </button>
          </div>
        </div>

        {mobileMenuPath && (
          <Sheet title={folderName(mobileMenuPath)} onClose={() => setMobileMenuPath(null)}>
            <div className="sheet-list">
              <button type="button" className="sheet-row" onClick={() => {
                const p = mobileMenuPath;
                setMobileMenuPath(null);
                set({ view: { kind: 'folder', path: p } });
                createNote('', 'blank', undefined, { folder: p });
              }}>
                <Icon name="notes" size={19} /><span>New note here</span>
              </button>
              <button type="button" className="sheet-row" disabled={!online} onClick={() => {
                const p = mobileMenuPath;
                setMobileMenuPath(null);
                startCreate(p);
              }}>
                <Icon name="folderPlus" size={19} /><span>New subfolder</span>{!online && <em className="sheet-hint">Offline</em>}
              </button>
              <button type="button" className="sheet-row" disabled={!online} onClick={() => {
                const p = mobileMenuPath;
                setMobileMenuPath(null);
                startRename(p);
              }}>
                <Icon name="edit" size={19} /><span>Rename</span>{!online && <em className="sheet-hint">Offline</em>}
              </button>
              <button type="button" className="sheet-row" disabled={!online} onClick={() => {
                const p = mobileMenuPath;
                setMobileMenuPath(null);
                setMobileStylePath(p);
              }}>
                <Icon name="palette" size={19} /><span>Icon &amp; color</span>{!online && <em className="sheet-hint">Offline</em>}
              </button>
              <button type="button" className="sheet-row" disabled={!online} onClick={() => {
                const p = mobileMenuPath;
                setMobileMenuPath(null);
                onOpenMove({ kind: 'folder', path: p });
              }}>
                <Icon name="folderMove" size={19} /><span>Move</span>{!online && <em className="sheet-hint">Offline</em>}
              </button>
              <div className="sheet-divider" />
              <button type="button" className="sheet-row danger" disabled={!online} onClick={() => {
                const p = mobileMenuPath;
                setMobileMenuPath(null);
                askDelete(p);
              }}>
                <Icon name="trash" size={19} /><span>Delete</span>{!online && <em className="sheet-hint">Offline</em>}
              </button>
            </div>
          </Sheet>
        )}

        {mobileStylePath && (
          <Sheet title="Icon & color" onClose={() => setMobileStylePath(null)}>
            <FolderStyleContent path={mobileStylePath} onDone={() => setMobileStylePath(null)} />
          </Sheet>
        )}

        {mobilePrompt && (
          <Sheet
            title={mobilePrompt.mode === 'create' ? (mobilePrompt.path ? `Subfolder in "${folderName(mobilePrompt.path)}"` : 'New folder') : 'Rename folder'}
            onClose={() => setMobilePrompt(null)}
          >
            <form
              className="folder-prompt-form"
              onSubmit={(e) => {
                e.preventDefault();
                const raw = mobilePrompt.value.trim();
                const err = validateFolderSegment(raw);
                if (err) { toast(err); return; }
                const cur = mobilePrompt;
                setMobilePrompt(null);
                if (cur.mode === 'create') {
                  const full = cur.path ? `${cur.path}/${raw}` : raw;
                  void createFolder(full).then((created) => {
                    if (created) {
                      if (cur.path) ensureExpanded(cur.path);
                      go({ kind: 'folder', path: created.path });
                    }
                  });
                } else {
                  const parent = parentFolder(cur.path);
                  const next = parent ? `${parent}/${raw}` : raw;
                  if (next !== cur.path) void renameFolder(cur.path, next);
                }
              }}
            >
              <input
                data-autofocus
                type="text"
                value={mobilePrompt.value}
                placeholder="Folder name"
                aria-label="Folder name"
                onChange={(e) => setMobilePrompt({ ...mobilePrompt, value: e.target.value })}
              />
              <button type="submit" className="primary" disabled={!mobilePrompt.value.trim()}>
                {mobilePrompt.mode === 'create' ? 'Create' : 'Save'}
              </button>
            </form>
          </Sheet>
        )}

        {confirmDialog}
      </nav>
    );
  }

  return (
    <nav className="sidebar" aria-label="Sections and folders">
      <header><Logo size={20} /><b>Hostnotes</b></header>
      <div className="scroll" ref={scrollRef}>
        <div className="side-group">
          {navItem('all', 'notes', 'All notes')}
          {navItem('todo', 'todo', 'With tasks')}
          {navItem('unfiled', 'unfiled', 'No folder', '')}
        </div>

        <div
          className="side-section"
          data-drop-folder={drag?.payload.kind === 'folder' ? '' : undefined}
          data-drop={drag?.payload.kind === 'folder' ? dropStateFor('') : undefined}
        >
          <span>Folders</span>
          <button
            type="button"
            className="side-plus"
            disabled={!online}
            title={online ? 'New folder (⌘⇧N)' : 'Creating folders requires a connection to the server'}
            aria-label="New folder"
            onClick={() => startCreate('')}
          >
            <Icon name="plus" size={14} />
          </button>
        </div>

        <ul
          className="folder-tree"
          role="tree"
          aria-label="Folders"
          ref={treeRef}
        >
          {creatingParent === '' && renderInlineInput(0, '__new_root__')}
          {renderBranch(tree, 0)}
        </ul>

        {tree.length === 0 && creatingParent === null && (
          <p className="side-empty-hint">Create folders to organize your notes</p>
        )}

        {drag?.payload.kind === 'folder' && parentFolder(drag.payload.path) !== '' && (
          <div
            className="side-root-drop"
            data-drop-folder=""
            data-drop={dropStateFor('')}
          >
            Move to top level
          </div>
        )}
      </div>

      <div className="side-bottom">
        {navItem('trash', 'trash', 'Trash')}
      </div>

      <footer>
        <button type="button" className="side-account-btn" title="Account" aria-label="Account" onClick={onOpenAccount}>
          <Icon name="user" size={16} />
          <span>{username || 'Account'}</span>
        </button>
        <button type="button" className="icon" title={themeLabel} aria-label={themeLabel} onClick={nextTheme}><Icon name={themeIcon} size={17} /></button>
      </footer>

      {ctxMenu && (
        <ContextMenu
          x={ctxMenu.x}
          y={ctxMenu.y}
          items={folderMenuItems(ctxMenu.path, ctxMenu.x, ctxMenu.y)}
          close={() => setCtxMenu(null)}
        />
      )}
      {stylePop && (
        <FolderStylePopover
          x={stylePop.x}
          y={stylePop.y}
          path={stylePop.path}
          close={() => setStylePop(null)}
        />
      )}
      {confirmDialog}

      {/* Floating drag ghost for notes or folders */}
      {drag && createPortal(
        <div
          className="dnd-ghost"
          data-forbid={(drag.target && !drag.target.allow) || undefined}
          style={{
            transform: `translate3d(${Math.max(12, Math.min(drag.x + 14, window.innerWidth - 260))}px, ${Math.max(12, Math.min(drag.y - 16, window.innerHeight - 54))}px, 0)`,
          }}
          aria-hidden="true"
        >
          {drag.payload.kind === 'folder' ? (
            <>
              <FolderIcon icon={drag.payload.icon} color={drag.payload.color} size={15} />
              <span>{drag.payload.name}</span>
            </>
          ) : (
            <>
              <Icon name="notes" size={15} />
              <span>{drag.payload.label}</span>
              {drag.payload.count > 1 && <em>{drag.payload.count}</em>}
            </>
          )}
          {drag.target && !drag.target.allow && drag.target.reason && (
            <small className="dnd-forbid-note">{drag.target.reason}</small>
          )}
        </div>,
        document.body,
      )}
    </nav>
  );
}
