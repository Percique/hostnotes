// Pure outbox logic: edit collapsing, per-note ordering, and lost-response recovery.

export type OutboxKind = 'create' | 'save' | 'move' | 'pin' | 'trash' | 'restore';

export interface OutboxOp {
  seq?: number;
  noteId: string;
  kind: OutboxKind;
  body?: string;
  baseRev?: string | null;
  folder?: string;
  pinned?: boolean;
  title?: string;
  createdAt: number;
  updatedAt: number;
  /** Marked in IDB before the HTTP request so a dropped response can be reconciled against the server body. */
  sentAttempted?: boolean;
  lastSentBody?: string;
}

export interface ServerNoteSnapshot {
  trashed?: boolean;
  pinned?: boolean;
  folder?: string;
  body?: string | null;
}

export interface EnqueuePlan {
  nextOps: OutboxOp[];
  deleteSeqs: number[];
  putOps: OutboxOp[];
  addOps: OutboxOp[];
}

function lastBarrierIndex(ops: OutboxOp[]): number {
  for (let i = ops.length - 1; i >= 0; i--) {
    if (ops[i].kind === 'trash' || ops[i].kind === 'restore') return i;
  }
  return -1;
}

/**
 * Computes the next outbox state for a single note while preserving per-note ordering
 * and keeping the original baseRev when collapsing multiple body edits.
 */
export function planEnqueue(
  existing: readonly OutboxOp[],
  incoming: OutboxOp,
  serverState?: ServerNoteSnapshot,
): EnqueuePlan {
  const ops = existing.map((o) => ({ ...o }));
  const bIdx = lastBarrierIndex(ops);

  if (incoming.kind === 'create') {
    const idx = ops.findIndex((o) => o.kind === 'create');
    if (idx >= 0) {
      ops[idx] = {
        ...ops[idx],
        body: incoming.body ?? ops[idx].body ?? '',
        folder: incoming.folder ?? ops[idx].folder ?? '',
        title: incoming.title ?? ops[idx].title,
        updatedAt: incoming.updatedAt,
      };
    } else {
      ops.push({ ...incoming });
    }
  } else if (incoming.kind === 'save') {
    const createIdx = ops.findIndex((o, i) => i > bIdx && o.kind === 'create');
    if (createIdx >= 0) {
      ops[createIdx] = {
        ...ops[createIdx],
        body: incoming.body ?? '',
        title: incoming.title ?? ops[createIdx].title,
        updatedAt: incoming.updatedAt,
      };
    } else {
      let saveIdx = -1;
      for (let i = ops.length - 1; i > bIdx; i--) {
        if (ops[i].kind === 'save') { saveIdx = i; break; }
      }
      if (saveIdx >= 0) {
        const cur = ops[saveIdx];
        // If the user reverted back to the exact server body before any send attempt, drop the no-op op.
        if (
          !cur.sentAttempted &&
          serverState?.body !== undefined &&
          serverState.body !== null &&
          incoming.body === serverState.body
        ) {
          ops.splice(saveIdx, 1);
        } else {
          ops[saveIdx] = {
            ...cur,
            body: incoming.body ?? '',
            // CRITICAL: always preserve the ORIGINAL baseRev from the first edit.
            baseRev: cur.baseRev,
            folder: incoming.folder !== undefined ? incoming.folder : cur.folder,
            title: incoming.title ?? cur.title,
            updatedAt: incoming.updatedAt,
          };
        }
      } else {
        const isNoop =
          bIdx === -1 &&
          serverState?.body !== undefined &&
          serverState.body !== null &&
          incoming.body === serverState.body;
        if (!isNoop) ops.push({ ...incoming });
      }
    }
  } else if (incoming.kind === 'move') {
    const targetFolder = incoming.folder ?? '';
    const createIdx = ops.findIndex((o, i) => i > bIdx && o.kind === 'create');
    if (createIdx >= 0) {
      ops[createIdx] = {
        ...ops[createIdx],
        folder: targetFolder,
        title: incoming.title ?? ops[createIdx].title,
        updatedAt: incoming.updatedAt,
      };
      // Drop redundant move ops queued after the same create.
      for (let i = ops.length - 1; i > createIdx; i--) {
        if (ops[i].kind === 'move') ops.splice(i, 1);
      }
    } else {
      let moveIdx = -1;
      for (let i = ops.length - 1; i > bIdx; i--) {
        if (ops[i].kind === 'move') { moveIdx = i; break; }
      }
      const matchesServer =
        bIdx === -1 &&
        serverState?.folder !== undefined &&
        targetFolder.toLowerCase() === serverState.folder.toLowerCase();
      if (moveIdx >= 0) {
        if (matchesServer) {
          ops.splice(moveIdx, 1);
        } else {
          ops[moveIdx] = {
            ...ops[moveIdx],
            folder: targetFolder,
            title: incoming.title ?? ops[moveIdx].title,
            updatedAt: incoming.updatedAt,
          };
        }
      } else if (!matchesServer) {
        ops.push({ ...incoming, folder: targetFolder });
      }
    }
  } else if (incoming.kind === 'pin') {
    let pinIdx = -1;
    for (let i = ops.length - 1; i > bIdx; i--) {
      if (ops[i].kind === 'pin') { pinIdx = i; break; }
    }
    const matchesServer =
      bIdx === -1 &&
      serverState?.pinned !== undefined &&
      Boolean(incoming.pinned) === serverState.pinned;
    if (pinIdx >= 0) {
      if (matchesServer) {
        ops.splice(pinIdx, 1);
      } else {
        ops[pinIdx] = {
          ...ops[pinIdx],
          pinned: Boolean(incoming.pinned),
          title: incoming.title ?? ops[pinIdx].title,
          updatedAt: incoming.updatedAt,
        };
      }
    } else if (!matchesServer) {
      ops.push({ ...incoming, pinned: Boolean(incoming.pinned) });
    }
  } else if (incoming.kind === 'trash') {
    const last = ops[ops.length - 1];
    if (last?.kind === 'trash') {
      // Already trashed.
    } else if (last?.kind === 'restore') {
      if (serverState?.trashed === true) ops.pop();
      else ops[ops.length - 1] = { ...incoming, seq: last.seq };
    } else {
      ops.push({ ...incoming });
    }
  } else if (incoming.kind === 'restore') {
    const last = ops[ops.length - 1];
    if (last?.kind === 'restore') {
      // Already being restored.
    } else if (last?.kind === 'trash') {
      if (serverState?.trashed === false) ops.pop();
      else ops[ops.length - 1] = { ...incoming, seq: last.seq };
    } else {
      ops.push({ ...incoming });
    }
  }

  const keptSeqs = new Set<number>();
  const putOps: OutboxOp[] = [];
  const addOps: OutboxOp[] = [];
  const prevBySeq = new Map<number, OutboxOp>();
  for (const o of existing) if (o.seq !== undefined) prevBySeq.set(o.seq, o);

  for (const o of ops) {
    if (o.seq !== undefined) {
      keptSeqs.add(o.seq);
      const prev = prevBySeq.get(o.seq);
      if (!prev || JSON.stringify(prev) !== JSON.stringify(o)) putOps.push(o);
    } else {
      addOps.push(o);
    }
  }

  const deleteSeqs: number[] = [];
  for (const o of existing) {
    if (o.seq !== undefined && !keptSeqs.has(o.seq)) deleteSeqs.push(o.seq);
  }

  return { nextOps: ops, deleteSeqs, putOps, addOps };
}

export type PostFlushDecision =
  | { action: 'delete' }
  | { action: 'update'; op: OutboxOp; extraOp?: OutboxOp }
  | { action: 'keep' };

/**
 * Atomic post-flush reconciliation: preserves edits or folder changes made while the request was in flight.
 */
export function reconcilePostFlushOp(
  current: OutboxOp | undefined,
  sent: OutboxOp,
  serverNote: { id: string; rev: string; folder: string },
): PostFlushDecision {
  if (!current) return { action: 'delete' };

  if (sent.kind === 'create' && current.kind === 'create') {
    const bodyChanged = (current.body ?? '') !== (sent.body ?? '');
    const folderChanged = (current.folder ?? '').toLowerCase() !== (sent.folder ?? '').toLowerCase();
    if (!bodyChanged && !folderChanged) return { action: 'delete' };
    if (bodyChanged) {
      const nextSave: OutboxOp = {
        ...current,
        noteId: serverNote.id,
        kind: 'save',
        body: current.body ?? '',
        baseRev: serverNote.rev,
        folder: serverNote.folder,
        sentAttempted: false,
        lastSentBody: undefined,
      };
      const extraOp: OutboxOp | undefined = folderChanged
        ? {
            noteId: serverNote.id,
            kind: 'move',
            folder: current.folder ?? '',
            title: current.title,
            createdAt: current.updatedAt,
            updatedAt: current.updatedAt,
          }
        : undefined;
      return { action: 'update', op: nextSave, extraOp };
    }
    return {
      action: 'update',
      op: {
        ...current,
        noteId: serverNote.id,
        kind: 'move',
        body: undefined,
        baseRev: undefined,
        folder: current.folder ?? '',
        sentAttempted: false,
        lastSentBody: undefined,
      },
    };
  }

  if (sent.kind === 'save' && current.kind === 'save') {
    if ((current.body ?? '') === (sent.body ?? '')) return { action: 'delete' };
    return {
      action: 'update',
      op: {
        ...current,
        noteId: serverNote.id,
        baseRev: serverNote.rev,
        folder: serverNote.folder,
        sentAttempted: false,
        lastSentBody: undefined,
      },
    };
  }

  if (sent.kind === 'move' && current.kind === 'move') {
    return (current.folder ?? '').toLowerCase() === (sent.folder ?? '').toLowerCase()
      ? { action: 'delete' }
      : { action: 'keep' };
  }

  if (sent.kind === 'pin' && current.kind === 'pin') {
    return Boolean(current.pinned) === Boolean(sent.pinned) ? { action: 'delete' } : { action: 'keep' };
  }

  if (sent.kind === current.kind) return { action: 'delete' };
  return { action: 'keep' };
}

export type LostResponseAction =
  | { action: 'already_done' }
  | { action: 'send_create' }
  | { action: 'send_save'; baseRev: string | null };

/**
 * On retry after a possible dropped HTTP response, compares the server body with lastSentBody
 * and the current local text to avoid duplicates and false conflicts.
 */
export function decideLostResponseRecovery(
  op: OutboxOp,
  serverNote: { body: string; rev: string } | null,
): LostResponseAction {
  const localBody = op.body ?? '';
  if (!serverNote) return { action: 'send_create' };
  if (serverNote.body === localBody) return { action: 'already_done' };

  if (op.kind === 'create') {
    if (op.lastSentBody !== undefined && serverNote.body === op.lastSentBody) {
      return { action: 'send_save', baseRev: serverNote.rev };
    }
    return { action: 'send_save', baseRev: null };
  }

  // kind === 'save'
  if (op.lastSentBody !== undefined && serverNote.body === op.lastSentBody) {
    return { action: 'send_save', baseRev: serverNote.rev };
  }
  return { action: 'send_save', baseRev: op.baseRev ?? null };
}
