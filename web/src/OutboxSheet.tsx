import { useEffect, useRef } from 'react';
import { folderName } from './folders';
import { Icon } from './icons';
import { useIsMobile } from './nav';
import type { OutboxKind } from './offline/outboxLogic';
import { Sheet } from './Sheet';
import { getPendingGroups, open, syncNow, useStore } from './store';

const KIND_LABELS: Record<OutboxKind, string> = {
  create: 'New note',
  save: 'Edit',
  move: 'Move',
  pin: 'Pin',
  trash: 'Move to Trash',
  restore: 'Restore',
};

const timeFmt = new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit' });

export function OutboxSheet({ close }: { close: () => void }) {
  const s = useStore();
  const isMobile = useIsMobile();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const groups = getPendingGroups();

  useEffect(() => {
    if (!isMobile) dialogRef.current?.showModal();
  }, [isMobile]);

  const dismiss = () => {
    if (!isMobile) dialogRef.current?.close();
    else close();
  };

  const title = groups.length ? `Waiting to sync: ${groups.length}` : 'Sync';

  const body = (
    <div className="outbox-sheet-body">
      <div className="outbox-status-row">
        <span className="outbox-status-dot" data-online={s.online || undefined} aria-hidden="true" />
        <span>
          {s.syncing
            ? 'Syncing changes…'
            : !s.online
              ? 'Offline — changes are saved on this device'
              : groups.length
                ? 'Online — ready to sync'
                : 'All changes synced'}
        </span>
      </div>

      {groups.length > 0 ? (
        <ul className="outbox-list" aria-label="Changes waiting to sync">
          {groups.map((g) => {
            const labels = g.kinds.map((k) => KIND_LABELS[k]);
            if (g.hasPendingAsset) labels.push('Attachment');
            return (
              <li key={g.noteId}>
                <button
                  type="button"
                  className="outbox-item"
                  onClick={() => {
                    dismiss();
                    void open(g.noteId);
                  }}
                >
                  <span className="outbox-item-main">
                    <strong>{g.title || 'Untitled'}</strong>
                    <small>
                      {labels.join(' · ')}
                      {g.folder ? ` · ${folderName(g.folder)}` : ''}
                    </small>
                  </span>
                  <time>{timeFmt.format(g.updatedAt)}</time>
                </button>
              </li>
            );
          })}
        </ul>
      ) : (
        <p className="outbox-empty">Nothing waiting to sync — all notes are up to date.</p>
      )}

      <div className="outbox-actions">
        <button
          type="button"
          className="primary"
          disabled={s.syncing}
          onClick={() => { void syncNow(); }}
        >
          {s.syncing ? 'Syncing…' : 'Sync now'}
        </button>
      </div>
    </div>
  );

  if (isMobile) {
    return (
      <Sheet title={title} onClose={close}>
        {body}
      </Sheet>
    );
  }

  return (
    <dialog
      ref={dialogRef}
      className="switcher outbox-modal"
      aria-label="Waiting to sync"
      onClose={close}
      onClick={(e) => { if (e.target === dialogRef.current) dialogRef.current?.close(); }}
    >
      <div className="move-modal-head outbox-modal-head">
        <h2>{title}</h2>
        <button type="button" className="icon" aria-label="Close" onClick={() => dialogRef.current?.close()}>
          <Icon name="close" size={16} />
        </button>
      </div>
      {body}
    </dialog>
  );
}
