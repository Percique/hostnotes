import { useEffect, useMemo, useRef, useState } from 'react';
import { Icon } from './icons';
import { haptic } from './native';
import { completeTask, createNote, ensureBodiesLoadedFromDb, extractOpenTasks, fetchBodies, getCachedBody, open, useStore } from './store';

export function TasksScreen() {
  const s = useStore();
  const active = s.screen === 'tasks';
  const scrollRef = useRef<HTMLDivElement>(null);
  const [collapsed, setCollapsed] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [completing, setCompleting] = useState<Record<string, boolean>>({});
  const [reloadTick, setReloadTick] = useState(0);

  const todoNotes = useMemo(
    () =>
      [...s.notes.values()]
        .filter((n) => !n.trashed && n.todo > n.done)
        .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updated - a.updated),
    [s.notes],
  );

  // Revision signature of notes with open tasks so only changed bodies are fetched.
  const revSignature = useMemo(
    () => todoNotes.map((n) => `${n.id}:${n.rev}`).join('|'),
    [todoNotes],
  );

  useEffect(() => {
    if (!active || !todoNotes.length) { setLoading(false); setError(null); return; }
    const ids = todoNotes.map((n) => n.id);
    const missing = ids.some((id) => {
      const m = s.notes.get(id);
      const c = getCachedBody(id);
      return !c || (m && c.rev !== m.rev);
    });
    if (!missing) { setLoading(false); setError(null); return; }

    const ac = new AbortController();
    setLoading(true);
    setError(null);
    void (async () => {
      await ensureBodiesLoadedFromDb();
      if (ac.signal.aborted) return;
      if (!s.online) { setLoading(false); return; }
      try {
        await fetchBodies(ids, ac.signal);
        if (!ac.signal.aborted) setLoading(false);
      } catch (e) {
        if (ac.signal.aborted) return;
        setLoading(false);
        if (s.online) setError((e as Error).message || 'Could not load tasks');
      }
    })();
    return () => ac.abort();
  }, [active, revSignature, reloadTick, s.online]);

  const groups = useMemo(() => {
    // Recompute when batch bodies finish loading.
    void s.bodiesVersion;
    return todoNotes.flatMap((note) => {
      const cached = getCachedBody(note.id);
      if (!cached) return [];
      const tasks = extractOpenTasks(cached.body);
      return tasks.length ? [{ note, tasks }] : [];
    });
  }, [todoNotes, s.bodiesVersion, s.session?.body]);

  const totalOpen = useMemo(() => groups.reduce((acc, g) => acc + g.tasks.length, 0), [groups]);

  const toggle = async (noteId: string, lineIndex: number, rawLine: string) => {
    const key = `${noteId}:${lineIndex}`;
    if (completing[key]) return;
    haptic('ok');
    setCompleting((prev) => ({ ...prev, [key]: true }));
    await new Promise((r) => window.setTimeout(r, 170));
    await completeTask(noteId, lineIndex, rawLine);
    setCompleting((prev) => {
      const next = { ...prev };
      delete next[key];
      return next;
    });
  };

  return (
    <section className="tasks-screen" aria-label="Tasks" aria-hidden={!active || undefined}>
      <header className="mobile-top-header" data-collapsed={collapsed || undefined}>
        <button
          type="button"
          className="compact-title"
          data-visible={collapsed || undefined}
          onClick={() => scrollRef.current?.scrollTo({ top: 0, behavior: 'smooth' })}
        >
          Tasks
        </button>
      </header>

      <div
        className="scroll tasks-scroll"
        ref={scrollRef}
        onScroll={(e) => setCollapsed(e.currentTarget.scrollTop > 38)}
      >
        <div className="large-title-wrap">
          <h1 className="large-title">Tasks</h1>
          {totalOpen > 0 && <span className="title-count">{totalOpen}</span>}
        </div>

        {error && !groups.length ? (
          <div className="empty mobile-empty">
            <p>{error}</p>
            <button type="button" className="secondary-btn" onClick={() => setReloadTick((x) => x + 1)}>Retry</button>
          </div>
        ) : loading && !groups.length ? (
          <div className="tasks-skeleton" aria-busy="true" aria-label="Loading tasks">
            <div className="skel-card"><div className="skel-line w60" /><div className="skel-line w90" /><div className="skel-line w75" /></div>
            <div className="skel-card"><div className="skel-line w45" /><div className="skel-line w85" /></div>
          </div>
        ) : groups.length === 0 ? (
          <div className="empty mobile-empty">
            <span className="empty-icon"><Icon name="todo" size={28} /></span>
            <p>No open tasks</p>
            <small className="empty-sub">Add checklists to your notes and all open items will show up here</small>
            <button type="button" className="primary" onClick={() => createNote('', 'tasks')}>New checklist</button>
          </div>
        ) : (
          <div className="tasks-groups">
            {groups.map(({ note, tasks }) => (
              <div className="task-group" key={note.id}>
                <button type="button" className="task-group-head" onClick={() => void open(note.id, 'editor')}>
                  {note.pinned && <Icon name="pin" size={13} />}
                  <span>{note.title || 'Untitled'}</span>
                  <em>{tasks.length}</em>
                  <Icon name="chevron" size={14} />
                </button>
                <ul className="task-items">
                  {tasks.map((task) => {
                    const key = `${note.id}:${task.lineIndex}`;
                    const done = Boolean(completing[key]);
                    return (
                      <li key={key} className="task-item" data-done={done || undefined}>
                        <button
                          type="button"
                          role="checkbox"
                          aria-checked={done}
                          aria-label={`Complete task: ${task.text}`}
                          className="task-check-btn"
                          onClick={() => void toggle(note.id, task.lineIndex, task.rawLine)}
                        >
                          <span className="task-box">{done && <Icon name="check" size={13} />}</span>
                        </button>
                        <button
                          type="button"
                          className="task-text-btn"
                          onClick={() => void open(note.id, 'editor', { line: task.lineIndex + 1 })}
                        >
                          <span>{task.text}</span>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              </div>
            ))}
          </div>
        )}
      </div>
    </section>
  );
}
