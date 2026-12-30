import { useEffect, useRef, useState } from 'react';
import { AccountSheet } from './AccountSheet';
import { api, ApiError, setUnauthorizedHandler } from './api';
import { BottomBar } from './BottomBar';
import { EditorPane } from './EditorPane';
import { Icon, Logo } from './icons';
import { ListPane } from './ListPane';
import { MoveFolderModal, type MoveTarget } from './MoveFolderModal';
import { canChangeServer, changeServer, haptic, nativeReady, needsApkUpdate, onNativeEvent, syncNativeTheme } from './native';
import { getNav, initNav, navBack, navCloseSheet, navOpenSheet, navToScreen, useIsMobile, useKeyboardHeight, useNav } from './nav';
import { applyServiceWorkerUpdate, registerServiceWorker, setSwUpdateListener } from './offline/swClient';
import { OutboxSheet } from './OutboxSheet';
import { SearchScreen } from './SearchScreen';
import { Sidebar } from './Sidebar';
import {
  createNote, getPendingGroups, hydrateLocal, open, persistSessionToIdb, set, setUsername,
  start, startOffline, state, stop, syncNow, useStore, wasLoggedInBefore,
} from './store';
import { Switcher } from './Switcher';
import { TasksScreen } from './TasksScreen';

type Gate = 'loading' | 'login' | 'setup' | 'nolink' | 'app' | 'down';
const setupCode = () => new URLSearchParams(location.hash.slice(1)).get('setup');

export function App() {
  const [gate, setGate] = useState<Gate>('loading');
  const [needsUsername, setNeedsUsername] = useState(false);

  const checkOnlineAndStart = async () => {
    try {
      const s = await api.state();
      setNeedsUsername(Boolean(s.needsUsername));
      if (s.authed) {
        if (s.username) setUsername(s.username);
        await start();
        setGate('app');
      } else {
        stop();
        setGate(s.configured ? 'login' : setupCode() ? 'setup' : 'nolink');
      }
    } catch {
      const hadAuth = await wasLoggedInBefore();
      if (hadAuth) {
        await hydrateLocal();
        startOffline();
        setGate('app');
      } else {
        setGate('down');
      }
    }
  };

  useEffect(() => {
    nativeReady();
    registerServiceWorker();
    setSwUpdateListener((ready) => set({ swUpdateReady: ready }));
    setUnauthorizedHandler(() => {
      // On 401 keep local cache and outbox; ask for credentials so edits can sync after sign-in.
      stop();
      setGate('login');
      void api.state().then((s) => setNeedsUsername(Boolean(s.needsUsername))).catch(() => {});
    });

    void (async () => {
      const hadAuth = await wasLoggedInBefore();
      if (hadAuth) {
        // Render local copy from IndexedDB immediately, then refresh against the server.
        await hydrateLocal();
        setGate('app');
        try {
          const s = await api.state();
          setNeedsUsername(Boolean(s.needsUsername));
          if (s.authed) {
            if (s.username) setUsername(s.username);
            await start();
          } else {
            stop();
            setGate(s.configured ? 'login' : setupCode() ? 'setup' : 'nolink');
          }
        } catch {
          startOffline();
        }
      } else {
        await checkOnlineAndStart();
      }
    })();
  }, []);

  if (gate === 'loading') return null;
  if (gate === 'app') {
    return (
      <Workspace
        onLogout={() => {
          setNeedsUsername(false);
          setGate('login');
        }}
      />
    );
  }
  return (
    <Door
      gate={gate}
      needsUsername={needsUsername}
      done={() => {
        if (location.hash) window.history.replaceState(null, '', '/');
        void checkOnlineAndStart();
      }}
      retry={checkOnlineAndStart}
    />
  );
}

function Door({
  gate,
  needsUsername,
  done,
  retry,
}: {
  gate: Gate;
  needsUsername: boolean;
  done: () => void;
  retry: () => void;
}) {
  const s = useStore();
  const [username, setUser] = useState(() => (gate === 'login' && !needsUsername ? (s.username ?? '') : ''));
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const pendingCount = getPendingGroups().length;
  const form = gate === 'login' || gate === 'setup';
  const showChangeServer = canChangeServer();

  useEffect(() => {
    if (gate === 'login' && !needsUsername && !username && s.username) {
      setUser(s.username);
    }
  }, [gate, needsUsername, s.username]);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      const res = await (gate === 'setup'
        ? api.setup(setupCode()!, username, password)
        : api.login(username, password));
      if (res.username) setUsername(res.username);
      done();
    } catch (err) {
      if (err instanceof ApiError && err.status === 0) {
        setError('Could not reach server. Check your connection and try again.');
      } else {
        setError((err as Error).message);
      }
    }
    setBusy(false);
  };

  return (
    <main className="door">
      <form method="post" onSubmit={submit}>
        <Logo size={44} />
        <h1>Hostnotes</h1>
        {gate === 'setup' && <p>Create your owner account. Choose a username and a password of at least 8 characters.</p>}
        {gate === 'nolink' && <p>Account is not set up yet. Open the setup link printed in the server logs on first start.</p>}
        {gate === 'down' && (
          <>
            <p>Could not reach the server.</p>
            <button type="button" className="primary" onClick={retry}>Retry</button>
          </>
        )}
        {gate === 'login' && needsUsername && (
          <p className="door-hint">Choose a username to go with your existing password.</p>
        )}
        {gate === 'login' && pendingCount > 0 && (
          <p className="door-pending" role="status">
            Session expired. {pendingCount === 1 ? '1 local change is' : `${pendingCount} local changes are`} saved on this device — sign in to sync.
          </p>
        )}
        {form && (
          <>
            <input
              type="text"
              name="username"
              autoFocus={!username}
              required
              maxLength={64}
              autoComplete="username"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              placeholder="Username"
              aria-label="Username"
              value={username}
              onChange={(e) => setUser(e.target.value)}
            />
            <div className="pw-field">
              <input
                type={showPassword ? 'text' : 'password'}
                name="password"
                autoFocus={Boolean(username)}
                required
                minLength={gate === 'setup' ? 8 : undefined}
                autoComplete={gate === 'setup' ? 'new-password' : 'current-password'}
                placeholder={gate === 'setup' ? 'Password (at least 8 characters)' : 'Password'}
                aria-label="Password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
              />
              <button
                type="button"
                className="icon pw-toggle"
                aria-label={showPassword ? 'Hide password' : 'Show password'}
                aria-pressed={showPassword}
                onClick={() => setShowPassword((v) => !v)}
              >
                <Icon name={showPassword ? 'eyeOff' : 'eye'} size={18} />
              </button>
            </div>
            <button className="primary" disabled={busy}>
              {busy ? (gate === 'setup' ? 'Creating…' : 'Signing in…') : (gate === 'setup' ? 'Create account' : 'Sign in')}
            </button>
            <p className="error" role="alert">{error}</p>
          </>
        )}
        {showChangeServer && (
          <button type="button" className="door-secondary" onClick={changeServer}>
            Change server
          </button>
        )}
      </form>
    </main>
  );
}

function Workspace({ onLogout }: { onLogout: () => void }) {
  const s = useStore();
  const nav = useNav();
  const isMobile = useIsMobile();
  const kb = useKeyboardHeight();
  const [selecting, setSelecting] = useState(false);
  const [updateDismissed, setUpdateDismissed] = useState(false);
  const [swDismissed, setSwDismissed] = useState(false);
  const [outboxDialog, setOutboxDialog] = useState(false);
  const [accountDialog, setAccountDialog] = useState(false);
  const photoInputRef = useRef<HTMLInputElement>(null);
  const [panels, setPanels] = useState(() => {
    const v = Number(localStorage.getItem('shn-panels') ?? 2);
    return v === 0 || v === 1 || v === 2 ? v : 2;
  });
  // Counter rather than boolean so rapid Esc + ⌘K never closes a newly opened dialog.
  const [switcher, setSwitcher] = useState(0);
  const [moveTarget, setMoveTarget] = useState<MoveTarget | null>(null);
  const opened = useRef(0);
  const showSwitcher = () => {
    const dialog = document.querySelector<HTMLDialogElement>('.switcher:not(.outbox-modal):not(.move-modal):not(.account-modal)');
    if (dialog?.open) dialog.close(); else setSwitcher(++opened.current);
  };
  const openOutbox = () => {
    if (isMobile) navOpenSheet('outbox');
    else setOutboxDialog(true);
  };
  const openAccount = () => {
    if (isMobile) navOpenSheet('account');
    else setAccountDialog(true);
  };
  const root = useRef<HTMLDivElement>(null);
  const [sizes, setSizes] = useState<[number, number]>(() => {
    const v = (localStorage.getItem('shn-sizes') ?? '').split(',').map(Number);
    return v.length === 2 && v.every((x) => x >= 150 && x <= 480) ? [v[0], v[1]] : [224, 268];
  });
  const drag = (i: 0 | 1) => (e: React.PointerEvent<HTMLDivElement>) => {
    const el = e.currentTarget;
    const x = e.clientX;
    const base = sizes;
    let next = base;
    el.setPointerCapture(e.pointerId);
    const move = (ev: PointerEvent) => {
      next = [...base];
      next[i] = Math.round(Math.max(i ? 200 : 150, Math.min(i ? 440 : 320, base[i] + ev.clientX - x)));
      setSizes(next);
    };
    el.addEventListener('pointermove', move);
    el.addEventListener('lostpointercapture', () => { el.removeEventListener('pointermove', move); localStorage.setItem('shn-sizes', next.join()); }, { once: true });
  };
  const cycle = () => setPanels((p) => { const n = p === 0 ? 2 : p - 1; localStorage.setItem('shn-panels', String(n)); return n; });

  useEffect(() => {
    syncNativeTheme();
    initNav((screen, noteId) => {
      set({ screen });
      if (screen === 'editor' && noteId && state.session?.id !== noteId && state.notes.has(noteId)) {
        void open(noteId, 'editor', { fromHistory: true });
      }
    });
    const last = localStorage.getItem('shn-last');
    if (!state.session && !getNav().noteId && last && state.notes.has(last)) {
      void open(last, 'list', { fromHistory: true });
    }

    const offNative = onNativeEvent((act) => {
      if (act.type === 'new') createNote();
      else if (act.type === 'search') {
        if (window.innerWidth <= 720) navToScreen('search');
        else window.dispatchEvent(new Event('shn-search'));
      } else if (act.type === 'open' && act.id) void open(act.id);
      else if (act.type === 'refresh') void syncNow({ silent: true });
    });

    const key = (e: KeyboardEvent) => {
      if (e.isComposing) return;
      const mod = e.metaKey || e.ctrlKey;
      if (mod && !e.shiftKey && !e.altKey && e.code === 'KeyK') { e.preventDefault(); showSwitcher(); }
      else if (mod && e.shiftKey && !e.altKey && e.code === 'KeyN') { e.preventDefault(); window.dispatchEvent(new CustomEvent('shn-new-folder', { detail: {} })); }
      else if (mod && e.shiftKey && !e.altKey && e.code === 'KeyM') {
        e.preventDefault();
        window.dispatchEvent(new Event('shn-request-move'));
      }
      else if (e.code === 'KeyN' && !e.shiftKey && (e.altKey !== mod)) { e.preventDefault(); createNote(); }
      else if (mod && e.code === 'Backslash') { e.preventDefault(); cycle(); }
      else if (mod && e.shiftKey && e.code === 'KeyF') { e.preventDefault(); window.dispatchEvent(new Event('shn-search')); }
    };
    window.addEventListener('keydown', key, true);
    return () => {
      offNative();
      window.removeEventListener('keydown', key, true);
    };
  }, []);

  // Re-initialize History API state when resizing down to mobile width.
  useEffect(() => {
    if (!isMobile) return;
    initNav((screen, noteId) => {
      set({ screen });
      if (screen === 'editor' && noteId && state.session?.id !== noteId && state.notes.has(noteId)) {
        void open(noteId, 'editor', { fromHistory: true });
      }
    });
  }, [isMobile]);

  // Interactive edge-swipe back (editor -> list/tasks/search, list -> folders).
  useEffect(() => {
    const el = root.current;
    if (!el || !isMobile) return;

    let tracking = false;
    let claiming = false;
    let startX = 0;
    let startY = 0;
    let lastX = 0;
    let lastT = 0;
    let vx = 0;
    let mode: 'editor' | 'list' | 'tasks' | 'search' | null = null;
    let topEl: HTMLElement | null = null;
    let underEl: HTMLElement | null = null;

    const screenEl = (name: string) => {
      if (name === 'editor') return el.querySelector<HTMLElement>(':scope > .editor');
      if (name === 'list') return el.querySelector<HTMLElement>(':scope > .list');
      if (name === 'folders') return el.querySelector<HTMLElement>(':scope > .sidebar');
      if (name === 'tasks') return el.querySelector<HTMLElement>(':scope > .tasks-screen');
      if (name === 'search') return el.querySelector<HTMLElement>(':scope > .search-screen');
      return null;
    };

    const clearStyles = (a: HTMLElement | null, b: HTMLElement | null) => {
      for (const node of [a, b]) {
        if (!node) continue;
        node.style.transition = '';
        node.style.transform = '';
        node.style.visibility = '';
        node.style.boxShadow = '';
        node.style.zIndex = '';
      }
    };

    const onStart = (e: TouchEvent) => {
      if (e.touches.length !== 1 || getNav().sheet) return;
      const t = e.touches[0];
      if (t.clientX > 28) return;
      const scr = state.screen;
      if (scr === 'folders') return;
      if (scr === 'list' && selecting) return;
      const curTop = screenEl(scr);
      const targetUnder = scr === 'editor' ? getNav().returnScreen : scr === 'list' ? 'folders' : 'list';
      const curUnder = screenEl(targetUnder);
      if (!curTop || !curUnder) return;
      tracking = true;
      claiming = false;
      mode = scr;
      topEl = curTop;
      underEl = curUnder;
      startX = lastX = t.clientX;
      startY = t.clientY;
      lastT = performance.now();
      vx = 0;
    };

    const onMove = (e: TouchEvent) => {
      if (!tracking || e.touches.length !== 1 || !topEl || !underEl) return;
      const t = e.touches[0];
      const dx = t.clientX - startX;
      const dy = t.clientY - startY;
      if (!claiming) {
        if (Math.abs(dy) > 12 && Math.abs(dy) >= Math.abs(dx)) { tracking = false; return; }
        if (dx > 8 && dx > Math.abs(dy) * 1.2) {
          claiming = true;
          topEl.style.transition = 'none';
          topEl.style.zIndex = '6';
          topEl.style.boxShadow = '-10px 0 28px rgba(0, 0, 0, 0.14)';
          underEl.style.transition = 'none';
          underEl.style.visibility = 'visible';
          underEl.style.zIndex = '5';
        } else {
          return;
        }
      }
      if (e.cancelable) e.preventDefault();
      const now = performance.now();
      const dt = Math.max(1, now - lastT);
      vx = (t.clientX - lastX) / dt;
      lastX = t.clientX;
      lastT = now;

      const w = el.clientWidth || window.innerWidth;
      const clamped = Math.max(0, Math.min(w, dx));
      const p = clamped / w;
      topEl.style.transform = `translate3d(${clamped}px, 0, 0)`;
      underEl.style.transform = `translate3d(${-25 * (1 - p)}%, 0, 0)`;
    };

    const onEnd = () => {
      if (!tracking) return;
      tracking = false;
      const a = topEl;
      const b = underEl;
      const m = mode;
      topEl = null;
      underEl = null;
      mode = null;
      if (!claiming || !a || !b) return;
      claiming = false;

      const w = el.clientWidth || window.innerWidth;
      const dx = Math.max(0, lastX - startX);
      const commit = dx / w > 0.34 || (dx > 42 && vx > 0.45);
      const ease = 'transform 200ms cubic-bezier(.2, .9, .3, 1)';
      a.style.transition = ease;
      b.style.transition = ease;

      if (commit) {
        haptic('tick');
        a.style.transform = 'translate3d(100%, 0, 0)';
        b.style.transform = 'translate3d(0, 0, 0)';
        window.setTimeout(() => {
          if (m === 'list') navToScreen('folders');
          else navBack();
          window.setTimeout(() => clearStyles(a, b), 45);
        }, 190);
      } else {
        a.style.transform = 'translate3d(0, 0, 0)';
        b.style.transform = 'translate3d(-25%, 0, 0)';
        window.setTimeout(() => clearStyles(a, b), 205);
      }
    };

    el.addEventListener('touchstart', onStart, { passive: true });
    el.addEventListener('touchmove', onMove, { passive: false });
    el.addEventListener('touchend', onEnd, { passive: true });
    el.addEventListener('touchcancel', onEnd, { passive: true });
    return () => {
      el.removeEventListener('touchstart', onStart);
      el.removeEventListener('touchmove', onMove);
      el.removeEventListener('touchend', onEnd);
      el.removeEventListener('touchcancel', onEnd);
    };
  }, [isMobile, selecting]);

  const showUpdateBanner = isMobile && needsApkUpdate() && !updateDismissed && s.screen !== 'editor' && s.screen !== 'search';
  const showSwBanner = s.swUpdateReady && !swDismissed && !showUpdateBanner;
  const hideBottomBar = s.screen === 'editor' || s.screen === 'search' || selecting || kb > 0;
  const showOutbox = isMobile ? nav.sheet === 'outbox' : outboxDialog;
  const showAccount = isMobile ? nav.sheet === 'account' : accountDialog;

  return (
    <div
      className="app"
      ref={root}
      style={{ '--w-side': `${sizes[0]}px`, '--w-list': `${sizes[1]}px` } as React.CSSProperties}
      data-panels={panels}
      data-screen={s.screen}
      data-return={nav.returnScreen}
      data-online={s.online ? '1' : '0'}
      data-bodies-synced={s.bodiesSynced ? '1' : '0'}
    >
      <Sidebar onOpenAccount={openAccount} onOpenMove={setMoveTarget} />
      <ListPane onSelectionChange={setSelecting} onOpenMove={setMoveTarget} onOpenOutbox={openOutbox} />
      {panels === 2 && <div className="grip" style={{ left: 'var(--w-side)' }} onPointerDown={drag(0)} />}
      {panels > 0 && <div className="grip" style={{ left: panels === 2 ? 'calc(var(--w-side) + var(--w-list))' : 'var(--w-list)' }} onPointerDown={drag(1)} />}
      {isMobile && <TasksScreen />}
      {isMobile && <SearchScreen />}
      <EditorPane onPanels={cycle} onSwitcher={showSwitcher} onOpenMove={setMoveTarget} />
      {isMobile && (
        <BottomBar
          hidden={hideBottomBar}
          onPickPhoto={() => photoInputRef.current?.click()}
        />
      )}
      {isMobile && (
        <input
          ref={photoInputRef}
          type="file"
          accept="image/*"
          multiple
          hidden
          onChange={(e) => {
            const files = [...(e.target.files ?? [])];
            e.target.value = '';
            if (files.length) createNote('', 'blank', files);
          }}
        />
      )}
      {showUpdateBanner && (
        <div className="apk-banner" role="region" aria-label="App update">
          <span>A new app version is available</span>
          <a href="https://github.com/Percique/hostnotes/releases/latest/download/hostnotes.apk" target="_blank" rel="noopener noreferrer">Update</a>
          <button type="button" className="icon" aria-label="Dismiss update" onClick={() => setUpdateDismissed(true)}>
            <Icon name="close" size={16} />
          </button>
        </div>
      )}
      {showSwBanner && (
        <div className="sw-banner" role="region" aria-label="Web app update">
          <span>Update available</span>
          <button
            type="button"
            className="sw-update-btn"
            onClick={() => { void applyServiceWorkerUpdate(() => persistSessionToIdb()); }}
          >
            Update
          </button>
          <button type="button" className="icon" aria-label="Dismiss update" onClick={() => setSwDismissed(true)}>
            <Icon name="close" size={16} />
          </button>
        </div>
      )}
      {switcher > 0 && <Switcher key={switcher} close={() => setSwitcher((v) => (v === switcher ? 0 : v))} />}
      {moveTarget && <MoveFolderModal target={moveTarget} close={() => setMoveTarget(null)} />}
      {showOutbox && (
        <OutboxSheet
          close={() => {
            if (isMobile) navCloseSheet();
            else setOutboxDialog(false);
          }}
        />
      )}
      {showAccount && (
        <AccountSheet
          close={() => {
            if (isMobile) navCloseSheet();
            else setAccountDialog(false);
          }}
          onLogout={onLogout}
        />
      )}
      {s.toast && (
        <div className="toast" role="status">
          <span>{s.toast.text}</span>
          {s.toast.undo && <button onClick={s.toast.undo}>Undo</button>}
          <button className="icon" aria-label="Close" onClick={() => set({ toast: null })}><Icon name="close" size={16} /></button>
        </div>
      )}
    </div>
  );
}
