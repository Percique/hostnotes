import { useSyncExternalStore } from 'react';
import type { FolderColor } from './api';

export type DragPayload =
  | { kind: 'notes'; ids: string[]; label: string; count: number }
  | { kind: 'folder'; path: string; name: string; icon: string | null; color: FolderColor | null };

export interface DropTarget {
  /** '' = root (No folder), otherwise folder path. */
  folder: string;
  allow: boolean;
  reason?: string;
}

export interface ActiveDrag {
  payload: DragPayload;
  x: number;
  y: number;
  target: DropTarget | null;
}

let active: ActiveDrag | null = null;
let seq = 0;
const subs = new Set<() => void>();
const emit = () => { seq++; subs.forEach((f) => f()); };

export function useActiveDrag(): ActiveDrag | null {
  useSyncExternalStore((f) => { subs.add(f); return () => subs.delete(f); }, () => seq);
  return active;
}

export function getActiveDrag(): ActiveDrag | null {
  return active;
}

export function setActiveDrag(next: ActiveDrag | null) {
  active = next;
  emit();
}

export interface DragCallbacks {
  resolveTarget: (clientX: number, clientY: number, payload: DragPayload) => DropTarget | null;
  onDrop: (payload: DragPayload, target: DropTarget) => void;
  onHoverFolder?: (folder: string | null) => void;
}

let currentCallbacks: DragCallbacks | null = null;
export function registerDragCallbacks(cb: DragCallbacks | null) {
  currentCallbacks = cb;
}

/**
 * Starts pointer-based drag-and-drop after a 6px threshold so clicks and double-clicks stay unaffected.
 * Works uniformly for notes in the list and folders in the sidebar, with Esc cancel and edge autoscroll.
 */
export function beginPointerDrag(
  e: React.PointerEvent,
  payload: DragPayload,
  opts?: { onDragStart?: () => void },
) {
  if (e.button !== 0 || window.innerWidth <= 720) return;
  const startX = e.clientX;
  const startY = e.clientY;
  let dragging = false;
  let lastX = startX;
  let lastY = startY;
  let scrollRaf = 0;

  const updateTarget = (cx: number, cy: number) => {
    const target = currentCallbacks?.resolveTarget(cx, cy, payload) ?? null;
    setActiveDrag({ payload, x: cx, y: cy, target });
    currentCallbacks?.onHoverFolder?.(target?.folder || null);
  };

  const tickAutoscroll = () => {
    if (!dragging) return;
    const scroller = document.querySelector<HTMLElement>('.sidebar .scroll');
    if (scroller) {
      const r = scroller.getBoundingClientRect();
      const edge = 26;
      if (lastX >= r.left && lastX <= r.right) {
        if (lastY >= r.top && lastY < r.top + edge) {
          scroller.scrollTop -= Math.ceil(((r.top + edge - lastY) / edge) * 10);
          updateTarget(lastX, lastY);
        } else if (lastY <= r.bottom && lastY > r.bottom - edge) {
          scroller.scrollTop += Math.ceil(((lastY - (r.bottom - edge)) / edge) * 10);
          updateTarget(lastX, lastY);
        }
      }
    }
    scrollRaf = requestAnimationFrame(tickAutoscroll);
  };

  const cleanup = (cancelled: boolean) => {
    cancelAnimationFrame(scrollRaf);
    window.removeEventListener('pointermove', onMove);
    window.removeEventListener('pointerup', onUp);
    window.removeEventListener('pointercancel', onCancel);
    window.removeEventListener('keydown', onKey, true);
    document.body.classList.remove('is-dragging-dnd');
    currentCallbacks?.onHoverFolder?.(null);

    const finalState = active;
    if (dragging) setActiveDrag(null);
    if (!cancelled && dragging && finalState?.target?.allow) {
      currentCallbacks?.onDrop(payload, finalState.target);
    }
  };

  const onMove = (ev: PointerEvent) => {
    lastX = ev.clientX;
    lastY = ev.clientY;
    if (!dragging) {
      if (Math.hypot(ev.clientX - startX, ev.clientY - startY) < 6) return;
      dragging = true;
      window.getSelection()?.removeAllRanges();
      document.body.classList.add('is-dragging-dnd');
      opts?.onDragStart?.();
      scrollRaf = requestAnimationFrame(tickAutoscroll);
    }
    ev.preventDefault();
    updateTarget(ev.clientX, ev.clientY);
  };

  const onUp = () => cleanup(false);
  const onCancel = () => cleanup(true);
  const onKey = (ev: KeyboardEvent) => {
    if (ev.key === 'Escape') {
      ev.preventDefault();
      ev.stopPropagation();
      cleanup(true);
    }
  };

  window.addEventListener('pointermove', onMove);
  window.addEventListener('pointerup', onUp);
  window.addEventListener('pointercancel', onCancel);
  window.addEventListener('keydown', onKey, true);
}
