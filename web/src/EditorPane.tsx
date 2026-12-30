import { startCompletion } from '@codemirror/autocomplete';
import { redo, undo } from '@codemirror/commands';
import { Transaction } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Confirm, Popover } from './bits';
import {
  applyExternal, createState, External, extractHeadings, findFirstMatch, getFindInfo,
  setFindState, setJumpHighlight, stepFind, updateFind,
} from './editor';
import { loadNoteFolds, refreshPageCardsEffect, setFoldsEffect } from './editor/blockExt';
import { insertFiles, setLine, wrap } from './editor/commands';
import { DesktopBlocks } from './editor/DesktopBlocks';
import { shiftItems } from './editor/lists';
import { folderName, folderSegments } from './folders';
import { FolderIcon, Icon, Logo } from './icons';
import type { MoveTarget } from './MoveFolderModal';
import { copyText, haptic, nativeShare } from './native';
import { navBack, navCloseSheet, navOpenSheet, useIsMobile, useNav } from './nav';
import { PullIndicator, usePullToSearch } from './PullToSearch';
import { Sheet } from './Sheet';
import {
  commitExternal, createNote, destroy, edit, hasPendingOutbox, live, open, openBreadcrumb,
  restore, type Session, set, setEditorTokenRewriter, setPinned, toast, trash, useStore,
} from './store';

const stamp = new Intl.DateTimeFormat('en-US', { dateStyle: 'medium', timeStyle: 'short' });

export function EditorPane({
  onPanels,
  onSwitcher,
  onOpenMove,
}: {
  onPanels: () => void;
  onSwitcher: () => void;
  onOpenMove: (target: MoveTarget) => void;
}) {
  const s = useStore();
  const nav = useNav();
  const isMobile = useIsMobile();
  const editorEl = useRef<HTMLElement>(null);
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  const scrollerRef = useRef<HTMLElement | null>(null);
  const shown = useRef<{ session: Session | null; readOnly: boolean }>({ session: null, readOnly: false });
  const handledJump = useRef<number>(0);
  const jumpTimer = useRef<number>(0);
  const file = useRef<HTMLInputElement>(null);
  const findInput = useRef<HTMLInputElement>(null);
  const [confirm, setConfirm] = useState(false);
  const [scrolledTitle, setScrolledTitle] = useState(false);
  const [editorFocused, setEditorFocused] = useState(false);
  const [findQuery, setFindQuery] = useState('');
  const [findStats, setFindStats] = useState({ total: 0, index: 0 });
  const n = s.session;
  const meta = n ? s.notes.get(n.id) : undefined;
  const noteFolder = n ? (meta?.folder ?? n.folder ?? '') : '';
  const folderSegs = useMemo(() => folderSegments(noteFolder), [noteFolder]);
  const leafFolderMeta = noteFolder ? s.folders.get(noteFolder) : undefined;
  const findOpen = isMobile && s.screen === 'editor' && nav.sheet === 'find';

  useEffect(() => {
    const v = new EditorView({ parent: host.current! });
    view.current = v;
    scrollerRef.current = v.scrollDOM;
    const onScroll = () => setScrolledTitle(v.scrollDOM.scrollTop > 42);
    const onFocusIn = () => setEditorFocused(true);
    const onFocusOut = (e: FocusEvent) => {
      const next = e.relatedTarget as HTMLElement | null;
      if (next && next.closest('.mobile-toolbar')) return;
      setEditorFocused(false);
    };
    v.scrollDOM.addEventListener('scroll', onScroll, { passive: true });
    v.dom.addEventListener('focusin', onFocusIn);
    v.dom.addEventListener('focusout', onFocusOut);
    setEditorTokenRewriter((noteId, fromToken, toToken) => {
      if (shown.current.session?.id !== noteId) return;
      const docStr = v.state.doc.toString();
      if (!docStr.includes(fromToken)) return;
      const changes: { from: number; to: number; insert: string }[] = [];
      let idx = 0;
      while ((idx = docStr.indexOf(fromToken, idx)) >= 0) {
        changes.push({ from: idx, to: idx + fromToken.length, insert: toToken });
        idx += fromToken.length;
      }
      if (changes.length) {
        v.dispatch({
          changes,
          annotations: [External.of(true), Transaction.addToHistory.of(false)],
        });
      }
    });
    return () => {
      setEditorTokenRewriter(null);
      clearTimeout(jumpTimer.current);
      v.scrollDOM.removeEventListener('scroll', onScroll);
      v.dom.removeEventListener('focusin', onFocusIn);
      v.dom.removeEventListener('focusout', onFocusOut);
      v.destroy();
      view.current = null;
      scrollerRef.current = null;
      shown.current = { session: null, readOnly: false };
    };
  }, []);

  useEffect(() => {
    const v = view.current!;
    if (!n) { shown.current = { session: null, readOnly: false }; setScrolledTitle(false); return; }
    if (shown.current.session !== n || shown.current.readOnly !== n.readOnly) {
      const fresh = shown.current.session !== n;
      shown.current = { session: n, readOnly: n.readOnly };
      v.setState(createState(n.body, n.readOnly, (body) => edit(n, body)));
      if (fresh) {
        v.scrollDOM.scrollTop = 0;
        setScrolledTitle(false);
        if (!isMobile) host.current!.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 130, easing: 'ease-out' });
        const savedFolds = loadNoteFolds(n.id, v.state);
        if (savedFolds.size) v.dispatch({ effects: setFoldsEffect.of(savedFolds) });
      }
      if (n.isNew && !n.pendingFiles?.length) {
        v.dispatch({ selection: { anchor: v.state.doc.line(1).to } });
        v.focus();
        requestAnimationFrame(() => {
          if (view.current && shown.current.session === n) {
            if (!view.current.hasFocus) view.current.focus();
            if (view.current.hasFocus) setEditorFocused(true);
          }
        });
      }
      if (n.pendingFiles?.length) {
        const files = n.pendingFiles;
        n.pendingFiles = undefined;
        const end = v.state.doc.length;
        v.dispatch({ changes: { from: end, insert: '\n\n' }, selection: { anchor: end + 2 } });
        void insertFiles(v, files, end + 2);
      }
    } else if (n.pendingExternal && !n.dirty && !n.saving && !hasPendingOutbox(n.id) && !v.composing) {
      const next = commitExternal(n);
      if (next !== null) applyExternal(v, next);
    }
  });

  // Refresh [[page]] cards when the note list changes.
  useEffect(() => {
    const v = view.current;
    if (!v || !n || !n.body.includes('[[')) return;
    v.dispatch({ effects: refreshPageCardsEffect.of(Date.now()) });
  }, [s.notes]);

  // Scroll to and highlight a search match or task line.
  useEffect(() => {
    const v = view.current;
    const j = s.jump;
    if (!v || !n || !j || j.id !== n.id || j.token === handledJump.current) return;
    handledJump.current = j.token;
    clearTimeout(jumpTimer.current);

    requestAnimationFrame(() => {
      if (!view.current || shown.current.session !== n) return;
      const doc = v.state.doc;
      if (j.line) {
        const ln = doc.line(Math.max(1, Math.min(j.line, doc.lines)));
        v.dispatch({
          selection: { anchor: ln.to },
          effects: [
            setJumpHighlight.of({ from: ln.from, to: ln.to, line: true }),
            EditorView.scrollIntoView(ln.from, { y: 'center' }),
          ],
        });
      } else if (j.query) {
        const match = findFirstMatch(doc.toString(), j.query);
        if (match) {
          v.dispatch({
            selection: { anchor: match.from },
            effects: [
              setJumpHighlight.of({ from: match.from, to: match.to }),
              EditorView.scrollIntoView(match.from, { y: 'center' }),
            ],
          });
        }
      }
      jumpTimer.current = window.setTimeout(() => {
        if (view.current) view.current.dispatch({ effects: setJumpHighlight.of(null) });
      }, 2600);
    });
  }, [s.jump, n]);

  // Sync the mobile "Find in note" bar with CodeMirror decorations.
  useEffect(() => {
    const v = view.current;
    if (!v) return;
    if (!findOpen) {
      if (findQuery) setFindQuery('');
      setFindStats({ total: 0, index: 0 });
      v.dispatch({ effects: setFindState.of(null) });
      return;
    }
    const t = window.setTimeout(() => findInput.current?.focus(), 60);
    return () => clearTimeout(t);
  }, [findOpen]);

  const applyFindQuery = (q: string) => {
    setFindQuery(q);
    if (!view.current) return;
    const info = updateFind(view.current, q, 0);
    setFindStats({ total: info.total, index: info.index });
  };

  const jumpFind = (delta: 1 | -1) => {
    if (!view.current) return;
    haptic('tick');
    const info = stepFind(view.current, delta);
    setFindStats({ total: info.total, index: info.index });
  };

  const pull = usePullToSearch(
    scrollerRef,
    isMobile && s.screen === 'editor' && Boolean(n) && !nav.sheet,
    () => navOpenSheet('find'),
  );

  const liveHead = useMemo(() => (n ? live(n.body) : null), [n?.body]);
  const noteTitle = liveHead?.title || meta?.title || 'Untitled';
  const headings = useMemo(() => (n && nav.sheet === 'info' ? extractHeadings(n.body) : []), [n?.body, nav.sheet]);

  const FORMAT: [string, string, string, () => void][] = [
    ['heading', 'Heading', '⌘1–4', () => setLine(view.current!, 'heading')],
    ['bold', 'Bold', '⌘B', () => wrap(view.current!, '**')],
    ['italic', 'Italic', '⌘I', () => wrap(view.current!, '*')],
    ['bullet', 'Bullet list', '⌘⇧8', () => setLine(view.current!, 'bullet')],
    ['number', 'Numbered list', '⌘⇧7', () => setLine(view.current!, 'number')],
    ['todo', 'Task', '⌘⇧9', () => setLine(view.current!, 'task')],
    ['quote', 'Quote', '', () => setLine(view.current!, 'quote')],
    ['image', 'Image or file', '', () => file.current?.click()],
  ];
  const keep = (e: React.MouseEvent) => e.preventDefault();

  const runToolbar = (fn: (v: EditorView) => void) => {
    const v = view.current;
    if (!v || v.state.readOnly) return;
    haptic('tick');
    fn(v);
    if (!v.hasFocus) v.focus();
  };

  const insertWiki = (v: EditorView) => {
    const { from, to } = v.state.selection.main;
    const selected = v.state.sliceDoc(from, to);
    if (selected) {
      v.dispatch({ changes: { from, to, insert: `[[${selected}]]` }, selection: { anchor: from + selected.length + 4 }, userEvent: 'input' });
    } else {
      v.dispatch({ changes: { from, to, insert: '[[' }, selection: { anchor: from + 2 }, userEvent: 'input' });
      startCompletion(v);
    }
  };

  const hideKeyboard = () => {
    haptic('tick');
    view.current?.contentDOM.blur();
    (document.activeElement as HTMLElement | null)?.blur?.();
    setEditorFocused(false);
  };

  const jumpToHeading = (lineNo: number) => {
    navCloseSheet(() => {
      const v = view.current;
      if (!v) return;
      const ln = v.state.doc.line(Math.max(1, Math.min(lineNo, v.state.doc.lines)));
      v.dispatch({
        selection: { anchor: ln.to },
        effects: [
          setJumpHighlight.of({ from: ln.from, to: ln.to, line: true }),
          EditorView.scrollIntoView(ln.from, { y: 'start', yMargin: 28 }),
        ],
      });
      clearTimeout(jumpTimer.current);
      jumpTimer.current = window.setTimeout(() => {
        if (view.current) view.current.dispatch({ effects: setJumpHighlight.of(null) });
      }, 1800);
    });
  };

  const doShare = async () => {
    if (!n) return;
    navCloseSheet();
    const res = await nativeShare(noteTitle, n.body);
    if (res === 'copy') toast('Text copied');
  };

  const doCopyText = async () => {
    if (!n) return;
    navCloseSheet();
    haptic('ok');
    await copyText(n.body);
    toast('Text copied');
  };

  const doCopyLink = async () => {
    if (!n) return;
    navCloseSheet();
    haptic('ok');
    await copyText(`[[${noteTitle}]]`);
    toast('Link copied');
  };

  const mobileFormatTiles = (
    <>
      <h3 className="sheet-section-title">Headings &amp; style</h3>
      <div className="tile-grid">
        <button type="button" className="tile" onClick={() => navCloseSheet(() => setLine(view.current!, 'h1'))}><span className="tile-glyph">H1</span><em>Heading 1</em></button>
        <button type="button" className="tile" onClick={() => navCloseSheet(() => setLine(view.current!, 'h2'))}><span className="tile-glyph">H2</span><em>Heading 2</em></button>
        <button type="button" className="tile" onClick={() => navCloseSheet(() => setLine(view.current!, 'h3'))}><span className="tile-glyph">H3</span><em>Heading 3</em></button>
        <button type="button" className="tile" onClick={() => navCloseSheet(() => setLine(view.current!, 'quote'))}><Icon name="quote" size={21} /><em>Quote</em></button>
        <button type="button" className="tile" onClick={() => navCloseSheet(() => wrap(view.current!, '**'))}><Icon name="bold" size={21} /><em>Bold</em></button>
        <button type="button" className="tile" onClick={() => navCloseSheet(() => wrap(view.current!, '*'))}><Icon name="italic" size={21} /><em>Italic</em></button>
        <button type="button" className="tile" onClick={() => navCloseSheet(() => wrap(view.current!, '`'))}><Icon name="code" size={21} /><em>Code</em></button>
        <button type="button" className="tile" onClick={() => navCloseSheet(() => wrap(view.current!, '=='))}><Icon name="highlight" size={21} /><em>Highlight</em></button>
      </div>
      <h3 className="sheet-section-title">Lists &amp; insert</h3>
      <div className="tile-grid">
        <button type="button" className="tile" onClick={() => navCloseSheet(() => setLine(view.current!, 'bullet'))}><Icon name="bullet" size={21} /><em>Bullets</em></button>
        <button type="button" className="tile" onClick={() => navCloseSheet(() => setLine(view.current!, 'number'))}><Icon name="number" size={21} /><em>Numbered</em></button>
        <button type="button" className="tile" onClick={() => navCloseSheet(() => setLine(view.current!, 'task'))}><Icon name="todo" size={21} /><em>Task</em></button>
        <button type="button" className="tile" onClick={() => { file.current?.click(); navCloseSheet(); }}><Icon name="image" size={21} /><em>File</em></button>
      </div>
    </>
  );

  const wordCount = n ? (n.body.match(/[\p{L}\p{N}]+(?:[-’'][\p{L}\p{N}]+)*/gu)?.length ?? 0) : 0;
  const activeEditorSheet = isMobile && s.screen === 'editor' && n ? nav.sheet : null;

  return (
    <main className="editor" ref={editorEl} data-empty={!n || undefined} data-finding={findOpen || undefined}>
      <header data-collapsed={(isMobile && scrolledTitle) || undefined}>
        <button
          className="icon only-mobile"
          aria-label="Back to list"
          onClick={() => {
            if (isMobile) navBack();
            else set({ screen: 'list' });
          }}
        >
          <Icon name="back" />
        </button>
        <button className="icon only-desktop" title="Toggle panels (⌘\)" aria-label="Toggle panels" onClick={onPanels}><Icon name="panels" size={18} /></button>

        {isMobile ? (
          <button
            type="button"
            className="compact-title editor-sticky-title"
            data-visible={scrolledTitle || undefined}
            onClick={() => view.current?.scrollDOM.scrollTo({ top: 0, behavior: 'smooth' })}
          >
            {noteTitle}
          </button>
        ) : n ? (
          <nav className="breadcrumbs" aria-label="Note path">
            {folderSegs.length > 0 ? (
              folderSegs.map((seg, idx) => {
                const segMeta = s.folders.get(seg.path);
                const isLeaf = idx === folderSegs.length - 1;
                return (
                  <span key={seg.path} className="crumb-item">
                    <button
                      type="button"
                      className="crumb-folder-btn"
                      onClick={() => set({ view: { kind: 'folder', path: seg.path }, screen: 'list' })}
                    >
                      {isLeaf && <FolderIcon icon={segMeta?.icon ?? leafFolderMeta?.icon} color={segMeta?.color ?? leafFolderMeta?.color} size={14} />}
                      <span>{seg.name}</span>
                    </button>
                    {(!isLeaf || s.breadcrumbs.length > 0) && <Icon name="chevron" size={12} />}
                  </span>
                );
              })
            ) : (
              <span className="crumb-item">
                <button
                  type="button"
                  className="crumb-unfiled"
                  onClick={() => set({ view: { kind: 'unfiled' }, screen: 'list' })}
                >
                  No folder
                </button>
                {s.breadcrumbs.length > 0 && <Icon name="chevron" size={12} />}
              </span>
            )}
            {s.breadcrumbs.map((c) => (
              <span key={c.id} className="crumb-item">
                <button type="button" onClick={() => openBreadcrumb(c.id)}>{c.title}</button>
                <Icon name="chevron" size={12} />
              </span>
            ))}
            {s.breadcrumbs.length > 0 && <span className="crumb-current">{noteTitle}</span>}
          </nav>
        ) : (
          <span className="grow" />
        )}

        <i className="state" data-status={s.status} hidden />

        {!isMobile && (
          <button className="icon only-mobile" aria-label="Quick open" onClick={onSwitcher}><Icon name="search" size={18} /></button>
        )}

        {n && !n.readOnly && (isMobile ? (
          <div className="header-actions">
            <button type="button" className="icon" aria-label="Format" onMouseDown={keep} onClick={() => navOpenSheet('format')}><Icon name="format" size={20} /></button>
            <button type="button" className="icon" aria-label="Note info" onMouseDown={keep} onClick={() => navOpenSheet('info')}><Icon name="info" size={20} /></button>
            <button type="button" className="icon" aria-label="More" onMouseDown={keep} onClick={() => navOpenSheet('more')}><Icon name="more" size={20} /></button>
          </div>
        ) : (
          <>
            <Popover icon="format" label="Format">{(close) => FORMAT.map(([icon, label, key, run]) => (
              <button key={icon} className="with-icon" onMouseDown={keep} onClick={() => { close(); run(); }}><Icon name={icon} size={17} /><span>{label}</span><kbd>{key}</kbd></button>
            ))}</Popover>
            <Popover icon="info" label="Note info">{(close) => (
              <dl>
                <dt>Words</dt><dd>{wordCount}</dd>
                <dt>Characters</dt><dd>{n.body.length}</dd>
                <dt>Folder</dt><dd>{noteFolder || 'No folder'}</dd>
                <dt>Created</dt><dd>{stamp.format(meta?.created ?? n.created)}</dd>
                {meta && <><dt>Modified</dt><dd>{stamp.format(meta.updated)}</dd></>}
                {n.backlinks.length > 0 && <div><h3>Backlinks</h3>{n.backlinks.map((b) => <button key={b.id} onClick={() => { close(); void open(b.id); }}>{b.title || 'Untitled'}</button>)}</div>}
              </dl>
            )}</Popover>
            <Popover icon="more" label="More">{(close) => <>
              <button className="with-icon" onClick={() => { close(); onOpenMove({ kind: 'notes', ids: [n.id] }); }}><Icon name="folderMove" size={17} /><span>Move to folder…</span><kbd>⌘⇧M</kbd></button>
              <button className="with-icon" disabled={n.isNew} onClick={() => { close(); void setPinned([n.id], !meta?.pinned); }}><Icon name="pin" size={17} /><span>{meta?.pinned ? 'Unpin' : 'Pin'}</span></button>
              <button className="with-icon danger" onClick={() => { close(); void trash([n.id]); }}><Icon name="trash" size={17} /><span>Move to Trash</span></button>
            </>}</Popover>
          </>
        ))}
      </header>

      {isMobile && n && s.breadcrumbs.length > 0 && (
        <nav className="mobile-breadcrumbs" aria-label="Back to parent page">
          {(() => {
            const parent = s.breadcrumbs[s.breadcrumbs.length - 1];
            return (
              <button type="button" className="mobile-crumb-btn" onClick={() => openBreadcrumb(parent.id)}>
                <Icon name="back" size={16} />
                <span>{parent.title}</span>
              </button>
            );
          })()}
        </nav>
      )}

      {n?.readOnly && (
        <div className="banner">
          <span>Note is in Trash</span>
          <button onClick={() => void restore([n.id])}>Restore</button>
          <button
            disabled={!s.online}
            title={s.online ? undefined : 'Permanent deletion requires a connection to the server'}
            onClick={() => setConfirm(true)}
          >
            Delete permanently
          </button>
        </div>
      )}

      {isMobile && <PullIndicator {...pull} />}

      <div
        className="paper"
        ref={host}
        hidden={!n}
        style={isMobile && pull.pull > 0 ? {
          transform: `translate3d(0, ${pull.pull * 0.86}px, 0)`,
          transition: pull.dragging ? 'none' : 'transform 220ms cubic-bezier(.2, .9, .3, 1)',
        } : undefined}
      />

      {n && !n.readOnly && (
        <DesktopBlocks viewRef={view} editorRef={editorEl} noteId={n.id} onPickFile={() => file.current?.click()} />
      )}

      {!n && (
        <div className="welcome">
          <Logo size={40} />
          <dl>
            <dt>New note</dt><dd>⌥N</dd>
            <dt>New folder</dt><dd>⌘⇧N</dd>
            <dt>Quick open</dt><dd>⌘K</dd>
            <dt>Move to folder</dt><dd>⌘⇧M</dd>
            <dt>Search notes</dt><dd>⌘⇧F</dd>
            <dt>Toggle panels</dt><dd>⌘\</dd>
          </dl>
          <button className="primary" onClick={() => createNote()}>New note</button>
        </div>
      )}

      {isMobile && n && !n.readOnly && editorFocused && !findOpen && (
        <div className="mobile-toolbar" role="toolbar" aria-label="Formatting toolbar">
          <div className="mobile-toolbar-scroll">
            <button type="button" className="tb-btn" aria-label="Undo" onMouseDown={keep} onClick={() => runToolbar((v) => { undo(v); })}><Icon name="undo" size={19} /></button>
            <button type="button" className="tb-btn" aria-label="Redo" onMouseDown={keep} onClick={() => runToolbar((v) => { redo(v); })}><Icon name="redo" size={19} /></button>
            <button type="button" className="tb-btn" aria-label="Heading" onMouseDown={keep} onClick={() => runToolbar((v) => { setLine(v, 'heading'); })}><Icon name="heading" size={19} /></button>
            <button type="button" className="tb-btn" aria-label="Bold" onMouseDown={keep} onClick={() => runToolbar((v) => { wrap(v, '**'); })}><Icon name="bold" size={19} /></button>
            <button type="button" className="tb-btn" aria-label="Italic" onMouseDown={keep} onClick={() => runToolbar((v) => { wrap(v, '*'); })}><Icon name="italic" size={19} /></button>
            <button type="button" className="tb-btn" aria-label="Bullet list" onMouseDown={keep} onClick={() => runToolbar((v) => { setLine(v, 'bullet'); })}><Icon name="bullet" size={19} /></button>
            <button type="button" className="tb-btn" aria-label="Numbered list" onMouseDown={keep} onClick={() => runToolbar((v) => { setLine(v, 'number'); })}><Icon name="number" size={19} /></button>
            <button type="button" className="tb-btn" aria-label="Task" onMouseDown={keep} onClick={() => runToolbar((v) => { setLine(v, 'task'); })}><Icon name="todo" size={19} /></button>
            <button type="button" className="tb-btn" aria-label="Increase indent" onMouseDown={keep} onClick={() => runToolbar((v) => { shiftItems(v, 1); })}><Icon name="indent" size={19} /></button>
            <button type="button" className="tb-btn" aria-label="Decrease indent" onMouseDown={keep} onClick={() => runToolbar((v) => { shiftItems(v, -1); })}><Icon name="outdent" size={19} /></button>
            <button type="button" className="tb-btn" aria-label="Link to note" onMouseDown={keep} onClick={() => runToolbar(insertWiki)}><Icon name="link" size={19} /></button>
            <button type="button" className="tb-btn" aria-label="Photo or file" onMouseDown={keep} onClick={() => file.current?.click()}><Icon name="image" size={19} /></button>
          </div>
          <div className="mobile-toolbar-end">
            <button type="button" className="tb-btn" aria-label="Hide keyboard" onClick={hideKeyboard}><Icon name="keyboardDown" size={19} /></button>
          </div>
        </div>
      )}

      {findOpen && (
        <div className="find-panel" role="search" aria-label="Find in note">
          <div className="find-input-row">
            <Icon name="search" size={17} />
            <input
              ref={findInput}
              type="search"
              value={findQuery}
              placeholder="Find in note"
              aria-label="Find in note"
              onChange={(e) => applyFindQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing) return;
                if (e.key === 'Escape') { e.preventDefault(); navCloseSheet(); }
                if (e.key === 'Enter') { e.preventDefault(); jumpFind(e.shiftKey ? -1 : 1); }
              }}
            />
            {findQuery && (
              <button type="button" className="icon find-clear" aria-label="Clear" onClick={() => { applyFindQuery(''); findInput.current?.focus(); }}>
                <Icon name="close" size={15} />
              </button>
            )}
          </div>
          <div className="find-controls">
            <button type="button" className="icon" aria-label="Close find" onClick={() => navCloseSheet()}><Icon name="close" size={18} /></button>
            <span className="find-count" aria-live="polite">
              {findQuery.trim() ? (findStats.total > 0 ? `${findStats.index + 1} of ${findStats.total}` : '0 of 0') : ''}
            </span>
            <div className="find-nav">
              <button type="button" className="icon" aria-label="Previous match" disabled={findStats.total === 0} onClick={() => jumpFind(-1)}>
                <Icon name="back" size={17} />
              </button>
              <button type="button" className="icon" aria-label="Next match" disabled={findStats.total === 0} onClick={() => jumpFind(1)}>
                <Icon name="chevron" size={17} />
              </button>
            </div>
          </div>
        </div>
      )}

      {!isMobile && n && !n.readOnly && (
        <div className="tools" role="toolbar" aria-label="Formatting">
          {FORMAT.map(([icon, label, , run]) => <button key={icon} className="icon" aria-label={label} onMouseDown={keep} onClick={run}><Icon name={icon} /></button>)}
        </div>
      )}

      {activeEditorSheet === 'format' && (
        <Sheet title="Format" onClose={() => navCloseSheet()} restoreFocus={false}>
          {mobileFormatTiles}
        </Sheet>
      )}

      {activeEditorSheet === 'info' && n && (
        <Sheet title="Note info" onClose={() => navCloseSheet()}>
          <div className="info-stats">
            <div className="stat-box"><b>{wordCount}</b><span>Words</span></div>
            <div className="stat-box"><b>{n.body.length}</b><span>Characters</span></div>
          </div>
          <dl className="info-dates">
            <div><dt>Folder</dt><dd>{noteFolder || 'No folder'}</dd></div>
            <div><dt>Created</dt><dd>{stamp.format(meta?.created ?? n.created)}</dd></div>
            {meta && <div><dt>Modified</dt><dd>{stamp.format(meta.updated)}</dd></div>}
          </dl>
          {headings.length > 0 && (
            <div className="info-section">
              <h3 className="sheet-section-title">Outline</h3>
              <div className="sheet-list outline-list">
                {headings.map((h) => (
                  <button
                    key={`${h.line}:${h.text}`}
                    type="button"
                    className="sheet-row outline-row"
                    style={{ '--h-indent': Math.min(h.level - 1, 4) } as React.CSSProperties}
                    onClick={() => jumpToHeading(h.line)}
                  >
                    <em className="outline-lvl">H{h.level}</em>
                    <span>{h.text}</span>
                  </button>
                ))}
              </div>
            </div>
          )}
          {n.backlinks.length > 0 && (
            <div className="info-section">
              <h3 className="sheet-section-title">Backlinks</h3>
              <div className="sheet-list">
                {n.backlinks.map((b) => (
                  <button key={b.id} type="button" className="sheet-row" onClick={() => navCloseSheet(() => void open(b.id))}>
                    <Icon name="notes" size={17} />
                    <span>{b.title || 'Untitled'}</span>
                    <Icon name="chevron" size={14} />
                  </button>
                ))}
              </div>
            </div>
          )}
        </Sheet>
      )}

      {activeEditorSheet === 'more' && n && (
        <Sheet title="Actions" hideTitle onClose={() => navCloseSheet()}>
          <div className="sheet-list">
            <button type="button" className="sheet-row" onClick={() => navCloseSheet(() => onOpenMove({ kind: 'notes', ids: [n.id] }))}>
              <Icon name="folderMove" size={19} />
              <span>Move to folder</span>
              <em>{noteFolder ? folderName(noteFolder) : 'No folder'}</em>
            </button>
            <button type="button" className="sheet-row" disabled={n.isNew} onClick={() => navCloseSheet(() => void setPinned([n.id], !meta?.pinned))}>
              <Icon name="pin" size={19} />
              <span>{meta?.pinned ? 'Unpin' : 'Pin'}</span>
            </button>
            <button type="button" className="sheet-row" onClick={() => {
              const cur = view.current ? getFindInfo(view.current.state) : { total: 0, index: 0 };
              setFindStats({ total: cur.total, index: cur.index });
              navOpenSheet('find');
            }}>
              <Icon name="search" size={19} />
              <span>Find in note</span>
            </button>
            <button type="button" className="sheet-row" onClick={() => void doShare()}>
              <Icon name="share" size={19} />
              <span>Share</span>
            </button>
            <button type="button" className="sheet-row" onClick={() => void doCopyText()}>
              <Icon name="copy" size={19} />
              <span>Copy text</span>
            </button>
            <button type="button" className="sheet-row" onClick={() => void doCopyLink()}>
              <Icon name="link" size={19} />
              <span>Copy link</span>
              <em className="sheet-hint">[[…]]</em>
            </button>
            <div className="sheet-divider" />
            <button type="button" className="sheet-row danger" onClick={() => navCloseSheet(() => void trash([n.id]))}>
              <Icon name="trash" size={19} />
              <span>Move to Trash</span>
            </button>
          </div>
        </Sheet>
      )}

      <input ref={file} type="file" multiple hidden onChange={(e) => { const f = [...(e.target.files ?? [])]; e.target.value = ''; if (f.length) void insertFiles(view.current!, f); }} />
      {confirm && n && <Confirm title="Delete note permanently?" text="This cannot be undone." action="Delete permanently" onYes={() => void destroy([n.id])} close={() => setConfirm(false)} />}
    </main>
  );
}
