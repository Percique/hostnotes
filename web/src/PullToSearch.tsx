import { type RefObject, useEffect, useRef, useState } from 'react';
import { Icon } from './icons';
import { haptic } from './native';

const THRESHOLD = 66;
const MAX_PULL = 104;

export interface PullState {
  pull: number;
  armed: boolean;
  dragging: boolean;
}

export function usePullToSearch(
  scrollRef: RefObject<HTMLElement | null>,
  enabled: boolean,
  onTrigger: () => void,
): PullState {
  const [state, setState] = useState<PullState>({ pull: 0, armed: false, dragging: false });
  const triggerRef = useRef(onTrigger);
  triggerRef.current = onTrigger;

  useEffect(() => {
    const el = scrollRef.current;
    if (!el || !enabled) {
      setState({ pull: 0, armed: false, dragging: false });
      return;
    }

    let tracking = false;
    let claiming = false;
    let startX = 0;
    let startY = 0;
    let pull = 0;
    let armed = false;

    const reset = () => {
      tracking = false;
      claiming = false;
      pull = 0;
      armed = false;
      setState({ pull: 0, armed: false, dragging: false });
    };

    const onStart = (e: TouchEvent) => {
      if (document.documentElement.dataset.blockDrag === '1') { reset(); return; }
      if (e.touches.length !== 1) return;
      const t = e.touches[0];
      // Keep the left edge free for edge-swipe back.
      if (t.clientX <= 28 || el.scrollTop > 2) return;
      tracking = true;
      claiming = false;
      startX = t.clientX;
      startY = t.clientY;
      pull = 0;
      armed = false;
    };

    const onMove = (e: TouchEvent) => {
      if (document.documentElement.dataset.blockDrag === '1') { if (tracking || claiming) reset(); return; }
      if (!tracking || e.touches.length !== 1) return;
      const t = e.touches[0];
      const dx = t.clientX - startX;
      const dy = t.clientY - startY;

      if (!claiming) {
        if (dy < -6 || Math.abs(dx) > Math.abs(dy) * 1.1 || el.scrollTop > 2) {
          tracking = false;
          return;
        }
        if (dy < 8) return;
        claiming = true;
      }

      if (dy <= 0) {
        pull = 0;
        armed = false;
        setState({ pull: 0, armed: false, dragging: true });
        return;
      }

      if (e.cancelable) e.preventDefault();
      // Smooth pull resistance like in Bear.
      const raw = dy * 0.54;
      pull = raw <= THRESHOLD ? raw : THRESHOLD + (raw - THRESHOLD) * 0.42;
      pull = Math.min(MAX_PULL, pull);
      const nextArmed = pull >= THRESHOLD;
      if (nextArmed !== armed) {
        armed = nextArmed;
        haptic('tick');
      }
      setState({ pull, armed, dragging: true });
    };

    const onEnd = () => {
      if (document.documentElement.dataset.blockDrag === '1') { reset(); return; }
      if (!tracking) return;
      const fire = claiming && armed;
      reset();
      if (fire) {
        haptic('ok');
        triggerRef.current();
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
  }, [scrollRef, enabled]);

  return state;
}

export function PullIndicator({ pull, armed, dragging }: PullState) {
  if (pull <= 4) return null;
  const t = Math.min(1, Math.max(0, (pull - 10) / (THRESHOLD - 10)));
  const scale = armed ? 1.04 : 0.35 + t * 0.65;
  const translateY = Math.min(16, pull * 0.22);
  return (
    <div
      className="pull-indicator"
      data-armed={armed || undefined}
      aria-hidden="true"
      style={{
        opacity: Math.min(1, t * 1.4),
        transform: `translate3d(-50%, ${translateY}px, 0) scale(${scale})`,
        transition: dragging ? 'background-color 140ms, color 140ms, box-shadow 140ms' : 'transform 200ms var(--ease), opacity 180ms',
      }}
    >
      <Icon name="search" size={18} />
    </div>
  );
}
